const { job, signal, key, mark, add, failure } = require('./request');
const permit = require('./permit');
const { simulate, fixture } = require('./fixture');
const queue = require('./queue');
const pending = new Map();
let batchJobs = 0;
let tokenCache;
let refreshing;
let throttles = 0;

function retryMs(value) {
  if (/^\d+$/.test(value)) return Math.max(1000, Number(value) * 1000);
  const date = Date.parse(value);
  if (date > Date.now()) return date - Date.now();
  return 2000 * 2 ** Math.min(5, throttles++) + Math.floor(Math.random() * 250);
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
    await res.body?.cancel();
    if (res.status === 429) {
      const ms = retryMs(res.headers.get('retry-after'));
      queue.pause(ms);
      throw failure(429, Math.ceil(ms / 1000));
    }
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
      await res.body?.cancel();
      if (res.status === 401) return null;
      if (res.status === 429) {
        add('throttled');
        const delay = retryMs(res.headers.get('retry-after'));
        queue.pause(delay);
        throw Object.assign(failure(429, Math.ceil(delay / 1000)), { delay });
      }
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

async function query(endpoint, body, batch, recheck) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal().throwIfAborted();
    const token = await getToken();
    await queue.acquire(batch);
    let lease;
    let pauseMs = 0;
    try {
      signal().throwIfAborted();
      // A lighter read may have been fulfilled by a queued detail expansion.
      if (recheck?.()) return null;
      lease = await permit.acquire(batch);
      signal().throwIfAborted();
      const rows = await send(endpoint, body, token);
      if (rows) return rows;
      // A late rejection cannot invalidate another caller's newer token.
      if (tokenCache === token) tokenCache = undefined;
    } catch (error) {
      if (error.status === 429) {
        pauseMs = error.delay || error.retry * 1000;
        queue.pause(pauseMs);
      }
      throw error;
    } finally {
      await permit.release(lease, pauseMs);
      queue.release();
    }
  }
  throw failure(502);
}

async function post(endpoint, body, batch = false, recheck) {
  signal()?.throwIfAborted();
  if (simulate()) return fixture(endpoint, body);
  const id = key(endpoint, body);
  if (pending.has(id)) mark({ cache: 'shared' });
  else {
    // Also bound work waiting for OAuth before queue admission.
    if (batch ? batchJobs >= 3 : pending.size - batchJobs >= 14) {
      mark({ rejected: true });
      throw failure(503, 1);
    }
    if (batch) batchJobs++;
    pending.set(id, job(() => query(endpoint, body, batch, recheck), () => {
      pending.delete(id);
      if (batch) batchJobs--;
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
