const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('./request');
const igdb = require('../api/lib/igdb');
const cache = require('../api/lib/cache');

test('migration accepts Web date prefixes, while only a four-digit year affects ranking', async t => {
  const post = t.mock.method(igdb, 'post', async () => [
    { id: 1, name: 'Remake', first_release_date: 1577836800, rating: 90 },
    { id: 2, name: 'Remake', first_release_date: 1609459200, rating: 75 },
  ]);
  for (const year of ['TBD', 'Sep ', 'N/A', '????', '']) {
    const reply = await request('games/match', { title: 'Remake', year });
    assert.equal(reply.status, 200);
    assert.equal(reply.data.id, 1);
  }
  assert.equal(post.mock.callCount(), 1);
  assert.equal((await request('games/match', { title: 'Remake', year: '2021' })).data.id, 2);
  assert.equal((await request('games/match', { title: 'Remake', year: '20212' })).status, 400);
  assert.equal(post.mock.callCount(), 2);
});

test('pasted Mobile search, quoted text and Web title whitespace stay a single IGDB string', async t => {
  const post = t.mock.method(igdb, 'post', async () => [{ id: 5, name: 'Found' }]);
  const long = 'Long '.repeat(60) + 'Ω';
  for (const value of ['Portal\t2', 'Čudo\r\n+ 東京 & "part"; \\', long]) {
    const reply = await request('games', { search: value, page: '1', page_size: '20' });
    assert.equal(reply.data.count, 1);
    const quoted = JSON.stringify(value.replace(/[\t\r\n]+/g, ' '));
    assert.ok(post.mock.calls.at(-1).arguments[1].startsWith('search ' + quoted + '; fields '));
  }
  assert.equal((await request('games/match', { title: 'Web\tTitle' })).status, 200);
  assert.ok(post.mock.calls.at(-1).arguments[1].startsWith('search "Web Title";'));
  for (const search of [' ', 'x\0x', '\r\n\t', 'a'.repeat(2049), ['a','b']]) {
    assert.equal((await request('games', { search })).status, 400);
  }
  assert.equal(post.mock.callCount(), 4);
});

test('numeric legacy links normalize to the same cache entry without relaxing new routes', async t => {
  const game = { id: 501, name: 'Game', screenshots: [{ id: 5, image_id: 'pic' }] };
  const post = t.mock.method(igdb, 'post', async (_, body) => {
    assert.match(body, /where id = 501;/);
    if (body.includes('franchises.games')) return [{ id: 501, collections: [{ games: [game] }] }];
    return [game];
  });
  assert.equal((await request('games/000501')).data.id, 501);
  assert.equal((await request('games/501')).data.id, 501);
  for (const suffix of ['screenshots', 'game-series']) {
    assert.equal((await request('games/000501/' + suffix)).data.count, 1);
    assert.equal((await request('games/501/' + suffix)).data.count, 1);
  }
  for (const path of ['000501/overview', '000501/similar', '501.0', '00', '1e2', '9007199254740993']) {
    assert.equal((await request('games/' + path)).status, 400);
  }
  assert.equal(post.mock.callCount(), 2);
});

test('a malformed neighbor cannot erase a usable search, match or series or freeze a partial page', async t => {
  const good = { id: 502, name: 'Sunrise', rating: 85 };
  let candidates = [{ id: 503 }, good];
  const post = t.mock.method(igdb, 'post', async (_, body) => body.includes('franchises.games')
    ? [{ id: 500, collections: [{ games: candidates }] }] : candidates);
  const search = () => request('games', { search: good.name });
  const match = () => request('games/match', { title: good.name });
  const series = () => request('games/500/game-series');
  assert.equal((await search()).data.results[0]?.id, 502);
  assert.equal((await match()).data.id, 502);
  assert.equal((await series()).data.results[0]?.id, 502);
  candidates = [{ id: 503, name: 'Sunrise', rating: 95 }, good];
  assert.equal((await search()).data.count, 2);
  assert.equal((await match()).data.id, 503);
  assert.equal((await series()).data.count, 2);
  assert.equal(post.mock.callCount(), 6);
});

test('incomplete optional entries cannot erase valid Web and Mobile fields', async t => {
  const row = { id: 504, name: 'Good', summary: '  Story  ',
    genres: [null, { id: 5, name: 'RPG' }], screenshots: [null, { id: 5, image_id: 'safe' }],
    involved_companies: [null, { publisher: true }, { developer: true, company: null },
      { developer: true, publisher: true, company: { id: 6, name: 'Studio' } }],
    age_ratings: [null, { id: 33, organization: 1, rating_category: 7 }],
    platforms: [null, { id: 6, name: 'PC (Microsoft Windows)' }],
    websites: [null, { category: 1, url: 'https://example.org' }] };
  t.mock.method(igdb, 'post', async () => [row]);
  const list = await request('games', { search: 'Good' });
  assert.equal(list.data.results[0]?.short_screenshots[0]?.id, 5);
  const details = await request('games/504');
  assert.equal(details.status, 200);
  assert.equal(details.data.description_raw, 'Story');
  assert.equal(details.data.esrb_rating.slug, 'adults-only');
  assert.equal(details.data.website, 'https://example.org');
  assert.equal(details.data.platforms[0].platform.name, 'PC');
  assert.deepEqual(details.data.genres, [row.genres[1]]);
  assert.deepEqual(details.data.publishers, [row.involved_companies[3].company]);
  assert.deepEqual(details.data.developers, details.data.publishers);
  assert.equal((await request('games/504/overview')).status, 502);
});

