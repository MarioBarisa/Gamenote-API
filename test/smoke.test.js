const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readdirSync, unlinkSync, rmdirSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { checkRoutes } = require('../scripts/smoke');
const { allowLive, createGuard, claimOnce } = require('../scripts/smoke-guard');
const request = require('./request');

const games = 'https://api.igdb.com/v4/games';
const token = 'https://id.twitch.tv/oauth2/token';
const init = { method: 'POST' };

function fixture(send) {
  let time = 0;
  const advance = ms => { time += ms; };
  const now = () => time;
  return { guard: createGuard(send, now, advance), advance, now };
}

test('live mode needs both opt-ins, refuses hosted runtimes and cannot restart', () => {
  const env = { CATALOG_LIVE: '1' };
  const args = ['--live'];
  assert.equal(allowLive(args, env), true);
  assert.equal(allowLive([], env), false);
  assert.equal(allowLive(args, {}), false);
  for (const flag of ['CI', 'VERCEL', 'VERCEL_ENV', 'VERCEL_TARGET_ENV', 'GITHUB_ACTIONS', 'NODE_ENV','NODE_TEST_CONTEXT']) {
    assert.equal(allowLive(args, { ...env, [flag]: 'production' }), false);
  }
  const dir = mkdtempSync(join(tmpdir(), 'gamenote-smoke-test-'));
  try {
    claimOnce(dir);
    assert.throws(() => claimOnce(dir), { code: 'EEXIST' });
  } finally {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  }
});

test('a fixture success or legacy fallback cannot pass as a live search', async () => {
  for (const fallback of [false, true]) {
    const { guard } = fixture(() => { throw new Error(); });
    const logs = [];
    await assert.rejects(checkRoutes(guard, async route => ({
      status: 200, headers: fallback && route === 'games' ? { 'X-Gamenote-Fallback': '1' } : {},
      data: route === 'health' ? { status: 'ok' } : { count: 0, results: [] },
    }), event => logs.push(event)));
    assert.equal(logs.length, 2);
    assert.equal(logs[1].valid, false);
    assert.equal(guard.counts.igdb, 0);
  }
});

test('only exact HTTPS POST targets are accepted, a parallel caller stops the run', async () => {
  for (const [url, options] of [[games + '?test', init], [games, { method: 'GET' }],
    ['https://unrelated.example/v4/games', init], [games.replace('https','http'), init]]) {
    const { guard } = fixture(() => Response.json([]));
    await guard.beginRoute();
    await assert.rejects(guard.fetch(url, options));
    assert.equal(guard.counts.igdb, 0);
  }
  const { guard } = fixture(() => Response.json([]));
  await guard.beginRoute();
  const results = await Promise.allSettled([guard.fetch(games, init), guard.fetch(games, init)]);
  assert.ok(results.every(r => r.status === 'rejected'));
  assert.equal(guard.counts.igdb, 1);
});

test('401, 403, 429, partial reads, slow bodies and invalid JSON trip the same one-shot stop', async () => {
  for (const status of [401,403,429,500,206,'slow','network','body','schema']) {
    const { guard, advance } = fixture(() => {
      if (status === 'network') throw new Error('redacted');
      if (status === 'body') return new Response('[');
      if (status === 'schema') return Response.json([{}]);
      if (status === 'slow') { advance(3001); return Response.json([]); }
      return Response.json([], { status, headers: { 'Retry-After': '8' } });
    });
    await guard.beginRoute();
    await assert.rejects(guard.fetch(games, init));
    await assert.rejects(guard.fetch(token, init));
    assert.deepEqual(guard.counts, { igdb: 1, oauth: 0 });
    if (status === 429) assert.equal(guard.failure().retrySeconds, 8);
    assert.doesNotMatch(JSON.stringify(guard.failure()), /redacted/);
  }
});

test('series expansion cannot exceed the remaining global or route budget', async () => {
  for (const previous of [0,11]) {
    const { guard } = fixture(() => Response.json([]));
    for (let i=0; i<previous; i++) {
      await guard.beginRoute();
      await guard.fetch(games, init);
    }
    await guard.beginRoute();
    await guard.fetch(games, init);
    if (!previous) await guard.fetch(games, init);
    await assert.rejects(guard.fetch(games, init));
    assert.equal(guard.counts.igdb, previous ? 12 : 2);
    assert.equal(guard.failure().reason, previous ? 'budget exhausted' : 'route deadline');
  }
  const { guard } = fixture(() => Response.json({ access_token: 'fixture', expires_in: 3600 }));
  await guard.beginRoute();
  await guard.fetch(token, init);
  await assert.rejects(guard.fetch(token, init));
  assert.equal(guard.counts.oauth, 1);
});

test('the real router checks all 13 routes, including cache hits and missing durations', async t => {
  const starts = [];
  const finishes = [];
  const { guard, now, advance } = fixture((url, options) => {
    assert.equal(options.redirect, 'error');
    starts.push(now());
    const game = { id: 1, name: 'The Witcher 3: Wild Hunt', screenshots: [] };
    const data = url === token ? { access_token: 'fixture', expires_in: 3600 }
      : url.endsWith('game_time_to_beats') ? [] : [{ ...game, franchises: [{ games: [game] }] }];
    const response = Response.json(data);
    response.json = async () => {
      advance(40);
      finishes.push(now());
      return data;
    };
    return response;
  });
  const base = Date.now();
  t.mock.method(Date, 'now', () => base + now());
  t.mock.method(global, 'fetch', guard.fetch);
  process.env.IGDB_CLIENT_ID = 'fixture';
  process.env.IGDB_CLIENT_SECRET = 'fixture';
  const logs = [];
  await checkRoutes(guard, request, event => logs.push(event));
  assert.equal(logs.length, 13);
  assert.equal(new Set(logs.map(row => row.route)).size, 13);
  assert.ok(logs.every(row => row.valid));
  assert.equal(logs.find(row => row.route.endsWith('time-to-beat')).status, 404);
  assert.equal(guard.counts.oauth, 1);
  assert.equal(guard.counts.igdb, 8);
  assert.ok(starts.slice(1).every((time,i) => time - finishes[i] >= 5000));
  assert.doesNotMatch(JSON.stringify(logs), /Witcher|access_token|fixture/);
});
