const { randomUUID } = require('node:crypto');
const { add, mark, key, failure, signal } = require('./request');

// One small record per Twitch application. EVAL + TIME + GET (+ SET on
// mutation). Use server time for both start spacing and lease expiration.
const script = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local raw = redis.call('GET', KEYS[1])
local state = raw and cjson.decode(raw) or {next=0, batch=0, pause=0, active={}}
local count = 0
for id, expiry in pairs(state.active) do
  if expiry <= now then state.active[id] = nil else count = count + 1 end
end
local id = ARGV[2]
if ARGV[1] == 'release' then
  state.active[id] = nil
  state.pause = math.max(state.pause, now + tonumber(ARGV[3]))
else
  if state.pause > now then return {429, state.pause - now} end
  local earliest = state.next
  if ARGV[1] == 'batch' then earliest = math.max(earliest, state.batch) end
  if earliest > now then return {503, earliest - now} end
  if count >= 7 then return {503, 500} end
  state.next = now + 280
  if ARGV[1] == 'batch' then state.batch = now + 1000 end
  state.active[id] = now + 11000
end
redis.call('SET', KEYS[1], cjson.encode(state), 'PX', math.max(12000, state.pause - now + 1000))
return {200, id}
`;

let unavailableUntil = 0;

function unavailable() {
  mark({ coordinatorFailure: true });
  return failure(503, 2);
}

async function command(action, id, pauseMs = 0) {
  const { UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: token, IGDB_CLIENT_ID } = process.env;
  if (!/^https:\/\/[a-z0-9-]+\.upstash\.io\/?$/i.test(url) || !token || !IGDB_CLIENT_ID) throw unavailable();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 400);
  const stop = action === 'release' ? controller.signal : AbortSignal.any([signal(), controller.signal]);
  const scope = key('igdb', IGDB_CLIENT_ID);
  try {
    add('redisCommands', 4);
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: stop,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(['EVAL', script, '1', scope, action, id, String(pauseMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    const { result, error } = await response.json();
    if (error || !Array.isArray(result) || result.length !== 2) throw unavailable();
    const [status, value] = result;
    if (status === 200 && value === id) return;
    if (action !== 'release' && [429,503].includes(status) && Number.isSafeInteger(value) && value > 0) {
      add('redisCommands', -1);
      mark({ rejected: true });
      throw Object.assign(failure(status, Math.ceil(value / 1000)), { denied: true });
    }
    throw unavailable();
  } catch (error) {
    // A disconnected reader is not evidence that the coordinator is down.
    // If Redis granted the abandoned request, its lease still expires.
    if (action !== 'release') signal().throwIfAborted();
    if (error.denied) throw error;
    unavailableUntil = Date.now() + 2000;
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
}

async function release(id, pauseMs) {
  if (!id) return;
  try {
    await command('release', id, pauseMs);
  } catch {
    // The lease will expire. Do not lose data already read successfully.
    unavailableUntil = Date.now() + Math.max(2000, pauseMs);
    mark({ releaseFailure: true });
  }
}

async function acquire(batch) {
  const mode = process.env.IGDB_COORDINATION;
  if (!mode || mode === 'local') return;
  if (mode !== 'redis' || Date.now() < unavailableUntil) throw unavailable();
  const id = randomUUID();
  const start = performance.now();
  await command(batch ? 'batch' : 'interactive', id);
  // Four 280 ms gaps leave 120 ms for drift. Reject slow round trips.
  if (performance.now() - start > 90) {
    await release(id, 0);
    throw unavailable();
  }
  return id;
}

module.exports = { acquire, release, script };
