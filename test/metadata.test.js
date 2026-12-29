const test = require('node:test');
const assert = require('node:assert/strict');
const igdb = require('../api/lib/igdb');
const request = require('./request');
const metadata = ids => request('games/metadata', { ids });
const row = id => ({ id, name: String(id), screenshots: [] });

test('overlapping imports and details join per ID and preserve independent orders', async t => {
  const post = t.mock.method(igdb, 'post', async (_, body) =>
    body.match(/where id = \(([0-9,]+)\)/)[1].split(',').map(Number).map(row));
  const [a,b,c] = await Promise.all([metadata('3,1,2,1'), metadata('2,4,3'), request('games/2/overview')]);
  assert.deepEqual(a.data.results.map(x => x.id), [3,1,2]);
  assert.deepEqual(b.data.results.map(x => x.id), [2,4,3]);
  assert.deepEqual(b.data.results[0], { id: 2, ...c.data });
  assert.equal((await request('games/4')).data.id, 4);
  assert.equal(post.mock.callCount(), 2);
  assert.match(post.mock.calls[0].arguments[1], /where id = \(1,2,3\); limit 3;/);
  assert.match(post.mock.calls[1].arguments[1], /where id = \(4\); limit 1;/);
});

test('metadata validates 274 characters, group isolation, credentials and missing order', async t => {
  const post = t.mock.method(igdb, 'post', async () => [row(1000000002)]);
  const ids = Array.from({ length: 25 }, (_,i) => 1000000000 + i);
  assert.equal(ids.join(',').length, 274);
  for (const raw of ['', '0','01','1,,2','2,'.repeat(25)+'3',ids.join(',')+',1',['1','2']]) {
    assert.equal((await metadata(raw)).status, 400);
  }
  assert.equal((await request('games/metadata', { ids: '1', include: 'profile' })).status, 400);
  assert.equal(post.mock.callCount(), 0);
  const { data } = await metadata(ids.join(','));
  assert.equal(data.count, 1);
  assert.deepEqual(data.missing, ids.filter(id => id !== 1000000002));
  process.env.API_SECRET = 'fixture';
  t.after(() => delete process.env.API_SECRET);
  for (const path of ['games/metadata','games/1000000002/overview']) {
    assert.equal((await request(path, { key: 'denied' })).status, 401);
    assert.equal((await request(path, {}, { method: 'OPTIONS', query: {} })).status, 204);
  }
  assert.equal((await request('games/1000000002/overview', {}, {
    headers: { authorization: 'Bearer fixture' }, query: {},
  })).status, 200);
  assert.equal(post.mock.callCount(), 1);
});

test('do not publish partial metadata, missing IDs or negatives on failure', async t => {
  let response;
  const post = t.mock.method(igdb, 'post', async () => response);
  for (response of [[row(25),row(25)], [row(25),row(900)], [row(25),{ id: 26 }], [row(25),null]]) {
    const result = await metadata('25,26');
    assert.equal(result.status, 502);
    assert.equal(result.data.missing, undefined);
  }
  for (const status of [429,503,504]) {
    post.mock.mockImplementation(async () => { throw { status }; });
    assert.equal((await metadata('25,26')).status, status);
  }
  post.mock.mockImplementation(async () => []);
  assert.deepEqual((await metadata('25,26')).data, { count: 0, results: [], missing: [25,26] });
  assert.equal((await request('games/26/overview')).status, 404);
  assert.equal(post.mock.callCount(), 8);
});
