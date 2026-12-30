// Manual and local only. Read OPERATIONS.md before deciding whether the
// application has enough spare quota to run even this one-shot check.
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseEnv } = require('node:util');
const { allowLive, createGuard, claimOnce } = require('./smoke-guard');

function credentials() {
  const path = join(__dirname, '..', '.env');
  const file = existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
  for (const name of ['IGDB_CLIENT_ID', 'IGDB_CLIENT_SECRET', 'API_SECRET']) {
    if (!process.env[name] && file[name]) process.env[name] = file[name];
  }
  return Boolean(process.env.IGDB_CLIENT_ID && process.env.IGDB_CLIENT_SECRET);
}

function page(data) {
  assert.ok(Array.isArray(data.results));
  assert.equal(data.count, data.results.length);
  for (const row of data.results) assert.ok(Number.isSafeInteger(row.id) && row.id > 0);
}

function cards(data) {
  page(data);
  assert.ok(data.results.every(row => typeof row.name === 'string' && row.name.length > 0));
}

function gallery(data) {
  page(data);
  for (const row of data.results) {
    assert.match(row.image, /^https:\/\/images\.igdb\.com\/igdb\/image\/upload\/t_1080p\/[\w-]+\.jpg$/);
  }
}

function details(data, id) {
  assert.equal(data.id, id);
  assert.ok(typeof data.name === 'string' && Array.isArray(data.platforms));
  assert.ok(typeof data.description_raw === 'string');
  assert.equal(data.game, undefined);
}

async function checkRoutes(guard, invoke, log) {
  const title = 'The Witcher 3: Wild Hunt';
  let id;
  async function check(path, params, validate, expected = 200) {
    const before = { ...guard.counts };
    const route = '/api/' + path;
    let status;
    let valid = false;
    try {
      await guard.beginRoute();
      const reply = await invoke(path.replace(':id', String(id)), params);
      status = reply.status;
      if (guard.failure() || reply.headers['X-Gamenote-Fallback']) guard.stop('fallback');
      assert.equal(status, expected);
      if (path === 'health') assert.deepEqual(guard.counts, before);
      if (path === 'games') assert.ok(guard.counts.igdb > before.igdb);
      validate(reply.data);
      valid = true;
      return reply.data;
    } catch {
      guard.stop('unexpected route response');
    } finally {
      const igdb = guard.counts.igdb - before.igdb;
      const oauth = guard.counts.oauth - before.oauth;
      log({ route, status, valid, igdb, oauth, source: igdb || oauth ? 'transport' : 'local' });
    }
  }

  await check('health', {}, data => assert.equal(data.status, 'ok'));
  const list = await check('games', { search: title, page_size: 2 }, data => {
    cards(data);
    assert.ok(data.count > 0 && data.count <= 2 && data.results[0].name === title);
    assert.ok(data.next === null && data.previous === null);
  });
  id = list.results[0].id;
  const ids = String(id);
  await check('games/match', { title }, data => {
    assert.equal(data.id, id);
    assert.equal(data.name, title);
    assert.ok(Number.isFinite(data.score));
  });
  const overview = await check('games/:id/overview', {}, data => {
    details(data.game, id);
    gallery(data.screenshots);
  });
  await check('games/:id', {}, data => assert.deepEqual(data, overview.game));
  await check('games/:id/screenshots', {}, gallery);
  await check('games/metadata', { ids }, data => {
    page(data);
    assert.deepEqual(data.missing, []);
    assert.deepEqual(data.results.map(item => item.id), [id]);
    details(data.results[0].game, id);
    gallery(data.results[0].screenshots);
  });
  await check('games/:id/similar', {}, data => {
    cards(data);
    const unique = new Set(data.results.map(game => game.id));
    assert.ok(!unique.has(id) && unique.size === data.count && data.count <= 12);
  });
  const include = 'profile,languages,media,stores,editions';
  await check('games/:id/insights', { include }, data => {
    assert.equal(data.id, id);
    assert.ok(Array.isArray(data.profile.engines) && Array.isArray(data.languages));
    assert.ok(Array.isArray(data.media.videos) && Array.isArray(data.editions.dlcs));
    assert.ok(data.profile.type === null || typeof data.profile.type === 'string');
    for (const store of data.stores) assert.equal(new URL(store.url).protocol, 'https:');
  });
  await check('games/batch', { ids, include: 'multiplayer,releases' }, data => {
    page(data);
    assert.deepEqual(data.missing, []);
    assert.deepEqual(data.results.map(item => item.id), [id]);
    const row = data.results[0];
    assert.deepEqual(Object.keys(row).sort(), ['id','multiplayer','releases']);
    assert.ok(Array.isArray(row.multiplayer) && Array.isArray(row.releases));
  });
  const times = await check('games/durations', { ids }, data => {
    page(data);
    assert.deepEqual([...data.results.map(item => item.id), ...data.missing], [id]);
    for (const row of data.results) {
      for (const key of ['main_seconds','main_extra_seconds','completionist_seconds','submissions']) {
        assert.ok(row[key] === null || (Number.isSafeInteger(row[key]) && row[key] >= 0));
      }
    }
  });
  await check('games/:id/time-to-beat', {}, data => {
    if (times.count) assert.deepEqual(data, times.results[0]);
    else assert.equal(data.detail, 'No data available');
  }, times.count ? 200 : 404);
  // A second or third request for fallback relations may not fit the deadline.
  await check('games/:id/game-series', {}, cards);
}

async function main() {
  if (!allowLive(process.argv.slice(2), process.env)) {
    console.error('Live check disabled. See OPERATIONS.md for prerequisites.');
    process.exitCode = 1;
    return;
  }
  const guard = createGuard(global.fetch);
  global.fetch = guard.fetch;
  try {
    Object.assign(process.env, { CATALOG_METRICS: '0', CATALOG_L2: '0', IGDB_COORDINATION: 'local' });
    if (require('../api/lib/fixture').simulate() || !credentials()) guard.stop('local setup');
    claimOnce();
    await checkRoutes(guard, require('../test/request'), console.log);
  } catch {
    // Upstream errors and assertion messages can contain private payloads.
    console.error('Live check stopped. Do not retry.', guard.failure() || { reason: 'setup or prior run' });
    process.exitCode = 1;
  } finally {
    console.log(guard.counts);
  }
}

if (require.main === module) main();
module.exports = { checkRoutes };
