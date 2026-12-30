const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('./request');
const igdb = require('../api/lib/igdb');
const { toDetails } = require('../api/lib/map');

test('web detail and mobile preview, gallery and save share one complete record', async t => {
  const row = { id: 61, name: 'A', screenshots: [{ id: 9, image_id: 'pic' }],
    platforms: [{ id: 6, name: 'PC (Microsoft Windows)' }], first_release_date: 86400 };
  const post = t.mock.method(igdb, 'post', async () => [row]);
  const readers = Array.from({ length: 50 }, () => request('games/61/overview'));
  const detail = request('games/61');
  const shots = request('games/61/screenshots');
  for (const result of await Promise.all(readers)) {
    assert.deepEqual(result.data.game, toDetails(row));
    assert.deepEqual(result.data.game, (await detail).data);
    assert.deepEqual(result.data.screenshots, (await shots).data);
  }
  assert.deepEqual((await request('games/61/overview')).data.game, toDetails(row));
  assert.equal(post.mock.callCount(), 1);
});

test('missing, corrupt and explicitly empty galleries', async t => {
  const row = { id: 62, name: 'B' };
  const post = t.mock.method(igdb, 'post', async () => [row]);
  assert.equal((await request('games/62/overview')).data.screenshots.count, 0);
  row.screenshots = [{ id: 2 }];
  assert.equal((await request('games/62/overview')).status, 502);
  row.screenshots = [];
  assert.deepEqual((await request('games/62/overview')).data.screenshots, { count: 0, results: [] });
  assert.equal(post.mock.callCount(), 3);
});

test('one reader leaving does not cancel its sibling', async t => {
  let resume;
  const controller = new AbortController();
  t.mock.method(igdb, 'post', async () => new Promise(resolve => { resume = resolve; }));
  const first = request('games/63/overview', {}, { signal: controller.signal });
  const second = request('games/63/overview');
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.equal((await first).status, 504);
  resume([{ id: 63, name: 'C', screenshots: [] }]);
  assert.equal((await second).status, 200);
});

test('overview distinguishes all failures and never stores them as a miss', async t => {
  assert.equal((await request('games/0/overview')).status, 400);
  const post = t.mock.method(igdb, 'post', async () => []);
  for (const status of [429,502,503,504]) {
    post.mock.mockImplementation(async () => { throw { status, retry: 5 }; });
    const result = await request('games/64/overview');
    assert.equal(result.status, status);
    assert.equal(result.headers['Retry-After'], '5');
  }
  post.mock.mockImplementation(async () => []);
  assert.equal((await request('games/64/overview')).status, 404);
});
