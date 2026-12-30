// Optional check against trusted, unmodified client checkouts. No keys,
// database, client build or live transport. See OPERATIONS.md for prerequisites.
require('../test/offline');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const request = require('../test/request');

const [webRoot, mobileRoot] = process.argv.slice(2);
const secret = 'fixture +/?=%&';
const title = 'Čudo & "夜" + 100%';
const calls = [];
const blocked = [];
let timeCalls = 0;

function game(id) {
  return {
    id, name: id === 1 ? title : 'Poster ' + id, summary: '  Story  ', rating: 88.9,
    first_release_date: 1609459200, cover: { image_id: 'co' + id },
    screenshots: [{ id, image_id: 'shot' + id }],
    platforms: [{ id: 6, name: 'PC (Microsoft Windows)' }, { id: 7, name: 'Xbox Series X|S' }],
    genres: [{ id: 5, name: 'Adventure' }],
    involved_companies: [{ publisher: true, developer: true, company: { id: 6, name: 'Studio' } }],
    age_ratings: [{ id: 33, organization: 1, rating_category: id === 88 ? 7 : 5 }],
    websites: [{ category: 1, url: 'https://example.org/' }],
    game_engines: [{ id: 7, name: 'Engine' }], similar_games: [{ id: 101, name: 'Recommendation' }],
  };
}

