const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('./request');
const igdb = require('../api/lib/igdb');

test('strict paths, filters, duplicate parameters and no-store fallbacks', async t => {
  const post = t.mock.method(igdb, 'post', async () => { throw new Error('private'); });
  for (const query of [{ page: ['1','2'] }, { dates: '2021-02-31,2021-03-01' },
    { metacritic: '75,no' }, { ordering: '__proto__' }, { search: '\n' }]) {
    assert.equal((await request('games', query)).status, 400);
  }
  assert.equal((await request('games/2/extra')).status, 404);
  assert.equal((await request('games/1e2')).status, 400);
  assert.equal(post.mock.callCount(), 0);
  for (const path of ['games','games/2','games/2/screenshots','games/2/game-series','games/match']) {
    const r = await request(path, path.endsWith('match') ? { title: 'Test' } : {});
    assert.equal(r.headers['X-Gamenote-Fallback'], '1');
    assert.equal(r.headers['Cache-Control'], 'private, no-store');
  }
});

test('match keeps full Unicode title, edition and year in its private key', async t => {
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  process.env.CATALOG_METRICS = '1';
  t.after(() => delete process.env.CATALOG_METRICS);
  const names = ['東京','京都','Čudo','Cudo','Čudo DLC','Čudo Remaster','a\\"; \\ test'];
  const post = t.mock.method(igdb, 'post', async () => names.map((name, i) => ({ id: i+1, name })));
  for (const title of names) {
    for (let i = 0; i < 2; i++) assert.equal((await request('games/match',{ title })).data.name, title);
  }
  assert.equal(post.mock.callCount(), names.length);
  assert.ok(post.mock.calls.at(-1).arguments[1].startsWith('search ' + JSON.stringify(names.at(-1)) + ';'));
  await request('games/match', { title: names[0], year: '2010' });
  assert.equal(post.mock.callCount(), names.length + 1);
  assert.doesNotMatch(logs.join(''), /東京|京都|Čudo|Bearer|secret/);
  assert.equal(JSON.parse(logs[1]).cache, 'l1');
});
