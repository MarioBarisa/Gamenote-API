const test = require('node:test');
const assert = require('node:assert/strict');
const igdb = require('../api/lib/igdb');
const request = require('./request');

test('existing auth and CORS apply before all insight loaders', async t => {
  const prior = process.env.API_SECRET;
  process.env.API_SECRET = 'fixture';
  t.after(() => {
    if (prior === undefined) delete process.env.API_SECRET;
    else process.env.API_SECRET = prior;
  });
  const post = t.mock.method(igdb, 'post', async () => []);
  for (const route of ['games/88/similar', 'games/88/time-to-beat', 'games/durations', 'games/batch', 'games/88/insights']) {
    assert.equal((await request(route, { key: 'wrong' })).status, 401);
  }
  const preflight = await request('games/batch', {}, { method: 'OPTIONS', query: {} });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers['Access-Control-Allow-Headers'], /Authorization/);
  assert.equal(post.mock.callCount(), 0);
  assert.equal((await request('games/88/similar', {}, {
    headers: { authorization: 'Bearer fixture' }, query: {},
  })).status, 404);
});

test('reject invalid, repeated, oversize query parameters before calling IGDB', async t => {
  const post = t.mock.method(igdb, 'post', async () => []);
  for (const ids of [undefined, '0', '-1', '2.5', '7,', '1,,2', '1 2', ['1', '2'], '1,'.repeat(25) + '2']) {
    assert.equal((await request('games/durations', { ids })).status, 400);
  }
  for (const include of ['unknown', '__proto__', ['profile'], '', 'profile,', 'media']) {
    assert.equal((await request('games/batch', { ids: '2', include })).status, 400);
  }
  assert.equal((await request('games/1,2/time-to-beat')).status, 400);
  assert.equal((await request('games/abc/similar')).status, 400);
  assert.equal((await request('games/1/insights/more')).status, 404);
  assert.equal(post.mock.callCount(), 0);
});

test('time-to-beat preserves seconds, input order and missing IDs, sharing the detail cache', async t => {
  const post = t.mock.method(igdb, 'post', async () => [
    { game_id: 1, hastily: 1800, normally: 7200, completely: 10800, count: 15 },
    { game_id: 2, normally: 0 },
  ]);
  const response = await request('games/durations', { ids: '2,1,3,2' });
  assert.equal(response.status, 200);
  assert.deepEqual(post.mock.calls[0].arguments, ['game_time_to_beats',
    'fields game_id,hastily,normally,completely,count; where game_id = (1,2,3); limit 3;', 'background']);
  const expected = { id: 1, main_seconds: 1800, main_extra_seconds: 7200, completionist_seconds: 10800, submissions: 15 };
  assert.deepEqual(response.data, { count: 2, results: [
    { id: 2, main_seconds: null, main_extra_seconds: null, completionist_seconds: null, submissions: null },
    expected,
  ], missing: [3] });
  assert.deepEqual((await request('games/1/time-to-beat')).data, expected);
  assert.equal(post.mock.callCount(), 1);
  post.mock.mockImplementation(async () => []);
  assert.equal((await request('games/3/time-to-beat')).status, 404);
});

test('25 duration estimates use one IGDB read and only new IDs are fetched later', async t => {
  const ids = Array.from({ length: 25 }, (_, i) => 500 + i);
  const post = t.mock.method(igdb, 'post', async () => ids.map(game_id => ({ game_id, count: 2, hastily: 600 })));
  const response = await request('games/durations', { ids: ids.join(',') });
  assert.equal(response.data.count, 25);
  for (const id of ids) assert.equal((await request('games/' + id + '/time-to-beat')).status, 200);
  assert.equal(post.mock.callCount(), 1);
  await request('games/durations', { ids: '501,530' });
  assert.match(post.mock.calls[1].arguments[1], /where game_id = \(530\); limit 1;/);
});

