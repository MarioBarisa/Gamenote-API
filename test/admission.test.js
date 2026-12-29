const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('./request');
const { job } = require('../api/lib/request');
const permit = require('../api/lib/permit');

process.env.IGDB_CLIENT_ID = 'fixture';
process.env.IGDB_CLIENT_SECRET = 'fixture';

test('OAuth backoff also protects the token endpoint, then expires', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const network = t.mock.method(global, 'fetch', async () =>
    Response.json({}, { status: 429, headers: { 'Retry-After': '5' } }));
  for (const id of [1,2]) {
    const reply = await request('games/' + id + '/overview');
    assert.equal(reply.status, 429);
    assert.equal(reply.headers['Retry-After'], '5');
  }
  assert.equal(network.mock.callCount(), 1);
  now += 5001;
  network.mock.mockImplementation(async url => url.includes('oauth2')
    ? Response.json({ access_token: 'fixture', expires_in: 3600 })
    : Response.json([{ id: 1, name: 'OK' }]));
  assert.equal((await request('games/1/overview')).status, 200);
});

test('cancelled permit acquisition does not trip the process outage switch', async t => {
  process.env.IGDB_COORDINATION = 'redis';
  process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
  t.after(() => delete process.env.IGDB_COORDINATION);
  const controller = new AbortController();
  const network = t.mock.method(global, 'fetch', async (_, init) => {
    controller.abort();
    init.signal.throwIfAborted();
    const id = JSON.parse(init.body)[5];
    return Response.json({ result: [200, id] });
  });
  const { observe } = require('../api/lib/request');
  await observe({ signal: controller.signal }, {}, async () => {
    await assert.rejects(permit.acquire(false));
  });
  const id = await job(() => permit.acquire(false), () => {})();
  assert.ok(id);
  await permit.release(id, 0);
  assert.equal(network.mock.callCount(), 3);
});

test('a provider pause survives a failing body cancellation', async t => {
  let now = Date.now() + 20000;
  t.mock.method(Date, 'now', () => now);
  const network = t.mock.method(global, 'fetch', async url => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'token', expires_in: 3600 });
    return { status: 429, headers: new Headers({ 'Retry-After': '6' }),
      body: { cancel: async () => { throw new Error('Already closed'); } } };
  });
  const first = await request('games/39/overview');
  assert.equal(first.status, 429);
  const calls = network.mock.callCount();
  now += 1000;
  const second = await request('games/40/overview');
  assert.equal(second.headers['Retry-After'], '5');
  assert.equal(network.mock.callCount(), calls);
});

test('Retry-After as an HTTP date blocks new searches until expiry and then recovers', async t => {
  let now = Math.ceil(Date.now() / 1000) * 1000 + 40000;
  t.mock.method(Date, 'now', () => now);
  let sent = 0;
  t.mock.method(global, 'fetch', async url => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
    if (++sent === 1) return Response.json([], {
      status: 429, headers: { 'Retry-After': new Date(now + 4000).toUTCString() },
    });
    return Response.json([{ id: 8, name: 'Back' }]);
  });
  const search = () => request('games', { search: 'HTTP date' });
  const reply = await search();
  assert.equal(reply.headers['Retry-After'], '4');
  now += 3950;
  assert.equal((await search()).headers['X-Gamenote-Fallback'], '1');
  assert.equal(sent, 1);
  now += 51;
  assert.equal((await search()).data.count, 1);
  assert.equal(sent, 2);
});

test('queued Redis requests leave a full gap after a delayed permit arrives', async t => {
  const base = Date.now() + 60000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: base });
  process.env.IGDB_COORDINATION = 'redis';
  t.after(() => delete process.env.IGDB_COORDINATION);
  const grantTimes = [];
  const { setImmediate: drain } = require('node:timers/promises');
  t.mock.method(permit, 'acquire', async () => {
    if (!grantTimes.length) await new Promise(resolve => setTimeout(resolve, 60));
    grantTimes.push(Date.now() - base);
    return 'lease';
  });
  t.mock.method(permit, 'release', async () => {});
  t.mock.method(global, 'fetch', async url => url.includes('oauth2')
    ? Response.json({ access_token: 'fixture', expires_in: 3600 })
    : Response.json([]));
  const reads = [request('games/210/overview'), request('games/211/overview')];
  await drain();
  for (const ms of [60, 220, 60]) {
    t.mock.timers.tick(ms);
    await drain();
  }
  await Promise.all(reads);
  assert.deepEqual(grantTimes, [60, 340]);
});
