const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: drain } = require('node:timers/promises');
const request = require('./request');
const igdb = require('../api/lib/igdb');
const cache = require('../api/lib/cache');
const { signal } = require('../api/lib/request');

const row = id => ({ id, name: 'Game ' + id, screenshots: [{ id, image_id: 'pic' + id }] });
const open = (id, options) => request('games/' + id, {}, options);

test('one shared POST maps by ID and publishes only the requested game, gallery or confirmed absence', async t => {
  const post = t.mock.method(igdb, 'post', async () => [row(703), row(701)]);
  const [a,b,c,detail,shots] = await Promise.all([
    open(703), open(702), open(701), open('701/overview'), open('703/screenshots'),
  ]);
  assert.equal(post.mock.callCount(), 1);
  assert.match(post.mock.calls[0].arguments[1], /where id = \(701,702,703\); limit 3;$/);
  assert.equal(a.data.id, 703);
  assert.equal(c.data.id, 701);
  assert.equal(b.status, 404);
  assert.equal(b.headers['X-Gamenote-Fallback'], undefined);
  assert.deepEqual(detail.data.game, c.data);
  assert.equal(shots.data.results[0].id, 703);
  assert.equal((await open(702)).status, 404);
  assert.equal((await open('701/screenshots')).data.results[0].id, 701);
  assert.equal(post.mock.callCount(), 1);
});

test('unexpected, duplicate or interrupted grouped results cannot poison any cache entry', async t => {
  let response;
  const post = t.mock.method(igdb, 'post', async () => response);
  for (response of [[row(710), row(999)], [row(710), row(710)], [{ id: '710' }]]) {
    const replies = await Promise.all([open(710), open(711)]);
    assert.ok(replies.every(r => r.status === 404 && r.headers['X-Gamenote-Fallback'] === '1'));
    for (const id of [710,711,999]) {
      assert.equal(cache.get('details:' + id), null);
      assert.equal(cache.get('shots:' + id), null);
    }
  }
  post.mock.mockImplementation(async () => { throw { status: 429, retry: 5 }; });
  const denied = await Promise.all([open(710), open(711)]);
  assert.ok(denied.every(r => r.headers['Retry-After'] === '5'));
  assert.equal(post.mock.callCount(), 4);
  post.mock.mockImplementation(async () => [row(711), row(710)]);
  assert.deepEqual((await Promise.all([open(710), open(711)])).map(r => r.data.id), [710,711]);
  assert.equal(post.mock.callCount(), 5);
});

test('leaving before dispatch removes that ID and leaving during a read keeps other games alive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = new AbortController();
  const b = new AbortController();
  let resolve;
  const entered = new Promise(done => { resolve = done; });
  let finish;
  let stop;
  const post = t.mock.method(igdb, 'post', async () => {
    stop = signal();
    resolve();
    return new Promise(done => { finish = done; });
  });
  const first = open(720, { signal: a.signal });
  const second = open(721, { signal: b.signal });
  const third = open(722);
  await drain();
  a.abort();
  await drain();
  t.mock.timers.tick(20);
  await entered;
  assert.match(post.mock.calls[0].arguments[1], /where id = \(721,722\); limit 2;$/);
  b.abort();
  await drain();
  assert.ok(!stop.aborted);
  finish([row(721), row(722)]);
  assert.equal((await first).status, 404);
  assert.equal((await second).status, 404);
  assert.equal((await third).data.id, 722);
  assert.equal(cache.get('details:720'), null);
  assert.equal(cache.get('details:721'), null);
  assert.equal((await open(722)).data.id, 722);
  assert.equal(post.mock.callCount(), 1);
});

test('an explicit import never joins unrelated interactive detail work', async t => {
  const post = t.mock.method(igdb, 'post', async (_, body) => {
    const ids = /where id = \(?([\d,]+)/.exec(body)[1].split(',').map(Number);
    return ids.map(row);
  });
  const results = await Promise.all([
    open(730), open(731, { headers: { 'x-gamenote-work': 'import' } }), open(732),
  ]);
  assert.deepEqual(results.map(r => r.data.id), [730,731,732]);
  assert.equal(post.mock.callCount(), 2);
  assert.ok(post.mock.calls.some(c => c.arguments[1].endsWith('where id = 731; limit 1;')));
  assert.ok(post.mock.calls.some(c => c.arguments[1].endsWith('where id = (730,732); limit 2;')));
});

test('a malformed neighbor cannot confirm a missing ID or invalidate its last gallery', async t => {
  const post = t.mock.method(igdb, 'post', async () => [row(741), { id: 742 }]);
  const prior = { count: 1, results: [{ id: 743, image: 'https://example.org/743' }] };
  cache.set('shots:743', prior, 60000);
  const [good, damaged, missing, joined] = await Promise.all([
    open(741), open(742), open(743), open('743/overview'),
  ]);
  assert.equal(good.data.id, 741);
  assert.equal(damaged.headers['X-Gamenote-Fallback'], '1');
  assert.equal(missing.headers['X-Gamenote-Fallback'], '1');
  assert.equal(joined.status, 502);
  assert.equal(cache.get('details:743'), null);
  assert.deepEqual(cache.get('shots:743'), prior);
  assert.equal(post.mock.callCount(), 1);
  post.mock.mockImplementation(async () => [row(743)]);
  assert.equal((await open(743)).data.id, 743);
  assert.equal(post.mock.callCount(), 2);

  post.mock.mockImplementation(async () => [{ ...row(744), screenshots: [{ id: 5 }] }]);
  const [usable, uncertain] = await Promise.all([open(744), open(745)]);
  assert.equal(usable.data.id, 744);
  assert.equal(uncertain.headers['X-Gamenote-Fallback'], '1');
  assert.equal(cache.get('details:745'), null);
});