test('similar games preserve IGDB order without self, duplicates, or restricted recommendations', async t => {
  const post = t.mock.method(igdb, 'post', async () => [{
    id: 30, similar_games: [
      { id: 30, name: 'Self' }, { id: 32, name: 'Two' }, { id: 32, name: 'Duplicate' },
      { id: 33, name: 'Hidden', themes: [{ name: 'Erotic' }] },
      { id: 34, name: 'Hidden', age_ratings: [{ rating_category: { rating: 'Adults Only' } }] },
      { id: 31, name: 'One', first_release_date: 86400, cover: { image_id: 'pic' } },
    ],
  }]);
  assert.deepEqual((await request('games/30/similar')).data, { count: 2, results: [
    { id: 32, name: 'Two', released: null, background_image: null },
    { id: 31, name: 'One', released: '1970-01-02', background_image: 'https://images.igdb.com/igdb/image/upload/t_cover_big/pic.jpg' },
  ] });
  assert.match(post.mock.calls[0].arguments[1], /similar_games.cover.image_id/);
  post.mock.mockImplementation(async () => [{ id: 31 }]);
  assert.deepEqual((await request('games/31/similar')).data, { count: 0, results: [] });
});

test('insights request only selected fields and share normalized group keys with batches', async t => {
  const post = t.mock.method(igdb, 'post', async () => [{
    id: 90, rating: 90, rating_count: 21, game_engines: [{ id: 1, name: 'Example' }],
    multiplayer_modes: [{ offlinecoop: false, onlinecoopmax: 4, platform: { id: 6, name: 'PC' } }],
    release_dates: [{ y: 2027, human: '2027', release_region: { region: 'Europe' } }],
  }]);
  const { data } = await request('games/90/insights');
  assert.deepEqual(data.profile.engines, [{ id: 1, name: 'Example' }]);
  assert.deepEqual(data.profile.ratings, { critics: null, critics_count: null, players: 90, players_count: 21 });
  assert.doesNotMatch(post.mock.calls[0].arguments[1], /multiplayer_modes|videos/);
  const result = await request('games/batch', { ids: '90', include: 'multiplayer,releases' });
  const [game] = result.data.results;
  assert.equal(game.releases[0].year, 2027);
  assert.equal(game.releases[0].day, null);
  assert.equal(game.multiplayer[0].offlinecoop, false);
  assert.equal(game.multiplayer[0].onlinecoop, null);
  assert.equal(game.multiplayer[0].onlinecoopmax, 4);
  assert.deepEqual((await request('games/90/insights', { include: 'releases,multiplayer' })).data, game);
  assert.equal(post.mock.callCount(), 2);
});

test('optional media, language support, editions and recognized store links', async t => {
  t.mock.method(igdb, 'post', async () => [{
    id: 67, cover: { image_id: 'art' }, screenshots: [{ image_id: 'shot' }],
    videos: [{ name: 'Trailer', video_id: 'abcdefghijk' }, { video_id: 'bad' }],
    language_supports: [{ language: { locale: 'hr-HR', name: 'Croatian' }, language_support_type: { name: 'Subtitles' } }],
    dlcs: [{ id: 68, name: 'Extra' }], remakes: [{ id: 69, name: 'Remake' }],
    websites: [{ type: { type: 'Steam' }, url: 'https://store.steampowered.com/app/123/' },
      { url: 'invalid' }, { url: 'https://gog.com.example.com' }, { url: 'http://www.gog.com' }],
  }]);
  const { data } = await request('games/67/insights', { include: 'languages,media,editions,stores' });
  assert.equal(data.editions.dlcs[0].id, 68);
  assert.equal(data.editions.remakes[0].name, 'Remake');
  assert.equal(data.languages[0].support, 'Subtitles');
  assert.deepEqual(data.media.videos, [{ name: 'Trailer', youtube_id: 'abcdefghijk' }]);
  assert.match(data.media.cover_hd, /cover_big_2x/);
  assert.match(data.media.screenshots[0], /1080p/);
  assert.deepEqual(data.stores, [{ store: 'Steam', url: 'https://store.steampowered.com/app/123/' }]);
});

test('new routes distinguish missing records, throttling, timeouts and transient failures', async t => {
  const post = t.mock.method(igdb, 'post', async () => []);
  for (const [error, status] of [[{ status: 429 }, 429], [{ name: 'TimeoutError' }, 504], [new Error('private'), 502]]) {
    post.mock.mockImplementation(async () => { throw error; });
    const result = await request('games/77/time-to-beat');
    assert.equal(result.status, status);
    assert.deepEqual(result.data, { detail: 'Catalog temporarily unavailable' });
  }
  post.mock.mockImplementation(async () => [{ game_id: 77, hastily: 1200 }]);
  assert.equal((await request('games/77/time-to-beat')).status, 200);
});
