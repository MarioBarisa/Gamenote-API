const test = require('node:test');
const assert = require('node:assert/strict');
const igdb = require('../api/lib/igdb');
const { failure, signal } = require('../api/lib/request');
const request = require('./request');

function game(id) {
  return {
    id, name: 'Example ' + id, summary: 'Story', screenshots: [{ id: 33, image_id: 'pic' }],
    game_engines: [{ id: 2, name: 'Example engine' }], rating: 78,
    similar_games: [{ id, name: 'Self' }, { id: 9, name: 'Another' }, { id: 9, name: 'Duplicate' }],
    videos: [{ name: 'Trailer', video_id: 'abcdefghijk' }],
    multiplayer_modes: [{ onlinecoop: true }],
  };
}

function fixture(endpoint, body) {
  const id = Number(/where (?:game_)?id = \(?(\d+)/.exec(body)[1]);
  if (endpoint === 'game_time_to_beats') return [{ game_id: id, normally: 7200, count: 8 }];
  return [game(id)];
}

test('one detail call combines the game fields and shares only clean base data with both save paths', async t => {
  const post = t.mock.method(igdb, 'post', fixture);
  const response = await request('games/31', { include: 'display' });
  assert.equal(response.status, 200);
  const { display, ...base } = response.data;
  assert.equal(base.name, 'Example 31');
  assert.equal(display.profile.engines[0].name, 'Example engine');
  assert.equal(display.time_to_beat.main_extra_seconds, 7200);
  assert.deepEqual(display.similar.results.map(item => item.id), [9]);
  assert.equal(display.similar.count, 1);
  assert.deepEqual(display.unavailable, []);
  assert.equal(post.mock.callCount(), 2);
  const [detail, duration] = post.mock.calls.map(call => call.arguments);
  assert.equal(detail[0], 'games');
  assert.match(detail[1], /summary/);
  assert.match(detail[1], /similar_games.name/);
  assert.match(detail[1], /game_engines.name/);
  assert.doesNotMatch(detail[1], /videos|multiplayer_modes|language_supports/);
  const fields = detail[1].split(';')[0].slice(7).split(/,\s*/);
  assert.equal(fields.length, new Set(fields).size);
  assert.equal(duration[0], 'game_time_to_beats');

  assert.deepEqual((await request('games/31')).data, base);
  const overview = (await request('games/31/overview')).data;
  assert.deepEqual(overview.game, base);
  assert.deepEqual(Object.keys(overview), ['game', 'screenshots']);
  assert.deepEqual((await request('games/31/screenshots')).data, overview.screenshots);
  assert.deepEqual((await request('games/metadata', { ids: '31' })).data.results, [{ id: 31, ...overview }]);
  assert.deepEqual((await request('games/31/overview', { include: 'time-to-beat,profile,similar' })).data,
    { ...overview, display });
  assert.deepEqual((await request('games/31/similar')).data, display.similar);
  assert.deepEqual((await request('games/31/time-to-beat')).data, display.time_to_beat);
  assert.deepEqual((await request('games/durations', { ids: '31' })).data.results, [display.time_to_beat]);
  assert.deepEqual((await request('games/31/insights')).data, { id: 31, profile: display.profile });
  assert.equal(post.mock.callCount(), 2);
});

test('an existing game read stays lean, only missing display sections are fetched later', async t => {
  const post = t.mock.method(igdb, 'post', fixture);
  const original = (await request('games/32')).data;
  assert.equal(post.mock.callCount(), 1);
  assert.doesNotMatch(post.mock.calls[0].arguments[1], /game_engines|similar_games/);
  await request('games/32/insights');
  await request('games/32/time-to-beat');
  const { display, ...base } = (await request('games/32', { include: 'display' })).data;
  assert.deepEqual(base, original);
  assert.equal(post.mock.callCount(), 4);
  assert.equal(display.profile.ratings.players, 78);
  assert.equal(display.time_to_beat.submissions, 8);
  assert.equal(display.similar.count, 1);
  assert.match(post.mock.calls[3].arguments[1], /similar_games/);
  assert.doesNotMatch(post.mock.calls[3].arguments[1], /summary|game_engines/);
});

test('custom sections use one games request, no time lookup unless explicitly selected', async t => {
  const post = t.mock.method(igdb, 'post', fixture);
  const { data, status } = await request('games/33/overview', { include: 'media,multiplayer,media' });
  assert.equal(status, 200);
  assert.equal(data.game.id, 33);
  assert.equal(data.screenshots.count, 1);
  assert.equal(data.display.media.videos[0].youtube_id, 'abcdefghijk');
  assert.equal(data.display.multiplayer[0].onlinecoop, true);
  assert.deepEqual(Object.keys(data.display).sort(), ['media', 'multiplayer', 'unavailable']);
  assert.equal(post.mock.callCount(), 1);
  assert.doesNotMatch(post.mock.calls[0].arguments[1], /similar_games|game_engines/);
  const onlyTime = (await request('games/33', { include: 'time-to-beat' })).data;
  assert.deepEqual(Object.keys(onlyTime.display).sort(), ['time_to_beat', 'unavailable']);
  assert.equal(post.mock.callCount(), 2);
  assert.equal(post.mock.calls[1].arguments[0], 'game_time_to_beats');
});

test('absent time is a cached null, absent game is a 404 with no supplemental work', async t => {
  const post = t.mock.method(igdb, 'post', async (endpoint, body) =>
    endpoint === 'games' && body.includes('34') ? [game(34)] : []);
  for (let i = 0; i < 2; i++) {
    const { data, status } = await request('games/34', { include: 'display' });
    assert.equal(status, 200);
    assert.equal(data.display.time_to_beat, null);
    assert.deepEqual(data.display.unavailable, []);
  }
  assert.equal(post.mock.callCount(), 2);
  assert.equal((await request('games/35', { include: 'display' })).status, 404);
  assert.equal(post.mock.callCount(), 3);
});

test('a display failure does not hide a valid game, leak errors, or cache a failed section', async t => {
  const post = t.mock.method(igdb, 'post', async endpoint => {
    if (endpoint === 'games') return [{ ...game(36), game_engines: [null] }];
    throw failure(429, 5);
  });
  const result = await request('games/36', { include: 'display' });
  assert.equal(result.status, 200);
  assert.equal(result.data.name, 'Example 36');
  assert.equal(result.data.display.similar.count, 1);
  assert.equal(result.data.display.profile, null);
  assert.equal(result.data.display.time_to_beat, null);
  assert.deepEqual(result.data.display.unavailable, ['profile', 'time-to-beat']);
  assert.equal(post.mock.callCount(), 2);
  post.mock.mockImplementation(fixture);
  const recovered = (await request('games/36', { include: 'display' })).data;
  assert.deepEqual(recovered.display.unavailable, []);
  assert.equal(recovered.display.time_to_beat.id, 36);
  assert.equal(recovered.display.profile.engines[0].id, 2);
  assert.equal(post.mock.callCount(), 4);
  assert.equal((await request('games/36')).data.display, undefined);
});

test('a wrong or duplicate expanded game cannot populate other routes or turn into a false absence', async t => {
  const post = t.mock.method(igdb, 'post', async () => [game(38)]);
  assert.equal((await request('games/37', { include: 'display' })).status, 502);
  post.mock.mockImplementation(async () => [game(37), game(37)]);
  assert.equal((await request('games/37/overview', { include: 'display' })).status, 502);
  post.mock.mockImplementation(fixture);
  const base = (await request('games/37')).data;
  assert.equal(base.id, 37);
  post.mock.mockImplementation(async () => { throw failure(503); });
  const { data, status } = await request('games/37', { include: 'display' });
  assert.equal(status, 200);
  const { display, ...rest } = data;
  assert.deepEqual(rest, base);
  assert.deepEqual(display, {
    profile: null, similar: null, time_to_beat: null, unavailable: ['profile', 'similar', 'time-to-beat'],
  });
  assert.equal(post.mock.callCount(), 5);
});

test('extras time out independently of a successful game read', async t => {
  let stopped = false;
  t.mock.method(igdb, 'post', async endpoint => {
    if (endpoint === 'games') return [game(39)];
    return new Promise((resolve, reject) => {
      signal().addEventListener('abort', () => { stopped = true; reject(failure(504)); }, { once: true });
    });
  });
  const result = await request('games/39', { include: 'display' });
  assert.equal(result.status, 200);
  assert.equal(stopped, true);
  assert.equal(result.data.id, 39);
  assert.equal(result.data.display.similar.count, 1);
  assert.deepEqual(result.data.display.unavailable, ['time-to-beat']);
});

test('include is a strict, opt-in allowlist only for game and overview', async t => {
  const post = t.mock.method(igdb, 'post', fixture);
  for (const route of ['games/40', 'games/40/overview']) {
    for (const include of ['', 'display,', 'time_to_beat', 'constructor', '__proto__', ['display'],
      'x'.repeat(101), 'display; fields *', 'display,what']) {
      assert.equal((await request(route, { include })).status, 400);
    }
    assert.equal((await request(route + '?include=profile&include=similar', { include: 'similar' })).status, 400);
  }
  for (const route of ['games', 'games/40/screenshots', 'games/40/game-series', 'games/40/insights',
    'games/40/similar', 'games/40/time-to-beat', 'games/durations', 'games/metadata', 'games/batch']) {
    assert.equal((await request(route, { include: 'display' })).status, 400);
  }
  assert.equal(post.mock.callCount(), 0);
});

test('a late display response never replaces a newer save or a newer standalone profile', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let release;
  const post = t.mock.method(igdb, 'post', async () => new Promise(resolve => { release = resolve; }));
  const pending = request('games/41', { include: 'profile' });
  now += 1000;
  post.mock.mockImplementation(async () => [
    { ...game(41), name: 'Updated', game_engines: [{ id: 8, name: 'Updated engine' }] },
  ]);
  assert.equal((await request('games/41')).data.name, 'Updated');
  assert.equal((await request('games/41/insights')).data.profile.engines[0].id, 8);
  release([game(41)]);
  assert.equal((await pending).status, 200);
  const latest = (await request('games/41', { include: 'profile' })).data;
  assert.equal(latest.name, 'Updated');
  assert.equal(latest.display.profile.engines[0].id, 8);
  assert.equal(post.mock.callCount(), 3);
});

