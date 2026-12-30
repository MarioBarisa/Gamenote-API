const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const cache = require('../api/lib/cache');
const regional = require('../api/lib/catalogCache');
const igdb = require('../api/lib/igdb');
const request = require('./request');

test('LRU byte eviction, age and gallery write ordering', t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const local = cache.createCache(5, 250);
  local.set('a', 'a'.repeat(70), 10);
  local.set('b', 'b'.repeat(70), 10, 20);
  local.set('b', 1, 10, 20, 99);
  local.set('c', 'c'.repeat(251), 10);
  assert.equal(local.get('a'), null);
  assert.equal(local.get('b').length, 70);
  now += 10;
  assert.equal(local.get('b'), null);
  assert.equal(local.stale('b').length, 70);
  now += 10;
  assert.equal(local.stale('b'), null);
});

test('two processes use the real CommonJS SDK over a shared fixture without renewing age', async t => {
  process.env.CATALOG_L2 = '1';
  const context = Symbol.for('@vercel/request-context');
  const shared = new Map();
  global[context] = { get: () => ({ cache: shared }) };
  t.after(() => { delete global[context]; delete process.env.CATALOG_L2; });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const row = { id: 7, name: 'Test', screenshots: [] };
  const post = t.mock.method(igdb, 'post', async () => [row]);
  assert.equal((await request('games/7')).status, 200);
  assert.equal(shared.size, 1);
  const child = spawnSync(process.execPath, ['-e', `
    const shared = new Map(JSON.parse(process.env.DATA));
    global[Symbol.for('@vercel/request-context')] = { get: () => ({ cache: shared }) };
    global.fetch = () => { process.exit(2); };
    require('./test/request')('games/7/overview').then(r => {
      if (r.data.game.id !== 7) process.exit(3);
    });
  `], { env: { CATALOG_L2: '1', IGDB_COORDINATION: 'redis', CATALOG_METRICS: '1',
    NODE_PATH: process.env.NODE_PATH, DATA: JSON.stringify([...shared]) } });
  assert.equal(child.status, 0, String(child.stderr));
  assert.equal(JSON.parse(child.stdout).cache, 'l2');
  assert.equal(JSON.parse(child.stdout).redisCommands, 0);
  cache.remove('details:7');
  now += regional.freshMs - 1;
  await request('games/7');
  assert.equal(post.mock.callCount(), 1);
  post.mock.mockImplementation(async () => { throw { status: 503 }; });
  now++;
  assert.equal((await request('games/7/overview')).status, 200);
  assert.equal(post.mock.callCount(), 2);
  now += regional.hardMs - regional.freshMs;
  assert.equal((await request('games/7/overview')).status, 503);
  const [key, json] = [...shared][0];
  const entry = JSON.parse(json);
  now = entry.fetchedAt;
  shared.set(key, JSON.stringify({ ...entry, schema: 3 }));
  assert.equal(await regional.read(7, x => x), undefined);
  await regional.write(7, { ...row, summary: 'x'.repeat(2000000) }, now);
  assert.equal(JSON.parse(shared.get(key)).schema, 3);
  shared.set(key, '{');
  assert.equal(await regional.read(7, x => x), undefined);
  now += 31000;
  shared.get = () => { throw new Error('quota'); };
  post.mock.mockImplementation(async () => [row]);
  assert.equal((await request('games/7')).status, 200);
  assert.equal((await request('games/7')).status, 200);
  assert.equal(post.mock.callCount(), 4);
});
