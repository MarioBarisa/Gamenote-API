const { backgroundRequest, job, signal, key, mark, add, failure } = require('./request');
const permit = require('./permit');
const { simulate, fixture } = require('./fixture');
const queue = require('./queue');
const pending = new Map();
// Admission includes jobs waiting for OAuth. Optional routes share turns
// with existing clients, but cannot fill a whole lane on their own.
const pools = {
  search:      { lane: 'search',      max: 22, active: 0 },
  interactive: { lane: 'interactive', max: 20, active: 0 },
  overview:    { lane: 'interactive', max: 6,  active: 0 },
  secondary:   { lane: 'secondary',   max: 22, active: 0 },
  optional:    { lane: 'secondary',   max: 5,  active: 0 },
  background:  { lane: 'background',  max: 3,  active: 0 },
};
let tokenCache;
let refreshing;
let throttles = 0;

function retryMs(value) {
  if (/^\d+$/.test(value)) return Math.max(1000, Number(value) * 1000);
  const date = Date.parse(value);
  if (date > Date.now()) return date - Date.now();
  return 2000 * 2 ** Math.min(5, throttles++) + Math.floor(Math.random() * 250);
}

async function discard(response) {
  try {
    await response.body?.cancel();
  } catch {
    // A closed stream must not mask a rate limit or a rejected token.
  }
}

async function throttled(response) {
  const delay = retryMs(response.headers.get('retry-after'));
  queue.pause(delay);
  await discard(response);
  throw Object.assign(failure(429, Math.ceil(delay / 1000)), { delay });
}

async function requestToken() {
  const { IGDB_CLIENT_ID, IGDB_CLIENT_SECRET } = process.env;
  if (!IGDB_CLIENT_ID || !IGDB_CLIENT_SECRET) throw failure(503);
  add('refreshes');
  const res = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST', signal: signal(), redirect: 'error',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: IGDB_CLIENT_ID, client_secret: IGDB_CLIENT_SECRET, grant_type: 'client_credentials',
    }),
  });
  if (!res.ok) {
    if (res.status === 429) return throttled(res);
    await discard(res);
    throw failure(503, 2);
  }
  const data = await res.json();
  signal().throwIfAborted();
  if (typeof data?.access_token !== 'string' || !data.access_token) throw failure(502);
  tokenCache = {
    value: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 0) * 1000,
  };
  return tokenCache;
}

function getToken() {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 10000) return tokenCache;
  if (!refreshing) refreshing = job(requestToken, () => { refreshing = undefined; });
  return refreshing();
}

async function send(endpoint, body, token) {
  const started = performance.now();
  add('attempts');
  try {
    const res = await fetch('https://api.igdb.com/v4/' + endpoint, {
      method: 'POST', signal: signal(), body, redirect: 'error',
      headers: {
        'Client-ID': process.env.IGDB_CLIENT_ID, Authorization: 'Bearer ' + token.value,
        'Content-Type': 'text/plain', Accept: 'application/json',
      },
    });
    if (res.status !== 200 || res.headers.has('content-range')) {
      if (res.status === 429) {
        add('throttled');
        return await throttled(res);
      }
      await discard(res);
      if (res.status === 401) return null;
      throw failure(res.status === 503 ? 503 : 502);
    }
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
      throw failure(502);
    }
    throttles = 0;
    return rows;
  } finally {
    add('igdbMs', Math.round(performance.now() - started));
  }
}

async function query(endpoint, body, priority, recheck) {
  const batch = priority === 'background';
  for (let attempt = 0; attempt < 2; attempt++) {
    signal().throwIfAborted();
    queue.checkPause();
    const token = await getToken();
    let expiresAt;
    try {
      expiresAt = await queue.acquire(priority);
    } catch (error) {
      // Only a local refusal before the first send may free a joined
      // foreground reader to request its one game independently.
      if (batch && attempt === 0 && error.status === 503) error.deferredBeforeSend = true;
      throw error;
    }
    let lease;
    let pauseMs = 0;
    try {
      signal().throwIfAborted();
      // A lighter read may have been fulfilled by a queued detail expansion.
      if (recheck?.()) return null;
      lease = await permit.acquire(batch, batch ? 0 : expiresAt);
      if (lease) queue.confirmGrant(batch);
      signal().throwIfAborted();
      // Another active response may have started a pause during acquisition.
      queue.checkPause();
      const rows = await send(endpoint, body, token);
      if (rows) return rows;
      // A late rejection cannot invalidate another caller's newer token.
      if (tokenCache === token) tokenCache = undefined;
    } catch (error) {
      if (error.denied) mark({ rejected: true });
      if (error.status === 429) {
        pauseMs = error.delay || error.retry * 1000;
        if (!error.delay) queue.pause(pauseMs);
      }
      throw error;
    } finally {
      await permit.release(lease, pauseMs);
      queue.release();
    }
  }
  throw failure(502);
}

async function post(endpoint, body, priority = 'interactive', recheck) {
  if (backgroundRequest()) priority = 'background';
  signal()?.throwIfAborted();
  if (simulate()) return fixture(endpoint, body);
  const id = key(endpoint, body);
  if (pending.has(id)) mark({ cache: 'shared' });
  else {
    const pool = pools[priority];
    if (pool.active >= pool.max) {
      mark({ rejected: true });
      const deferredBeforeSend = priority === 'background' || priority === 'overview';
      throw Object.assign(failure(503, 1), { deferredBeforeSend });
    }
    pool.active++;
    pending.set(id, job(() => query(endpoint, body, pool.lane, recheck), () => {
      pending.delete(id);
      pool.active--;
    }));
  }
  try {
    return await pending.get(id)();
  } catch (error) {
    if (error.status) throw error;
    throw failure(error.name === 'TimeoutError' ? 504 : 502);
  }
}

module.exports = { post };
