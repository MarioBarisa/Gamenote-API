const { performance } = require('node:perf_hooks');
const { signal, failure, add, mark } = require('./request');

// Old clients treat a dropped search/section as real, empty data. Give them
// bounded room to wait within the 9 s request deadline. Bulk callers can
// retry after 503. They retain a shorter queue and their own start spacing.
const lanes = {
  search:      { tasks: [], maxWaiting: 22, waitMs: 8000 },
  interactive: { tasks: [], maxWaiting: 18, waitMs: 6000 },
  secondary:   { tasks: [], maxWaiting: 20, waitMs: 8000 },
  background:  { tasks: [], maxWaiting: 2, waitMs: 2000 },
};
let nextStart = 0;
let nextImport = 0;
let pausedUntil = 0;
let active = 0;
let awaitingHints = 0;
let wake;
let streak = 0;
let lastForeground;

function spacingMs() {
  return process.env.IGDB_COORDINATION === 'redis' ? 280 : 310;
}

// A waiting group can collect more readers during slots already needed by
// its predecessors. Cap the extra collection time at two local intervals.
function collectionMs(priority) {
  return 12 + Math.min(2, lanes[priority].tasks.length) * spacingMs();
}

function checkPause() {
  const remainingMs = pausedUntil - Date.now();
  if (remainingMs > 0) {
    mark({ rejected: true });
    throw failure(429, Math.ceil(remainingMs / 1000));
  }
}

function pause(ms) {
  pausedUntil = Math.max(pausedUntil, Date.now() + ms);
  dispatch();
}

// A 20-title Web import can create both detail reads and follow-up
// searches. Leave one normal scheduling cycle (five foreground slots and
// a lower turn) before a queued search would expire behind those opens.
const foregroundTurns = 5;
function searchAtRisk(clock) {
  const gap = spacingMs();
  const cycleMs = (foregroundTurns + 1) * gap;
  return lanes.search.tasks.some((task, index) =>
    clock + (index + 1) * gap + cycleMs >= task.expiresAt);
}

function nextTask(now) {
  // Alternate game opens and searches so a burst of one cannot fill the
  // other's queue or take every foreground turn.
  const search = lanes.search.tasks[0];
  const detail = lanes.interactive.tasks[0];
  const foreground = lastForeground === 'search' ? detail || search : search || detail;
  const section = lanes.secondary.tasks[0];
  const batch = lanes.background.tasks[0];
  // Stop making exceptions after four seconds to leave time for a Web
  // preview's five-second deadline. Imports keep their lower-lane turn.
  const clock = performance.now();
  if (detail && clock - detail.started < 4000) {
    if (search && !batch && streak < lanes.search.maxWaiting && searchAtRisk(clock)) return search;
    // Avoid a cascade of expired matches turning into full searches.
    const sectionTime = (lanes.secondary.tasks.length + 4) * spacingMs();
    if (!search && !batch && section && clock + sectionTime >= section.expiresAt) return section;
  }
  if (foreground && streak < foregroundTurns) return foreground;
  // With imports waiting, offer a lower turn every six starts (1.86 s
  // locally), within the short bulk queue's two-second budget.
  if (batch && now >= nextImport && (!section || batch.started < section.started)) return batch;
  return section || foreground || batch;
}

function dispatch() {
  clearTimeout(wake);
  const now = Date.now();
  if (pausedUntil > now) {
    for (const lane of Object.values(lanes)) {
      for (const task of [...lane.tasks]) task.finish(failure(429, Math.ceil((pausedUntil - now) / 1000)));
    }
    return;
  }
  if (active >= 8 || awaitingHints) return;
  const task = nextTask(now);
  if (!task) return;
  const batch = task.priority === 'background';
  const wait = Math.max(nextStart, batch ? nextImport : 0) - now;
  if (wait > 0) {
    wake = setTimeout(dispatch, wait);
    return;
  }
  if (performance.now() >= task.expiresAt) {
    task.finish(failure(503, 1));
    return dispatch();
  }
  active++;
  nextStart = now + spacingMs();
  if (batch) nextImport = now + 1000;
  if (task.priority === 'interactive' || task.priority === 'search') {
    lastForeground = task.priority;
    streak++;
  } else {
    streak = 0;
  }
  task.finish();
  dispatch();
}

function confirmGrant(batch) {
  nextStart = Math.max(nextStart, Date.now() + spacingMs());
  if (batch) nextImport = Math.max(nextImport, Date.now() + 1000);
  dispatch();
}

// Hold dispatch during a single Redis recheck. An aborted reader releases
// the hold immediately instead of blocking the queue until its hint expires.
function holdForHint() {
  awaitingHints++;
  // The caller immediately confirms or releases its local slot, which
  // restarts dispatch after the spacing or pause has been applied.
  return () => { awaitingHints--; };
}

function release() {
  active--;
  dispatch();
}

async function acquire(priority) {
  const { tasks, maxWaiting, waitMs } = lanes[priority];
  const stop = signal();
  stop.throwIfAborted();
  const started = performance.now();
  const expiresAt = started + waitMs;
  try {
    checkPause();
    const now = Date.now();
    // An idle process starts a fresh burst. Old foreground turns must not
    // give a new import a head start over a newly arrived search.
    if (!active && now >= nextStart && !Object.values(lanes).some(lane => lane.tasks.length)) {
      streak = 0;
      lastForeground = undefined;
    }
    const batch = priority === 'background';
    const earliest = Math.max(now, nextStart, batch ? nextImport : 0);
    const delayMs = earliest - now + tasks.length * (batch ? 1000 : spacingMs());
    if (tasks.length >= maxWaiting || delayMs >= waitMs) {
      throw failure(503, Math.max(1, Math.ceil(delayMs / 1000)));
    }
    await new Promise((resolve, reject) => {
      const abort = () => { finish(stop.reason); dispatch(); };
      const timer = setTimeout(() => {
        finish(failure(503, 1));
        dispatch();
      }, waitMs);
      function finish(error) {
        clearTimeout(timer);
        stop.removeEventListener('abort', abort);
        tasks.splice(tasks.indexOf(task), 1);
        if (error) reject(error);
        else resolve();
      }
      const task = { finish, expiresAt, started, priority };
      tasks.push(task);
      stop.addEventListener('abort', abort, { once: true });
      dispatch();
    });
    return expiresAt;
  } catch (error) {
    mark({ rejected: true });
    throw error;
  } finally {
    add('queueMs', Math.round(performance.now() - started));
  }
}

module.exports = { acquire, confirmGrant, holdForHint, release, pause, checkPause, collectionMs };
