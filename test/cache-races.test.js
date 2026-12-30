const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('./request');
const cache = require('../api/lib/cache');
const igdb = require('../api/lib/igdb');

test('an earlier duration query cannot erase a newer overlapping result', async t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  let finish;
  const post = t.mock.method(igdb, 'post', async () => new Promise(resolve => { finish = resolve; }));
  const first = request('games/durations', { ids: '801,802' });
  now++;
  post.mock.mockImplementation(async () => [{ game_id: 801, normally: 300 }]);
  assert.equal((await request('games/801/time-to-beat')).status, 200);
  finish([]);
  await first;
  assert.equal((await request('games/801/time-to-beat')).data.main_extra_seconds, 300);
  assert.equal(post.mock.callCount(), 2);
});

test('known absence avoids a second gallery POST and invalidates earlier images', async t => {
  const post = t.mock.method(igdb, 'post', async () => [{ id: 88, screenshots: [{ id: 98, image_id: 'pic' }] }]);
  assert.equal((await request('games/88/screenshots')).data.count, 1);
  post.mock.mockImplementation(async () => []);
  assert.equal((await request('games/88/overview')).status, 404);
  assert.equal((await request('games/88/screenshots')).data.count, 0);
  await request('games/metadata', { ids: '89' });
  assert.equal((await request('games/89/screenshots')).data.count, 0);
  assert.equal(post.mock.callCount(), 3);
});

test('a fresher local gallery wins over an older regional expansion in both views', async t => {
  const regional = require('../api/lib/catalogCache');
  const recent = { count: 1, results: [{ id: 21, image: 'recent' }] };
  cache.set('shots:557', recent, 10000);
  t.mock.method(regional, 'read', async () => ({
    fetchedAt: Date.now() - 1000,
    value: { game: { id: 557 }, screenshots: { count: 0, results: [] } },
  }));
  const result = await request('games/557/overview');
  assert.deepEqual(result.data.screenshots, recent);
  assert.deepEqual((await request('games/557/screenshots')).data, recent);
  assert.deepEqual((await request('games/metadata', { ids: '557' })).data.results[0].screenshots, recent);
});

test('standalone gallery rejects unrelated images without publishing them', async t => {
  const post = t.mock.method(igdb, 'post', async () => [{ id: 511, screenshots: [{ id: 1, image_id: 'pic' }] }]);
  const reply = await request('games/512/screenshots');
  assert.equal(reply.headers['X-Gamenote-Fallback'], '1');
  assert.deepEqual(reply.data, { count: 0, results: [] });
  post.mock.mockImplementation(async () => [{ id: 512, screenshots: [] }]);
  assert.equal((await request('games/512/screenshots')).headers['X-Gamenote-Fallback'], undefined);
  assert.equal(post.mock.callCount(), 2);
});

test('one corrupt regional entry does not disable healthy neighboring keys', async t => {
  const regional = require('../api/lib/catalogCache');
  const context = Symbol.for('@vercel/request-context');
  process.env.CATALOG_L2 = '1';
  const shared = new Map();
  global[context] = { get: () => ({ cache: shared }) };
  t.after(() => { delete global[context]; delete process.env.CATALOG_L2; });
  await regional.write(61, { id: 61, name: 'Good', screenshots: [] }, Date.now());
  const get = shared.get.bind(shared);
  shared.get = key => get(key) ?? '{';
  assert.equal(await regional.read(62, x => x), undefined);
  assert.equal((await regional.read(61, x => x))?.value.name, 'Good');
});

test('omitted expansion lets legacy details stay warm without caching an empty gallery', async t => {
  const post = t.mock.method(igdb, 'post', async () => [{ id: 101, name: 'No expansion' }]);
  assert.equal((await request('games/101')).data.name, 'No expansion');
  assert.equal((await request('games/101')).data.name, 'No expansion');
  assert.equal(post.mock.callCount(), 1);
  post.mock.mockImplementation(async () => [{ id: 101, screenshots: [{ id: 44, image_id: 'pic' }] }]);
  assert.equal((await request('games/101/screenshots')).data.count, 1);
  post.mock.mockImplementation(async () => [{ id: 101, name: 'Updated' }]);
  assert.equal((await request('games/101/overview')).data.screenshots.count, 1);
  assert.equal(post.mock.callCount(), 3);
});
