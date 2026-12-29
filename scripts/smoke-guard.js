// Deliberately stricter than the production transport. A failed request
// consumes its slot and closes the gate, including internal OAuth retries.
const { setTimeout: sleep } = require('node:timers/promises');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

const oauth = 'https://id.twitch.tv/oauth2/token';
const games = 'https://api.igdb.com/v4/games';
const times = 'https://api.igdb.com/v4/game_time_to_beats';
const gapMs = 5000;
const maxNetworkMs = 3000;

function allowLive(args, env) {
  return args.length === 1 && args[0] === '--live' && env.CATALOG_LIVE === '1' &&
    !env.CI && !env.GITHUB_ACTIONS && !env.NODE_TEST_CONTEXT && !env.VERCEL &&
    !env.VERCEL_ENV && !env.VERCEL_TARGET_ENV && env.NODE_ENV !== 'production';
}

// One operator run, even across restarts. Store no keys or responses.
// Never remove the receipt to retry an interrupted run.
function claimOnce(dir = tmpdir()) {
  const day = new Date().toISOString().slice(0, 10);
  writeFileSync(join(dir, 'gamenote-igdb-smoke-' + day), '', { flag: 'wx', mode: 0o600 });
}

function validResponse(url, data) {
  if (url === oauth) return typeof data?.access_token === 'string' && data.access_token.length > 0 &&
    Number.isSafeInteger(data.expires_in) && data.expires_in > 10;
  const id = url === games ? 'id' : 'game_id';
  return Array.isArray(data) && data.every(row => Number.isSafeInteger(row?.[id]) && row[id] > 0);
}

function createGuard(send, now = () => performance.now(), wait = sleep) {
  const counts = { igdb: 0, oauth: 0 };
  let busy = false;
  let next = 0;
  let deadline = 0;
  let stopped;

  function stop(reason, response) {
    const retry = response?.headers.get('retry-after');
    stopped ||= { reason, status: response?.status,
      retrySeconds: /^\d{1,6}$/.test(retry) ? Number(retry) : undefined };
    throw new Error('Smoke stopped');
  }

  async function beginRoute() {
    if (busy || stopped) stop('stopped');
    if (next > now()) await wait(Math.ceil(next - now()));
    deadline = now() + 8900;
  }

  async function fetch(url, init) {
    if (busy || stopped) stop('overlap or stopped');
    if (init?.method !== 'POST' || ![oauth, games, times].includes(url)) stop('disallowed request');
    const kind = url === oauth ? 'oauth' : 'igdb';
    if (counts[kind] >= (kind === 'oauth' ? 1 : 12)) stop('budget exhausted');
    busy = true;
    try {
      const remaining = Math.ceil(next - now());
      if (now() + Math.max(0, remaining) + maxNetworkMs >= deadline) stop('route deadline');
      if (remaining > 0) await wait(remaining, undefined, { signal: init.signal });
      if (stopped || now() < next || now() + maxNetworkMs >= deadline) stop('route deadline');
      const timeout = AbortSignal.timeout(maxNetworkMs);
      const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      signal.throwIfAborted();
      const start = now();
      counts[kind]++;
      const response = await send(url, { ...init, signal, redirect: 'error' });
      if (response.status !== 200 || response.redirected || response.headers.has('content-range')) {
        await response.body?.cancel().catch(() => {});
        stop('unexpected response', response);
      }
      const data = await response.json();
      signal.throwIfAborted();
      if (stopped || now() - start >= maxNetworkMs) stop('slow response');
      if (!validResponse(url, data)) stop('unexpected schema');
      return Response.json(data);
    } catch {
      stop('transport or body failure');
    } finally {
      next = now() + gapMs;
      busy = false;
    }
  }

  return { beginRoute, fetch, stop, counts, failure: () => stopped };
}

module.exports = { createGuard, allowLive, claimOnce };
