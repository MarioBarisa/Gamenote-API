// Shared by requests on one warm Vercel instance, not across deployments.
const INTERVAL_MS = 350;
const TIMEOUT_MS = 10_000;
const pending = new Map();
const active = new Set();
let tokenCache;
let refreshing;
let nextStart = 0;
let queue = Promise.resolve();

function failure(status) {
  return Object.assign(new Error('Catalog request failed (' + status + ')'), { status });
}

async function requestToken() {
  const { IGDB_CLIENT_ID, IGDB_CLIENT_SECRET } = process.env;
  if (!IGDB_CLIENT_ID || !IGDB_CLIENT_SECRET) throw failure(503);
  const res = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: IGDB_CLIENT_ID,
      client_secret: IGDB_CLIENT_SECRET,
      grant_type: 'client_credentials',
    }),
  });
  if (!res.ok) throw failure(res.status);
  const data = await res.json();
  if (!data.access_token) throw failure(502);
  tokenCache = {
    value: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 5400) * 1000,
  };
  return tokenCache;
}

function getToken() {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 10_000) return tokenCache;
  if (!refreshing) refreshing = requestToken().finally(() => { refreshing = undefined; });
  return refreshing;
}

// Serialize request starts, not response bodies. Concurrent callers used to
// sleep until the same instant and then exceed the IGDB request rate together.
function waitForSlot(signal) {
  const slot = queue.then(async () => {
    if (active.size >= 8) await Promise.race(active);
    signal.throwIfAborted();
    const wait = nextStart - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    signal.throwIfAborted();
    nextStart = Date.now() + INTERVAL_MS;
  });
  queue = slot.catch(() => {});
  return slot;
}

async function send(endpoint, body, token, signal) {
  const res = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
    method: 'POST', signal, body,
    headers: {
      'Client-ID': process.env.IGDB_CLIENT_ID,
      Authorization: `Bearer ${token.value}`,
      'Content-Type': 'text/plain',
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw failure(res.status);
  }
  const rows = await res.json();
  if (!Array.isArray(rows)) throw failure(502);
  return rows;
}

async function query(endpoint, body) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let attempt = 0; ; attempt++) {
    const token = await getToken();
    await waitForSlot(signal);
    const response = send(endpoint, body, token, signal);
    const settled = response.catch(() => {});
    active.add(settled);
    try {
      return await response;
    } catch (error) {
      if (error.status !== 401 || attempt !== 0) throw error;
      // A late 401 must not invalidate another call's freshly renewed token.
      if (tokenCache === token) tokenCache = undefined;
    } finally {
      active.delete(settled);
    }
  }
}

// Share only identical in-flight reads. Never retain failed promises.
function post(endpoint, body) {
  const key = endpoint + ':' + body;
  if (!pending.has(key)) {
    pending.set(key, query(endpoint, body).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

module.exports = { post };
