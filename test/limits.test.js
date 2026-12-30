const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('./request');
const { post } = require('../api/lib/igdb');
const { setTimeout: sleep } = require('node:timers/promises');

process.env.IGDB_CLIENT_ID = 'fixture';
process.env.IGDB_CLIENT_SECRET = 'fixture';

test('concurrent late 401 uses the renewed token once, repeated rejection stops', async t => {
  let tokens = 0;
  let attempts = 0;
  let unblock;
  const late = new Promise(resolve => { unblock = resolve; });
  t.mock.method(global, 'fetch', async (url, init) => {
    if (url.includes('oauth2')) {
      if (++tokens === 2) unblock();
      return Response.json({ access_token: String(tokens), expires_in: 3600 });
    }
    attempts++;
    if (init.body === 'late' && attempts === 1) await late;
    const reject = init.headers.Authorization === 'Bearer 1' || init.body === 'reject';
    return Response.json([], { status: reject ? 401 : 200 });
  });
  await Promise.all([post('games','late'), post('games','early')]);
  assert.equal(tokens, 2);
  assert.equal(attempts, 4);
  await assert.rejects(post('games','reject'), { status: 502 });
  assert.equal(tokens, 3);
  assert.equal(attempts, 6);
});

test('queue sheds requests, removes cancelled work and aborts a slow response body', async t => {
  let aborted = 0;
  let mode = 'slow';
  t.mock.method(global, 'fetch', async (url, init) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fresh', expires_in: 3600 });
    if (mode === 'ok') return Response.json([{ id: 700, name: 'OK' }]);
    return { status: 200, headers: new Headers(), json: () => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => { aborted++; reject(init.signal.reason); });
    }) };
  });
  const control = new AbortController();
  // Exceed the bounded detail queue even after allowing concurrent saves.
  const work = Array.from({ length: 20 }, (_, i) =>
    request('games/' + (700+i) + '/overview', {}, { signal: control.signal }));
  await sleep(420);
  control.abort();
  const results = await Promise.all(work);
  assert.ok(results.some(r => r.status === 503));
  assert.ok(results.some(r => r.status === 504));
  assert.ok(aborted > 0 && aborted <= 2);
  mode = 'ok';
  assert.equal((await request('games/700/overview')).status, 200);
});

test('provider retry-after pauses other keys without sending again', async t => {
  const mock = t.mock.method(global, 'fetch', async () =>
    Response.json([], { status: 429, headers: { 'Retry-After': '8' } }));
  for (const id of [800,801]) {
    const result = await request('games/' + id + '/overview');
    assert.equal(result.status, 429);
    assert.equal(result.headers['Retry-After'], '8');
  }
  assert.equal(mock.mock.callCount(), 1);
});

test('Redis mode fails closed on missing configuration, outage or ambiguous and late grants', async t => {
  process.env.IGDB_COORDINATION = 'redis';
  t.after(() => delete process.env.IGDB_COORDINATION);
  let now = Date.now() + 10000;
  t.mock.method(Date, 'now', () => now += 3000);
  let mode = 'down';
  let sends = 0;
  const actions = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fresh', expires_in: 3600 });
    if (url.includes('upstash')) {
      const [, , , , action, id] = JSON.parse(init.body);
      actions.push(action);
      if (mode === 'down') throw new Error();
      if (mode === 'invalid') return Response.json({ result: [200, 'wrong'] });
      if (mode === 'late' && action !== 'release') await sleep(110);
      return Response.json({ result: [200, id] });
    }
    sends++;
    return Response.json([{ id: 701, name: 'OK' }]);
  });
  const call = () => request('games/701/overview');
  assert.equal((await call()).status, 503);
  process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
  for (mode of ['down', 'invalid', 'late']) {
    const result = await call();
    assert.equal(result.status, 503);
    assert.ok(result.headers['Retry-After']);
  }
  assert.equal(sends, 0);
  assert.equal(actions.at(-1), 'release');
  mode = 'ok';
  assert.equal((await call()).status, 200);
  assert.equal(sends, 1);
  assert.equal(actions.at(-1), 'release');
});
