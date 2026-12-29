const { performance } = require('node:perf_hooks');
const { signal, failure, add, mark } = require('./request');

// Keep the backlog small. A free slot is chosen at dispatch time, so a new
// search can pass a waiting import without cancelling work already in flight.
const lanes = {
  interactive: { tasks: [], maxWaiting: 6, waitMs: 2000 },
  secondary: { tasks: [], maxWaiting: 3, waitMs: 2000 },
  background: { tasks: [], maxWaiting: 2, waitMs: 2000 },
};
let nextStart = 0;
let nextImport = 0;
let pausedUntil = 0;
let active = 0;
let awaitingHints = 0;
let wake;
let streak = 0;

function spacingMs() {
  return process.env.IGDB_COORDINATION === 'redis' ? 280 : 310;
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

function nextTask(now) {
  const search = lanes.interactive.tasks[0];
  const section = lanes.secondary.tasks[0];
  const batch = lanes.background.tasks[0];
  if (search && streak < 3) return search;
  // After three foreground starts, let the oldest eligible lower lane run.
  if (batch && now >= nextImport && (!section || batch.started < section.started)) return batch;
  return section || search || batch;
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
  streak = task.priority === 'interactive' ? streak + 1 : 0;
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
    if (!active && now >= nextStart && !Object.values(lanes).some(lane => lane.tasks.length)) streak = 0;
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

module.exports = { acquire, confirmGrant, holdForHint, release, pause, checkPause };
