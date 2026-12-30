const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const queue = require('./queue');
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
  if count >= 7 then return {503, 500, 'full'} end
  if earliest > now then
    -- Stagger one-shot foreground retries across instances. A hint is not
    -- permission to send: the next EVAL must still check pause and capacity.
    local hint = math.max(earliest, state.nextHint or 0)
    if ARGV[1] == 'interactive' and hint - now <= tonumber(ARGV[4] or 0) then
      state.nextHint = hint + 320
      redis.call('SET', KEYS[1], cjson.encode(state), 'PX', 12000)
      return {503, hint - now, 'wait'}
    end
    return {503, earliest - now, 'slot'}
  end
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

async function command(action, id, pauseMs = 0, budgetMs = 0) {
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
      body: JSON.stringify(['EVAL', script, '1', scope, action, id, String(pauseMs), String(budgetMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    const { result, error } = await response.json();
    if (error || !Array.isArray(result)) throw unavailable();
    const [status, value, reason] = result;
    if (status === 200 && value === id && result.length === 2) return;
    if (action === 'release' || !Number.isSafeInteger(value) || value <= 0) throw unavailable();
    const paused = status === 429 && result.length === 2;
    const busy = status === 503 && result.length === 3 && ['slot', 'wait', 'full'].includes(reason);
    if (!paused && !busy) throw unavailable();
    // Only wait hints mutate state. Plain denials omit the fourth command (SET).
    if (reason !== 'wait') add('redisCommands', -1);
    add(reason === 'wait' ? 'redisHints' : 'redisDenied');
    throw Object.assign(failure(status, Math.ceil(value / 1000)), { denied: true, reason, waitMs: value });
  } catch (error) {
    // A disconnected reader is not evidence that the coordinator is down.
    // If Redis granted the abandoned request, its lease still expires.
    if (error.denied) throw error;
    mark({ redisCostEstimated: true });
    if (action !== 'release') signal().throwIfAborted();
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

const maxGrantMs = 90;

async function reserve(action, budgetMs) {
  const id = randomUUID();
  const start = performance.now();
  await command(action, id, 0, budgetMs);
  // Four 280 ms gaps leave 120 ms for drift. Never send on a late grant.
  if (performance.now() - start > maxGrantMs) {
    add('lateGrants');
    unavailableUntil = Date.now() + 2000;
    await release(id, 0);
    throw unavailable();
  }
  return id;
}

async function acquire(batch, expiresAt = 0) {
  const mode = process.env.IGDB_COORDINATION;
  if (!mode || mode === 'local') return;
  if (mode !== 'redis' || Date.now() < unavailableUntil) throw unavailable();
  const action = batch ? 'batch' : 'interactive';
  // A local backlog must not reserve seconds of shared hints. Allow one
  // short recheck for a client read, including a parallel Mobile section.
  const remainingMs = Math.min(2000, expiresAt - performance.now());
  const budgetMs = Math.max(0, Math.floor(remainingMs - maxGrantMs));
  try {
    return await reserve(action, budgetMs);
  } catch (error) {
    // No polling on capacity, outages, batches or provider backoff.
    if (batch || error.reason !== 'wait' || error.waitMs > budgetMs) throw error;
    const waitMs = error.waitMs + 2 + Math.floor(Math.random() * 10);
    if (performance.now() + waitMs >= expiresAt) throw error;
    const resume = queue.holdForHint();
    try {
      await sleep(waitMs, undefined, { signal: signal() });
      add('queueMs', waitMs);
      signal().throwIfAborted();
      queue.checkPause();
      if (performance.now() >= expiresAt || Date.now() < unavailableUntil) throw error;
      return await reserve(action, 0);
    } finally {
      resume();
    }
  }
}

module.exports = { acquire, release, script };
