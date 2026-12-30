const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('./request');
const { key } = require('../api/lib/request');

process.env.IGDB_CLIENT_ID = 'fixture';
process.env.IGDB_CLIENT_SECRET = 'fixture';

test('a single deadline includes OAuth and removes all readers after timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = 0;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const network = t.mock.method(global, 'fetch', async (_, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { aborted++; reject(init.signal.reason); });
    entered();
  }));
  const readers = Array.from({ length: 50 }, () => request('games/11/overview'));
  await started;
  t.mock.timers.tick(9000);
  assert.ok((await Promise.all(readers)).every(result => result.status === 504));
  assert.equal(network.mock.callCount(), 1);
  assert.equal(aborted, 1);
  t.mock.timers.reset();
});

test('bad status, partial body and invalid JSON do not prove absence, recovery shares one POST', async t => {
  let reply;
  let tokens = 0;
  const network = t.mock.method(global, 'fetch', async url => {
    if (url.includes('oauth2')) {
      tokens++;
      return Response.json({ access_token: 'fixture', expires_in: 3600 });
    }
    return reply;
  });
  for (reply of [new Response('[]',{ status: 500 }),new Response('[]',{ status: 206 }),
    new Response('[]',{ headers: { 'Content-Range': 'items 1-2/3' } }),
    new Response('[{'), Response.json({}), Response.json([null])]) {
    const result = await request('games/metadata', { ids: '11,12' });
    assert.equal(result.status,502);
    assert.equal(result.data.missing,undefined);
  }
  reply = Response.json([{ id: 11, name: 'Test', screenshots: [] }]);
  const readers = Array.from({ length: 50 }, () => request('games/11/overview'));
  assert.ok((await Promise.all(readers)).every(result => result.status === 200));
  assert.equal(tokens,1);
  assert.equal(network.mock.callCount(),8);
});

test('preview never spends quota and CI cannot replace production data with fixtures', async t => {
  const { simulate } = require('../api/lib/fixture');
  process.env.CI = 'true';
  process.env.CATALOG_LIVE = '1';
  process.env.VERCEL_ENV = 'production';
  assert.equal(simulate(), false);
  t.after(() => {
    for (const key of ['CI','VERCEL_ENV','CATALOG_LIVE','IGDB_COORDINATION']) delete process.env[key];
  });
  process.env.VERCEL_ENV = 'preview';
  process.env.IGDB_COORDINATION = 'redis';
  const network = t.mock.method(global, 'fetch', async () => { throw new Error(); });
  const result = await request('games/metadata', { ids: '90,89' });
  assert.equal(result.data.results[0].game.name, 'Preview 90');
  assert.equal(network.mock.callCount(), 0);
});

test('auth runs before any cache access and telemetry excludes raw queries', async t => {
  const local = require('../api/lib/cache');
  const get = t.mock.method(local, 'get');
  const log = t.mock.method(console, 'log', () => {});
  process.env.API_SECRET = 'secret';
  process.env.CATALOG_METRICS = '1';
  const result = await request('games', { key: 'denied', search: 'personal' }, {
    headers: { 'x-gamenote-client': 'mobile/2.1', authorization: 'Bearer invalid' },
  });
  assert.equal(result.status, 401);
  assert.equal(get.mock.callCount(), 0);
  const line = log.mock.calls[0].arguments[0];
  assert.equal(JSON.parse(line).client, 'mobile/2.1');
  assert.doesNotMatch(line + key('list','personal'), /secret|personal|denied|invalid/);
});
