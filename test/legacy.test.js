const test = require('node:test');
const assert = require('node:assert/strict');
const igdb = require('../api/lib/igdb');
const request = require('./request');

const game = {
  id: 23, name: 'Test', first_release_date: 86400, summary: '  Summary  ',
  cover: { image_id: 'cover' }, screenshots: [{ id: 7, image_id: 'shot' }],
  genres: [{ id: 3, name: 'RPG' }], platforms: [{ id: 6, name: 'PC (Microsoft Windows)' }],
  rating: 78.9, websites: [{ category: 1, url: 'https://example.com' }],
};
const cdn = 'https://images.igdb.com/igdb/image/upload/t_';
const shots = [{ id: 7, image: cdn + '1080p/shot.jpg' }];
const common = {
  id: 23, name: 'Test', released: '1970-01-02', metacritic: 79,
  background_image: cdn + 'cover_big/cover.jpg', genres: game.genres,
};

test('legacy web and mobile JSON contracts', async t => {
  const post = t.mock.method(igdb, 'post', async () => [game]);
  assert.deepEqual((await request('health')).data, { status: 'ok' });
  assert.equal((await request('bogus')).status, 404);
  assert.equal(post.mock.callCount(), 0);

  const search = await request('games', { search: 'Test', page: '1', page_size: '20' });
  assert.equal(search.status, 200);
  assert.deepEqual(search.data, {
    count: 1, next: null, previous: null, results: [{ ...common, short_screenshots: shots }],
  });
  assert.deepEqual((await request('games/23')).data, {
    ...common, background_image_additional: shots[0].image, description_raw: 'Summary',
    description: 'Summary', website: 'https://example.com', esrb_rating: null,
    publishers: [], developers: [], platforms: [{ platform: { id: 6, name: 'PC' } }],
    achievements_count: 0, parent_achievements: [],
  });
  assert.deepEqual((await request('games/23/screenshots')).data, { count: 1, results: shots });
  assert.deepEqual((await request('games/match', { title: 'Test', year: '1970' })).data,
    { id: 23, name: 'Test', released: '1970-01-02', score: 4.79 });
  post.mock.mockImplementation(async () => [{ franchises: [{ games: [game] }] }]);
  assert.deepEqual((await request('games/42/game-series')).data, { count: 1, results: [
    { id: 23, name: 'Test', released: '1970-01-02', background_image: common.background_image },
  ] });
});

test('legacy missing data, match validation and upstream failures retain their status codes', async t => {
  const post = t.mock.method(igdb, 'post', async () => []);
  assert.equal((await request('games/match')).status, 400);
  assert.equal((await request('games/53')).status, 404);
  assert.deepEqual((await request('games/54/screenshots')).data, { count: 0, results: [] });
  t.mock.method(console, 'error', () => {});
  post.mock.mockImplementation(async () => { throw new Error('test'); });
  const result = await request('games', { search: 'Unavailable' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { count: 0, next: null, previous: null, results: [] });
  assert.equal((await request('games/55')).status, 404);
  assert.deepEqual((await request('games/55/game-series')).data, { count: 0, results: [] });
  assert.deepEqual((await request('games/match', { title: 'Unavailable' })).data,
    { id: null, name: null, released: null, score: 0 });
});

test('existing list filters, page offset, ordering and results stay unchanged', async t => {
  const post = t.mock.method(igdb, 'post', async () => [game]);
  const query = { dates: '1970-01-01,1970-01-02', page_size: '10', page: '3', ordering: '-metacritic', metacritic: '75,100' };
  const page = await request('games', query);
  assert.match(post.mock.calls[0].arguments[1], /limit 10; offset 20; where first_release_date >= 0 & first_release_date <= 86400 & aggregated_rating >= 75 & aggregated_rating <= 100; sort aggregated_rating desc;/);
  assert.deepEqual((await request('games', query)).data, page.data);
  assert.equal(post.mock.callCount(), 1);
});

test('missing detail screenshots still allow a dedicated gallery lookup', async t => {
  const post = t.mock.method(igdb, 'post', async () => [{ id: 920, name: 'No gallery yet' }]);
  assert.equal((await request('games/920')).status, 200);
  // The provider must return the requested game, not the unrelated fixture ID.
  post.mock.mockImplementation(async () => [{ ...game, id: 920 }]);
  assert.deepEqual((await request('games/920/screenshots')).data, { count: 1, results: shots });
  assert.equal(post.mock.callCount(), 2);
});