test('supplemental data does not leak into regional writes or appear on a legacy read', async t => {
  const regional = require('../api/lib/catalogCache');
  process.env.CATALOG_L2 = '1';
  t.after(() => delete process.env.CATALOG_L2);
  t.mock.method(regional, 'read', async () => undefined);
  const write = t.mock.method(regional, 'write', async () => {});
  const post = t.mock.method(igdb, 'post', async (endpoint, body) => {
    if (body.includes('summary') && !body.includes('game_engines')) return [{ id: 42, name: 'Clean', screenshots: [] }];
    return fixture(endpoint, body);
  });
  const result = await request('games/42/overview', { include: 'display' });
  assert.equal(result.status, 200);
  assert.equal(result.data.game.name, 'Clean');
  assert.equal(result.data.display.profile.engines[0].name, 'Example engine');
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(write.mock.calls[0].arguments[1], { id: 42, name: 'Clean', screenshots: [] });
  assert.equal((await request('games/42')).data.display, undefined);
  assert.equal(post.mock.callCount(), 3);
});

test('concurrent displays coalesce both provider queries, one cancellation only detaches its reader', async t => {
  process.env.IGDB_CLIENT_ID = 'fixture';
  process.env.IGDB_CLIENT_SECRET = 'fixture';
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const urls = [];
  t.mock.method(global, 'fetch', async (url, { body, signal }) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
    const endpoint = url.split('/').pop();
    urls.push(endpoint);
    if (endpoint === 'game_time_to_beats') {
      entered();
      await new Promise(resolve => { release = resolve; });
      assert.equal(signal.aborted, false);
    }
    return Response.json(fixture(endpoint, body));
  });
  const stop = new AbortController();
  const first = request('games/43', { include: 'display' }, { signal: stop.signal });
  const second = request('games/43/overview', { include: 'similar,profile,time-to-beat' });
  await started;
  stop.abort();
  await first;
  release();
  const result = await second;
  assert.equal(result.data.game.id, 43);
  assert.equal(result.data.display.time_to_beat.id, 43);
  assert.deepEqual(urls, ['games', 'game_time_to_beats']);
});
