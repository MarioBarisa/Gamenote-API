const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: drain } = require('node:timers/promises');
const request = require('./request');
const { post } = require('../api/lib/igdb');

process.env.IGDB_CLIENT_ID = 'fixture';
process.env.IGDB_CLIENT_SECRET = 'fixture';

test('a search arriving 55 ms into an import gets the next slot for all bulk paths', async t => {
  const starts = [];
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: Date.now() });
  t.mock.method(global, 'fetch', async (url, { body }) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
    const id = Number(body.match(/where (?:id|game_id) = \((\d+)/)?.[1]) || 1;
    starts.push(body.startsWith('search "User') ? 'user' : 'bulk');
    await new Promise(resolve => setTimeout(resolve, 20));
    return Response.json([{ id, game_id: id, name: 'Test', screenshots: [] }]);
  });
  const fixtures = [
    i => request('games/match', { title: 'Title' + i }),
    i => request('games/batch', { ids: String(i) }),
    i => request('games/durations', { ids: String(i) }),
    i => request('games/metadata', { ids: String(i) }),
    i => request('games', { search: 'Import ' + i }, { headers: { 'x-gamenote-work': 'import' } }),
  ];
  for (const [index, background] of fixtures.entries()) {
    starts.length = 0;
    const pending = [1,2,3].map(n => background(100*index+n));
    await drain();
    t.mock.timers.tick(55);
    const search = request('games', { search: 'User ' + index });
    await drain();
    for (let n = 0; n < 25; n++) {
      t.mock.timers.tick(100);
      await drain();
    }
    await Promise.all(pending);
    assert.deepEqual(starts.slice(0,2), ['bulk','user'], 'scenario ' + index);
    assert.equal((await search).data.count, 1);
    assert.equal((await search).headers['X-Gamenote-Fallback'], undefined);
  }
});

test('one slot collision can recover, but a second denial, capacity or pause never loops', async t => {
  t.mock.method(Date, 'now', (() => { let now = Date.now() + 50000; return () => now += 1000; })());
  process.env.IGDB_COORDINATION = 'redis';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
  process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
  let denials = [];
  let sent = 0;
  let grants = 0;
  t.mock.method(global, 'fetch', async (url, { body }) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
    if (url.includes('upstash')) {
      const [, , , , action, id] = JSON.parse(body);
      if (action !== 'release') {
        grants++;
        if (denials.length) return Response.json({ result: denials.shift() });
      }
      return Response.json({ result: [200, id] });
    }
    sent++;
    return Response.json([]);
  });
  const slot = [503, 15, 'wait'];
  denials = [slot];
  await post('games','recover');
  assert.equal(grants, 2);
  assert.equal(sent, 1);
  denials = [slot, [503, 15, 'slot']];
  await assert.rejects(post('games','busy'), { status: 503 });
  assert.equal(grants, 4);
  denials = [[503, 500, 'full']];
  await assert.rejects(post('games','full'), { status: 503 });
  assert.equal(grants, 5);
  denials = [slot];
  await assert.rejects(post('games','import','background'), { status: 503 });
  assert.equal(grants, 6);
  denials = [[429, 3000]];
  await assert.rejects(post('games','paused'), { status: 429 });
  assert.equal(grants, 7);
  assert.equal(sent, 1);
});