function games(body) {
  calls.push(body);
  const ids = /where id = \(?([\d,]+)/.exec(body)?.[1].split(',').map(Number);
  const id = ids?.[0] || Number(/Poster (\d+)/.exec(body)?.[1]) || 1;
  if (id === 99 || body.startsWith('search "Nothing"')) return [];
  if (body.includes('franchises.games')) {
    return [{ id, franchises: [{ games: [game(id + 100)] }] }];
  }
  if (body.includes('offset 20;')) return [game(20)];
  return (ids || [id]).reverse().map(game);
}

function installTransport(proxy) {
  // Resolve only the destinations below, entirely in memory. A new
  // destination must fail the check even if a client catches the exception.
  global.fetch = async (input, init = {}) => {
    init.signal?.throwIfAborted();
    if (input === '/.netlify/functions/app-api') {
      const result = await proxy({ httpMethod: init.method, headers: init.headers, body: init.body });
      return new Response(result.body, { status: result.statusCode, headers: result.headers });
    }
    const url = new URL(input);
    if (url.origin === 'https://api.gamenote.eu' && url.pathname.startsWith('/api/')) {
      assert.equal(url.searchParams.get('key'), secret);
      const path = url.pathname.slice('/api/'.length) + url.search;
      const result = await request(path, Object.fromEntries(url.searchParams), { signal: init.signal });
      return Response.json(result.data, { status: result.status, headers: result.headers });
    }
    if (url.href === 'https://id.twitch.tv/oauth2/token') {
      return Response.json({ access_token: 'fixture', expires_in: 3600 });
    }
    if (url.href === 'https://api.igdb.com/v4/games') return Response.json(games(init.body));
    if (url.href === 'https://api.igdb.com/v4/game_time_to_beats') {
      timeCalls++;
      const id = Number(/where game_id = \((\d+)\)/.exec(init.body)[1]);
      return Response.json([{ game_id: id, normally: 7200, count: 8 }]);
    }
    blocked.push(url.hostname);
    throw new Error('Unexpected network request');
  };
}

async function main() {
  if (!webRoot || !mobileRoot) throw new Error('Expected the Web root and Mobile app directory');
  Object.assign(process.env, {
    API_SECRET: secret, GAMES_API_KEY: secret, IGDB_CLIENT_ID: 'fixture', IGDB_CLIENT_SECRET: 'fixture',
  });
  installTransport(require(resolve(webRoot, 'netlify/functions/app-api.js')).handler);
  const webModule = path => import(pathToFileURL(resolve(webRoot, path)).href);
  const web = (await webModule('src/services/gamesApi.js')).useGamesApi();
  const { loadImporterMetadata } = await webModule('src/services/importerMetadata.js');
  const { loadImporterPoster } = await webModule('src/services/importerPosters.js');
  const { default: shared } = await webModule('netlify/edge-functions/og-shared.js');

  // Use Mobile's own TypeScript test loader. Stub only native UI, local
  // mode and configuration. Feed the real save mapper a disposable row.
  const load = require(resolve(mobileRoot, 'tests/loadGameModule.cjs'));
  const mobile = load('services/gamesApi.ts', { '@/constants/env': { GAMENOTE_API_KEY: secret } });
  const { addGameParam, catalogItem, catalogGame } = load('utils/catalog.ts', {});
  const { gameToSupabaseRow } = load('services/userGameRows.ts', {});
  const { fetchCatalogGame } = load('components/CatalogAdd.tsx', {
    react: {}, 'react/jsx-runtime': {}, 'react-native': {}, 'react-i18next': {},
    '@/context/localMode': {}, '@/context/theme': {}, '@/services/igdbApi': {},
    '@/services/gamesApi': mobile,
  });

  for (const client of [web, mobile]) {
    const search = await client.searchGames('  ' + title + ' ');
    assert.equal(search.results[0].name, title);
    assert.equal((await client.searchGames(title, 2)).results[0].id, 20);
    assert.deepEqual((await client.searchGames('Nothing')).results, []);
    for (const list of [client.getPopularGames, client.getRecentGames, client.getThisYearGames]) {
      assert.equal((await list())[0].id, 1);
    }
  }
  assert.ok(calls.some(body => body.startsWith('search ' + JSON.stringify(title) + ';')));
  assert.ok(calls.some(body => body.includes('limit 20; offset 20;')));
  assert.equal((await web.matchGame(title, 'TBD')).id, 1);
  assert.equal((await web.matchGame(title, '2021')).score, 4.89);
  const metadata = await loadImporterMetadata(web, title);
  assert.equal(metadata.game_api_id, '1');
  assert.equal(metadata.description, 'Story');
  assert.deepEqual(JSON.parse(metadata.developers), ['Studio']);
  assert.deepEqual(JSON.parse(metadata.platforms_list), ['PC', 'Xbox Series X/S']);
  assert.equal(JSON.parse(metadata.series_games)[0].id, 101);
  assert.match(JSON.parse(metadata.screenshot_urls)[0], /\/shot1\.jpg$/);

  global.Deno = { env: { get: key => key === 'GAMES_API_KEY' ? secret : undefined } };
  const page = await shared(new Request('https://gamenote.eu/shared?id=3', {
    headers: { 'User-Agent': 'Discordbot' },
  }), { next: () => new Response('<html><head></head></html>', { headers: { 'Content-Type': 'text/html' } }) });
  assert.match(await page.text(), /<title>Poster 3<\/title>/);

  const item = await fetchCatalogGame('2', false, AbortSignal.timeout(15000));
  const parsed = addGameParam(JSON.stringify(item), false);
  assert.deepEqual(parsed.supported, ['PC', 'Xbox Series X/S']);
  const row = gameToSupabaseRow({ ...parsed, user_id: 'fixture', notes: 'Keep', rating: 8, play_time: 42 });
  assert.deepEqual([row.game_api_id, row.title, row.publisher, row.metacritic_score], ['2', 'Poster 2', 'Studio', 89]);
  assert.deepEqual([row.notes, row.rating, row.play_time], ['Keep', 8, 42]);
  assert.match(JSON.parse(row.screenshot_urls)[0], /\/shot2\.jpg$/);
  assert.equal(JSON.parse(row.series_games)[0].id, 102);
  assert.equal((await mobile.getGameAchievements('2')).count, 0);
  assert.equal(await mobile.getGameDetails('99'), null);
  await assert.rejects(mobile.getGameDetails('88', undefined, true), /catalogRestricted/);
  await assert.rejects(web.getGameDetails(99));

  const posters = Array.from({ length: 10 }, (_, i) => loadImporterPoster(web, 'Poster ' + (30+i)));
  const manual = mobile.searchGames('Poster 50');
  assert.equal((await manual).results[0].id, 50);
  (await Promise.all(posters)).forEach((url, i) => assert.ok(url?.endsWith('/co' + (30+i) + '.jpg')));
  assert.equal(web.isLoading.value, false);
  assert.equal(timeCalls, 0);
  assert.ok(calls.every(body => !/similar_games|game_engines/.test(body)));

  // Future display screens can pass a selected game to the existing save
  // mappers. Compare the rows even if the caller forgets to strip display.
  const expanded = (await request('games/2', { include: 'display' })).data;
  assert.equal(expanded.display.time_to_beat.main_extra_seconds, 7200);
  assert.equal(expanded.display.profile.engines[0].name, 'Engine');
  const selected = catalogItem(expanded);
  const fromScreen = catalogGame(selected, selected, parsed.screenshot_urls, parsed.series);
  const fromParam = addGameParam(JSON.stringify(fromScreen), false);
  assert.deepEqual(gameToSupabaseRow({ ...fromParam, user_id: 'fixture', notes: 'Keep', rating: 8, play_time: 42 }), row);
  const fromWeb = (await request('games/1', { include: 'display' })).data;
  assert.equal(fromWeb.display.similar.count, 1);
  const screenApi = { ...web, getGameDetails: async () => fromWeb };
  assert.deepEqual(await loadImporterMetadata(screenApi, title), metadata);
  assert.equal(timeCalls, 2);
  assert.deepEqual(blocked, []);
  console.log('Web proxy, shared page, imports and Mobile catalog/save contracts passed using fixtures.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
