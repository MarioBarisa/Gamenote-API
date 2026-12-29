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

function pause(ms) {
  pausedUntil = Math.max(pausedUntil, Date.now() + ms);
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
  active++;
  nextStart = now + (process.env.IGDB_COORDINATION === 'redis' ? 280 : 310);
  if (batch) nextImport = now + 1000;
  streak = batch ? 0 : streak + 1;
  task.finish();
  dispatch();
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
  try {
    if (queue.length >= (batch ? 2 : 6)) throw failure(503, 1);
    await new Promise((resolve, reject) => {
      const abort = () => { finish(stop.reason); dispatch(); };
      const timer = setTimeout(() => {
        finish(failure(503, 1));
        dispatch();
      }, batch ? 2000 : 800);
      function finish(error) {
        clearTimeout(timer);
        stop.removeEventListener('abort', abort);
        queue.splice(queue.indexOf(task), 1);
        if (error) reject(error);
        else resolve();
      }
      const task = { finish };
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

module.exports = { acquire, release, pause };
