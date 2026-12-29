const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('./request');
const igdb = require('../api/lib/igdb');
const cache = require('../api/lib/cache');
const regional = require('../api/lib/catalogCache');
const { toDetails } = require('../api/lib/map');

for (const first of ['legacy', 'overview', 'metadata']) {
  test('partial image expansion preserves legacy details when ' + first + ' starts first', async t => {
    const id = { legacy: 721, overview: 722, metadata: 723 }[first];
    const game = { id, name: 'Zelda', screenshots: [{ image_id: 'pic' }] };
    const post = t.mock.method(igdb, 'post', async () => [game]);
    const calls = {
      legacy: () => request('games/' + id),
      overview: () => request('games/' + id + '/overview'),
      metadata: () => request('games/metadata', { ids: String(id) }),
    };
    const order = [first, ...Object.keys(calls).filter(name => name !== first)];
    const results = await Promise.all(order.map(name => calls[name]()));
    const replies = Object.fromEntries(order.map((name, i) => [name, results[i]]));
    assert.equal(replies.legacy.status, 200);
    assert.deepEqual(replies.legacy.data, toDetails(game));
    assert.equal(replies.legacy.headers['X-Gamenote-Fallback'], undefined);
    assert.equal(replies.overview.status, 502);
    assert.equal(replies.metadata.status, 502);
    assert.equal(replies.metadata.data.missing, undefined);
    assert.equal(post.mock.callCount(), 1);
    assert.equal(cache.get('details:' + id), null);
    assert.equal(cache.get('shots:' + id), null);
    post.mock.mockImplementation(async () => [{ id, screenshots: [{ id: 8, image_id: 'valid' }] }]);
    assert.equal((await request('games/' + id + '/screenshots')).data.results[0].id, 8);
    assert.equal(post.mock.callCount(), 2);
  });
}

test('bad galleries do not invalidate a good legacy record or an entire game', async t => {
  const post = t.mock.method(igdb, 'post', async () => []);
  for (const [i, screenshots] of [null, {}, [null], [{ id: 0 }]].entries()) {
    const id = 740 + i;
    const row = { id, name: 'Valid game', screenshots };
    post.mock.mockImplementation(async () => [row]);
    assert.deepEqual((await request('games/' + id)).data, toDetails(row));
    assert.equal((await request('games/' + id)).data.id, id);
    assert.equal(cache.get('details:' + id), null);
  }
  assert.equal(post.mock.callCount(), 4);
});

function useRegion(t) {
  const context = Symbol.for('@vercel/request-context');
  const shared = new Map();
  process.env.CATALOG_L2 = '1';
  global[context] = { get: () => ({ cache: shared }) };
  t.after(() => { delete global[context]; delete process.env.CATALOG_L2; });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return ms => { now += ms; };
}

test('batch absence survives negative expiry and a late old regional write', async t => {
  const advance = useRegion(t);
  const old = { id: 765, name: 'Old', screenshots: [] };
  const time = Date.now();
  const post = t.mock.method(igdb, 'post', async () => [old]);
  assert.equal((await request('games/765')).data.name, 'Old');
  cache.remove('details:765');
  advance(1000);
  post.mock.mockImplementation(async () => []);
  assert.deepEqual((await request('games/metadata', { ids: '765' })).data.missing, [765]);
  assert.equal((await request('games/765')).status, 404);
  assert.equal(post.mock.callCount(), 2);
  await regional.write(765, old, time);
  advance(121000);
  post.mock.mockImplementation(async () => [{ ...old, name: 'Rechecked' }]);
  assert.equal((await request('games/765')).data.name, 'Rechecked');
  assert.equal(post.mock.callCount(), 3);
  cache.remove('details:765');
  assert.equal((await request('games/765')).data.name, 'Rechecked');
  assert.equal(post.mock.callCount(), 3);
});

test('older negative result does not hide a newer positive regional record', async t => {
  const advance = useRegion(t);
  const old = Date.now();
  advance(100);
  await regional.write(766, { id: 766, name: 'New', screenshots: [] }, Date.now());
  await regional.invalidate(766, old);
  assert.equal((await request('games/766')).data.name, 'New');
});

test('regional invalidation also rules out stale fallback on a second cold instance', async t => {
  const advance = useRegion(t);
  const post = t.mock.method(igdb, 'post', async () => [{ id: 767, name: 'Old', screenshots: [] }]);
  await request('games/767');
  advance(regional.freshMs + 1);
  await regional.invalidate(767, Date.now());
  post.mock.mockImplementation(async () => { throw { status: 503 }; });
  assert.equal((await request('games/767/overview')).status, 503);
  assert.equal(cache.stale('details:767'), null);
});

test('corrupt batch cannot publish missing IDs to a strict joiner', async t => {
  t.mock.method(igdb, 'post', async () => [
    { id: 781, name: 'Good', screenshots: [] },
    { id: 782, name: 'Invalid gallery', screenshots: [{ image_id: 'pic' }] },
  ]);
  const [whole, subset, legacy] = await Promise.all([
    request('games/metadata', { ids: '781,782,783' }),
    request('games/metadata', { ids: '783' }),
    request('games/781'),
  ]);
  assert.equal(whole.status, 502);
  assert.equal(subset.status, 502);
  assert.equal(subset.data.missing, undefined);
  assert.equal(legacy.data.name, 'Good');
  for (const id of [781,782,783]) assert.equal(cache.get('details:' + id), null);
});
