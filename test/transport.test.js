const test = require('node:test');
const assert = require('node:assert/strict');
const { createCache } = require('../api/lib/cache');
const igdb = require('../api/lib/igdb');
const request = require('./request');

function useFixtureCredentials(t) {
  const saved = { IGDB_CLIENT_ID: process.env.IGDB_CLIENT_ID, IGDB_CLIENT_SECRET: process.env.IGDB_CLIENT_SECRET };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.IGDB_CLIENT_ID = 'fixture';
  process.env.IGDB_CLIENT_SECRET = 'fixture';
}

test('LRU reads update recency without extending the TTL', t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const cache = createCache(2);
  cache.set('a', 1, 10);
  cache.set('b', 2, 20);
  now += 5;
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3, 10);
  assert.equal(cache.get('b'), null);
  now += 5;
  assert.equal(cache.get('a'), null);
  assert.equal(cache.get('c'), 3);
});

test('a sequential details + screenshots lookup needs one data read', async t => {
  const post = t.mock.method(igdb, 'post', async () => [
    { id: 700, name: 'Test', screenshots: [{ id: 4, image_id: 'pic' }] },
  ]);
  assert.equal((await request('games/700')).status, 200);
  assert.deepEqual((await request('games/700/screenshots')).data, {
    count: 1, results: [{ id: 4, image: 'https://images.igdb.com/igdb/image/upload/t_1080p/pic.jpg' }],
  });
  assert.equal(post.mock.callCount(), 1);
});

test('Twitch auth, concurrent requests, IGDB errors and recovery through the real transport', async t => {
  useFixtureCredentials(t);
  const tokens = [];
  const calls = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'POST');
    assert.ok(init.signal instanceof AbortSignal);
    if (url === 'https://id.twitch.tv/oauth2/token') {
      tokens.push(init.body.get('grant_type'));
      return Response.json({ access_token: 'fixture' + tokens.length, expires_in: 3600 });
    }
    assert.equal(init.headers.Authorization, 'Bearer fixture' + tokens.length);
    assert.equal(init.headers['Client-ID'], 'fixture');
    calls.push({ url, body: init.body, at: Date.now() });
    const code = status;
    status = 200;
    return Response.json(url.endsWith('/games') ? [{ id: 804 }] : [{ game_id: 805, normally: 60 }], { status: code });
  });

  const replies = await Promise.all([
    ...Array.from({ length: 10 }, () => request('games/804/similar')),
    request('games/805/time-to-beat'),
  ]);
  assert.ok(replies.every(r => r.status === 200));
  assert.deepEqual(tokens, ['client_credentials']);
  assert.deepEqual(calls.map(c => c.url), [
    'https://api.igdb.com/v4/games', 'https://api.igdb.com/v4/game_time_to_beats',
  ]);
  assert.ok(calls[1].at - calls[0].at >= 300);

  status = 429;
  assert.equal((await request('games/804/insights')).status, 429);
  assert.equal(calls.length, 3);
  assert.equal((await request('games/804/insights')).status, 429);
  assert.equal(calls.length, 3);
  // Respect the new shared backoff before the original recovery assertions.
  await new Promise(resolve => setTimeout(resolve, 2300));
  status = 401;
  assert.equal((await request('games/804/insights')).status, 200);
  assert.equal(tokens.length, 2);
  assert.equal(calls.length, 5);
});

test('a ninth IGDB read waits until an active request completes', async t => {
  useFixtureCredentials(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now += 400);
  const releases = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/oauth2/')) return Response.json({ access_token: 'fixture' });
    await new Promise(resolve => releases.push(resolve));
    return Response.json([]);
  });
  const calls = Array.from({ length: 9 }, (_, i) => igdb.post('games', 'fields id; where id = ' + i + ';'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases.length, 8);
  releases[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases.length, 9);
  for (const release of releases) release();
  await Promise.all(calls);
});
