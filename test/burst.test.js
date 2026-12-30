const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: drain } = require('node:timers/promises');
const request = require('./request');

test('20 cold searches and ten importers retain priority, limits and a usable hot path', async t => {
  process.env.IGDB_CLIENT_ID = 'fixture';
  process.env.IGDB_CLIENT_SECRET = 'fixture';
  const base = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: base });
  const starts = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
    const batch = init.body.match(/where id = \(([0-9,]+)\)/);
    const ids = batch ? batch[1].split(',').map(Number) : [1];
    starts.push([Date.now() - base, batch ? 'import' : 'search']);
    return Response.json(ids.map(id => ({ id, name: 'Test', screenshots: [] })));
  });

  const search = i => request('games', { search: 'Query ' + i });
  const batch = i => request('games/metadata', {
    ids: Array.from({ length: 25 }, (_, offset) => 10000 + 100*i + offset).join(','),
  });
  const searches = Array.from({ length: 20 }, (_, i) => search(i));
  const imports = Array.from({ length: 10 }, (_, i) => batch(i));
  await drain();
  assert.equal((await search(0)).data.count, 1);
  assert.deepEqual(starts, [[0, 'search']]);
  for (const ms of [310, 310, 310, 310, 310, 310, 140]) {
    t.mock.timers.tick(ms);
    await drain();
  }
  assert.deepEqual(starts, [
    [0, 'search'], [310, 'search'], [620, 'search'], [930, 'search'],
    [1240, 'search'], [1550, 'import'], [1860, 'search'],
  ]);
  // A legacy client cannot distinguish saturation from an empty catalog.
  // Keep the remaining searches queued instead of dropping them at 2 s.
  for (let ms = 2000; ms < 7500; ms += 10) {
    t.mock.timers.tick(10);
    await drain();
  }
  const results = await Promise.all(searches);
  assert.ok(results.every(r => r.status === 200 && r.data.count === 1 && !r.headers['X-Gamenote-Fallback']));
  assert.equal(starts.at(-1)[0], 6200);
  const replies = await Promise.all(imports);
  assert.equal(replies.filter(r => r.status === 200 && r.data.count === 25).length, 1);
  assert.equal(replies.filter(r => r.status === 503 && Number(r.headers['Retry-After']) > 0).length, 9);
  assert.equal((await batch(0)).data.count, 25);
  assert.equal((await request('games/10000/overview')).status, 200);
  assert.equal(starts.length, 21);
  t.mock.timers.tick(3000);
  await drain();
  assert.equal(starts.length, 21);
  assert.equal((await batch(9)).data.count, 25);
  assert.equal(starts.length, 22);
});
