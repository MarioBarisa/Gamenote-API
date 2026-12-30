const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID, createHash } = require('node:crypto');
const context = new AsyncLocalStorage();
const deadlineMs = 9000; // Leave room for cleanup before the proxy's 12 s deadline.

function failure(status, retry = 0) {
  return Object.assign(new Error('Catalog unavailable'), { status, retry });
}

function key(...parts) {
  return 'v2:' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function mark(fields) {
  Object.assign(context.getStore()?.metrics || {}, fields);
}

function add(field, amount = 1) {
  const metrics = context.getStore()?.metrics;
  if (metrics) metrics[field] = (metrics[field] || 0) + amount;
}

// A client may only lower priority, never elevate an import to a search.
function backgroundRequest() {
  return context.getStore()?.background === true;
}

function signal() {
  return context.getStore()?.signal;
}

function untilAbort(promise, stop = signal()) {
  if (!stop) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(stop.reason);
    if (stop.aborted) abort();
    else stop.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => stop.removeEventListener('abort', abort));
  });
}

// Once the game is available, a slow supplemental read must not hold up the
// screen for the whole request deadline. Shared jobs keep their other readers.
async function optionalRead(load) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(failure(504)), 1500);
  const stop = AbortSignal.any([signal(), controller.signal]);
  try {
    return await context.run({ ...context.getStore(), signal: stop }, () => untilAbort(load()));
  } finally {
    clearTimeout(timer);
  }
}

// A reader can leave without cancelling a sibling. The job owns its timer,
// so no later reader can extend a stuck request indefinitely.
function job(load, cleanup) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(failure(504)), deadlineMs);
  const scope = { ...context.getStore(), signal: controller.signal };
  let readers = 0;
  let done = false;
  function finish() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    cleanup();
  }
  const promise = context.run(scope, () => Promise.resolve().then(load)).finally(finish);
  return async function join() {
    readers++;
    try {
      return await untilAbort(promise);
    } finally {
      if (--readers === 0 && !done) {
        finish();
        controller.abort(failure(504));
      }
    }
  };
}

async function observe(req, res, route) {
  const controller = new AbortController();
  const stop = () => controller.abort(failure(504));
  const timer = setTimeout(stop, deadlineMs);
  const started = performance.now();
  const version = req.headers?.['x-gamenote-client'];
  const metrics = {
    requestId: randomUUID(), route: 'unknown',
    client: /^(web|mobile)\/\d{1,4}(\.\d{1,4}){0,3}$/.test(version) ? version : 'unknown',
    bytes: 0, queueMs: 0, igdbMs: 0, attempts: 0, refreshes: 0,
    cache: 'miss', fallback: false, redisCommands: 0, readUnits: 0, writeUnits: 0,
  };
  req.once?.('aborted', stop);
  res.once?.('close', stop);
  req.signal?.addEventListener('abort', stop);
  if (req.signal?.aborted || req.aborted) stop();
  try {
    const background = req.headers?.['x-gamenote-work'] === 'import';
    await context.run({ metrics, signal: controller.signal, background }, route);
  } finally {
    // Drop remaining joins if another part of a batch failed first.
    controller.abort(failure(504));
    clearTimeout(timer);
    req.off?.('aborted', stop);
    res.off?.('close', stop);
    req.signal?.removeEventListener('abort', stop);
    if (process.env.CATALOG_METRICS === '1') {
      console.log(JSON.stringify({ ...metrics, status: res.statusCode, ms: Math.round(performance.now() - started) }));
    }
  }
}

module.exports = { backgroundRequest, observe, job, signal, optionalRead, untilAbort, mark, add, key, failure };
