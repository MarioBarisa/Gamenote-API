const { performance } = require('node:perf_hooks');
const { signal, failure, add, mark } = require('./request');

const interactive = [];
const imports = [];
let nextStart = 0;
let nextImport = 0;
let pausedUntil = 0;
let active = 0;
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

function dispatch() {
  clearTimeout(wake);
  const now = Date.now();
  if (pausedUntil > now) {
    for (const task of [...interactive, ...imports]) {
      task.finish(failure(429, Math.ceil((pausedUntil - now) / 1000)));
    }
    return;
  }
  if (active >= 8 || (!interactive.length && !imports.length)) return;
  // Reserve a turn after three interactive starts if an import is eligible.
  const batch = imports.length && (!interactive.length || (now >= nextImport && streak >= 3));
  const wait = Math.max(nextStart, batch ? nextImport : 0) - now;
  if (wait > 0) {
    wake = setTimeout(dispatch, wait);
    return;
  }
  const task = batch ? imports[0] : interactive[0];
  // The event loop may deliver a slot timer before an overdue expiry timer.
  if (performance.now() >= task.expiresAt) {
    task.finish(failure(503, 1));
    return dispatch();
  }
  active++;
  nextStart = now + spacingMs();
  if (batch) nextImport = now + 1000;
  streak = batch ? 0 : streak + 1;
  task.finish();
  dispatch();
}

// The Redis round trip can vary. Spacing from local dispatch alone lets a
// fast second reservation reach the primary too early and waste a command.
function confirmGrant(batch) {
  const now = Date.now();
  nextStart = Math.max(nextStart, now + spacingMs());
  if (batch) nextImport = Math.max(nextImport, now + 1000);
  // A pending wake will recheck both limits before dispatch.
}

function release() {
  active--;
  dispatch();
}

async function acquire(batch) {
  const queue = batch ? imports : interactive;
  const stop = signal();
  stop.throwIfAborted();
  const started = performance.now();
  const queueTimeoutMs = batch ? 2000 : 800;
  try {
    checkPause();
    // Reject work that cannot start within budget even if the other lane is idle.
    const now = Date.now();
    const earliest = Math.max(now, nextStart, batch ? nextImport : 0);
    const delayMs = earliest - now + queue.length * (batch ? 1000 : spacingMs());
    if (queue.length >= (batch ? 2 : 6) || delayMs >= queueTimeoutMs) {
      throw failure(503, Math.max(1, Math.ceil(delayMs / 1000)));
    }
    await new Promise((resolve, reject) => {
      const abort = () => { finish(stop.reason); dispatch(); };
      const timer = setTimeout(() => {
        finish(failure(503, 1));
        dispatch();
      }, queueTimeoutMs);
      function finish(error) {
        clearTimeout(timer);
        stop.removeEventListener('abort', abort);
        queue.splice(queue.indexOf(task), 1);
        if (error) reject(error);
        else resolve();
      }
      const task = { finish, expiresAt: started + queueTimeoutMs };
      queue.push(task);
      stop.addEventListener('abort', abort, { once: true });
      dispatch();
    });
  } catch (error) {
    mark({ rejected: true });
    throw error;
  } finally {
    add('queueMs', Math.round(performance.now() - started));
  }
}

module.exports = { acquire, confirmGrant, release, pause, checkPause };