test('legacy gallery preserves usable image URLs with missing IDs but never seeds a strict read', async t => {
  const row = { id: 505, name: 'Gallery', screenshots: [
    { id: 1, image_id: 'one' }, { image_id: 'two' }, { id: 3, image_id: 'invalid path' },
  ] };
  const post = t.mock.method(igdb, 'post', async () => [row]);
  const [detail, shots] = await Promise.all([request('games/505'), request('games/505/screenshots')]);
  const cdn = 'https://images.igdb.com/igdb/image/upload/t_1080p/';
  assert.equal(detail.status, 200);
  assert.deepEqual(shots.data, { count: 2, results: [{ id: 1, image: cdn+'one.jpg' }, { image: cdn+'two.jpg' }] });
  assert.equal(cache.get('shots:505'), null);
  assert.equal((await request('games/505/overview')).status, 502);
  assert.equal((await request('games/metadata', { ids: '505' })).status, 502);
  row.screenshots = [{ id: 4, image_id: 'complete' }];
  assert.equal((await request('games/505/screenshots')).data.results[0].id, 4);
  assert.equal(post.mock.callCount(), 5);
});

test('a joined gallery survives a malformed game, without retrying throttled or failed reads', async t => {
  const post = t.mock.method(igdb, 'post', async (_, body) => {
    const id = Number(/where id = (\d+)/.exec(body)[1]);
    if (id !== 506) throw { status: id - 1000 };
    return body.startsWith('fields screenshots.') ? [{ id, screenshots: [{ id: 1, image_id: 'photo' }] }] : [{ id }];
  });
  for (const id of [506, 1429, 1502, 1503, 1504]) {
    const [detail, gallery] = await Promise.all([request('games/'+id), request('games/'+id+'/screenshots')]);
    assert.equal(detail.status, 404);
    assert.equal(gallery.data.count, id === 506 ? 1 : 0);
  }
  assert.equal(post.mock.callCount(), 6);
});

test('a nameless batch neighbor cannot hide a valid joined game or gallery', async t => {
  const row = { id: 511, name: 'Good', screenshots: [{ id: 12, image_id: 'pic' }] };
  const post = t.mock.method(igdb, 'post', async () => [row, { id: 512 }]);
  const [whole, overview, game, shots, broken] = await Promise.all([
    request('games/metadata', { ids: '511,512' }), request('games/511/overview'),
    request('games/511'), request('games/511/screenshots'), request('games/512'),
  ]);
  assert.equal(whole.status, 502);
  assert.equal(whole.data.missing, undefined);
  assert.equal(overview.status, 502);
  assert.equal(game.data.name, 'Good');
  assert.equal(shots.data.results[0]?.id, 12);
  assert.equal(broken.headers['X-Gamenote-Fallback'], '1');
  assert.equal(cache.get('details:511'), null);
  assert.equal(cache.get('shots:511'), null);
  assert.equal(post.mock.callCount(), 1);
});

test('a batch outage checks each joined legacy game for a usable stale entry', async t => {
  const row = { id: 513, name: 'Saved', screenshots: [] };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const post = t.mock.method(igdb, 'post', async () => [row]);
  assert.equal((await request('games/513')).data.name, 'Saved');
  now += 7 * 3600000;
  post.mock.mockImplementation(async () => { throw { status: 503 }; });
  const [batch, single] = await Promise.all([
    request('games/metadata', { ids: '513,514' }), request('games/513'),
  ]);
  assert.equal(batch.status, 503);
  assert.equal(single.data.name, 'Saved');
  assert.equal(post.mock.callCount(), 2);
});

test('a series expansion keeps valid duplicates and never attaches relations from a different game', async t => {
  const valid = { id: 871, name: 'Good' };
  const post = t.mock.method(igdb, 'post', async () => [
    { id: 870, franchises: [{ games: [{ id: 871 }] }], collections: [null, { games: [valid] }] },
  ]);
  assert.equal((await request('games/870/game-series')).data.results[0]?.name, valid.name);
  assert.equal(cache.get('series:870'), null);
  post.mock.mockImplementation(async () => [{ id: 879, franchises: [{ games: [valid] }] }]);
  assert.equal((await request('games/870/game-series')).headers['X-Gamenote-Fallback'], '1');
  post.mock.mockImplementation(async (_, body) =>
    body.startsWith('fields franchises,') ? [{ id: 879, collections: [80] }] : [{ id: 870 }]);
  assert.equal((await request('games/870/game-series')).headers['X-Gamenote-Fallback'], '1');
  assert.equal(cache.get('series:870'), null);
  assert.equal(post.mock.callCount(), 4);
});
