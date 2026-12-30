// Field sets and cache shared by the standalone routes and opt-in game display.
const igdb = require('./igdb');
const { createCache } = require('./cache');
const { mark, signal } = require('./request');
const { parseIds } = require('./params');
const { sendJson, unavailable } = require('./cors');
const { cover, image, screenshot } = require('./images');
const { dateFromUnix } = require('./map');

const HOUR = 60 * 60 * 1000;

const cache = createCache(1024);
const cardFields = ['id', 'name', 'cover.image_id', 'first_release_date',
  'themes.name', 'age_ratings.rating_category.rating'];
const named = (items = []) => items.map(({ id, name }) => ({ id, name }));
const expand = (prefix, fields) => fields.map(field => prefix + '.' + field);

function cards(games = [], self) {
  const seen = new Set([self]);
  const result = [];
  for (const game of games) {
    if (!game?.id || !game.name || seen.has(game.id)) continue;
    if (game.themes?.some(t => t.name === 'Erotic') ||
        game.age_ratings?.some(a => /^(ao\b|adults?[-_ ]only\b)/i.test(a.rating_category?.rating))) continue;
    seen.add(game.id);
    result.push({
      id: game.id, name: game.name, released: dateFromUnix(game.first_release_date),
      background_image: cover(game.cover?.image_id),
    });
  }
  return result;
}

const modes = [
  'campaigncoop', 'offlinecoop', 'offlinecoopmax', 'onlinecoop', 'onlinecoopmax',
  'offlinemax', 'onlinemax', 'splitscreen', 'splitscreenonline', 'lancoop', 'dropin',
];
const editions = ['dlcs', 'expansions', 'standalone_expansions', 'remakes', 'remasters'];

function storeLink(site) {
  try {
    const url = new URL(site.url);
    if (url.protocol !== 'https:' || url.username || url.password) return [];
    const domains = ['store.steampowered.com', 'store.playstation.com', 'xbox.com',
      'nintendo.com', 'gog.com', 'store.epicgames.com'];
    if (!domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) return [];
    return [{ store: site.type?.type || url.hostname, url: url.href }];
  } catch {
    return [];
  }
}

// Fixed field sets only. Clients cannot supply IGDB expressions or arbitrary URLs.
const groups = {
  profile: {
    fields: [
      'game_engines.name', 'game_modes.name', 'player_perspectives.name', 'themes.name',
      'game_type.type', 'platforms.name', 'aggregated_rating', 'aggregated_rating_count',
      'rating', 'rating_count',
    ],
    map: g => ({
      engines: named(g.game_engines), modes: named(g.game_modes),
      perspectives: named(g.player_perspectives), themes: named(g.themes),
      type: g.game_type?.type ?? null, platforms: named(g.platforms),
      ratings: {
        critics: g.aggregated_rating ?? null, critics_count: g.aggregated_rating_count ?? null,
        players: g.rating ?? null, players_count: g.rating_count ?? null,
      },
    }),
  },
  multiplayer: {
    fields: expand('multiplayer_modes', ['platform.name', ...modes]),
    map: g => (g.multiplayer_modes || []).map(m => ({
      platform: m.platform ?? null,
      ...Object.fromEntries(modes.map(key => [key, m[key] ?? null])),
    })),
  },
  releases: {
    fields: expand('release_dates', [
      'platform.name', 'release_region.region', 'date_format.format', 'status.name', 'human', 'y', 'm', 'd',
    ]),
    map: g => (g.release_dates || []).map(r => ({
      platform: r.platform ?? null, region: r.release_region?.region ?? null,
      status: r.status?.name ?? null, format: r.date_format?.format ?? null, label: r.human ?? null,
      year: r.y ?? null, month: r.m ?? null, day: r.d ?? null,
    })),
  },
  languages: {
    fields: ['language_supports.language.name', 'language_supports.language.locale',
      'language_supports.language_support_type.name'],
    map: g => (g.language_supports || []).map(entry => ({
      name: entry.language?.name ?? null, locale: entry.language?.locale ?? null,
      support: entry.language_support_type?.name ?? null,
    })),
  },
  media: {
    fields: ['cover.image_id', 'artworks.image_id', 'screenshots.image_id', 'videos.name', 'videos.video_id'],
    map: g => ({
      cover_hd: image(g.cover?.image_id, 'cover_big_2x'),
      artworks: (g.artworks || []).map(a => screenshot(a.image_id)).filter(Boolean),
      screenshots: (g.screenshots || []).map(s => screenshot(s.image_id)).filter(Boolean),
      videos: (g.videos || []).filter(v => /^[\w-]{11}$/.test(v.video_id || ''))
        .map(v => ({ name: v.name ?? null, youtube_id: v.video_id })),
    }),
  },
  stores: {
    fields: ['websites.type.type', 'websites.url'],
    map: g => (g.websites || []).flatMap(storeLink),
  },
  editions: {
    fields: ['parent_game', 'version_parent', ...editions.flatMap(key => expand(key, cardFields))],
    map: g => ({
      parent_id: g.parent_game ?? null, version_parent_id: g.version_parent ?? null,
      ...Object.fromEntries(editions.map(key => [key, cards(g[key], g.id)])),
    }),
  },
};

function duration(row) {
  // IGDB reports averages in seconds. Zero/missing durations are not instant games.
  if (row.count != null && (!Number.isSafeInteger(row.count) || row.count < 0)) {
    throw new Error('Invalid submission count');
  }
  const seconds = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  return {
    id: row.game_id, main_seconds: seconds(row.hastily),
    main_extra_seconds: seconds(row.normally), completionist_seconds: seconds(row.completely),
    submissions: row.count ?? null,
  };
}

const times = {
  key: 'time', endpoint: 'game_time_to_beats', id: 'game_id',
  fields: ['game_id', 'hastily', 'normally', 'completely', 'count'], ttl: 24 * HOUR, map: duration,
};
const similar = {
  key: 'similar', endpoint: 'games', id: 'id', ttl: 24 * HOUR,
  fields: ['id', ...expand('similar_games', cardFields)],
  map: g => ({ id: g.id, results: cards(g.similar_games, g.id).slice(0, 12) }),
};

function insights(keys) {
  return {
    key: keys.join(','), endpoint: 'games', id: 'id', ttl: 6 * HOUR,
    fields: ['id', ...keys.flatMap(key => groups[key].fields)],
    map: g => ({ id: g.id, ...Object.fromEntries(keys.map(key => [key, groups[key].map(g)])) }),
  };
}

function cacheKey(spec, id) {
  return 'v2:' + spec.key + ':' + id;
}

function cached(spec, id, stale = false) {
  const key = cacheKey(spec, id);
  return stale ? cache.stale(key) : cache.get(key);
}

function remember(spec, item, fetchedAt) {
  const freshMs = spec.ttl === 6 * HOUR ? 2 * HOUR : 12 * HOUR;
  cache.set(cacheKey(spec, item.id), item, freshMs, spec.ttl, fetchedAt);
}

// A detail request and an overlapping batch can reuse individual cached rows.
// Canonicalize cold queries but always return rows in first-requested order.
async function read(spec, ids, batch) {
  const found = new Map(ids.map(id => [id, cached(spec, id)]));
  const missing = ids.filter(id => found.get(id) === null).sort((a, b) => a - b);
  if (missing.length) {
    const body = `fields ${spec.fields.join(',')}; where ${spec.id} = (${missing.join(',')}); limit ${missing.length};`;
    if (missing.length < ids.length) mark({ cache: 'partial' });
    // Timestamp before I/O. Overlapping batches can finish out of order.
    const fetchedAt = Date.now();
    let rows;
    try {
      rows = await igdb.post(spec.endpoint, body, batch ? 'background' : 'optional');
    } catch (error) {
      for (const id of missing) {
        const stale = cached(spec, id, true);
        if (!stale) throw error;
        found.set(id, stale);
      }
      return ids.map(id => found.get(id)).filter(Boolean);
    }
    const expected = new Set(missing);
    const items = rows.map(row => {
      const id = row[spec.id];
      if (!expected.delete(id)) throw new Error('Invalid catalog row');
      return spec.map(row);
    });
    // Validate the entire response before publishing even one row.
    signal().throwIfAborted();
    for (const item of items) {
      remember(spec, item, fetchedAt);
      found.set(item.id, item);
    }
    for (const id of expected) {
      // A newer detail may have filled the same ID while this batch waited.
      const key = cacheKey(spec, id);
      const current = cache.record(key);
      if (current && current.fetchedAt >= fetchedAt) found.set(id, current.value);
      else cache.set(key, false, 120000, 120000, fetchedAt);
    }
  }
  return ids.map(id => found.get(id)).filter(Boolean);
}

async function handleInsights(req, res, segments) {
  const [, id, route] = segments;
  const batch = id === 'durations' || id === 'batch';
  if (segments.length !== (batch ? 2 : 3)) return sendJson(res, { detail: 'Not found' }, 404);
  const ids = parseIds(batch ? req.query?.ids : id);
  if (!ids || (!batch && id.includes(','))) {
    return sendJson(res, { detail: 'Expected 1–25 positive game IDs for a batch or one ID for a detail.' }, 400);
  }

  let spec;
  if (id === 'durations' || route === 'time-to-beat') spec = times;
  else if (route === 'similar') spec = similar;
  else {
    const include = req.query?.include ?? 'profile';
    const keys = typeof include === 'string' && include.length <= 100 ? [...new Set(include.split(','))] : [];
    const allowed = batch ? ['profile', 'multiplayer', 'releases'] : Object.keys(groups);
    if (!keys.length || keys.some(k => !allowed.includes(k))) {
      return sendJson(res, { detail: 'Allowed include groups: ' + allowed.join(', ') }, 400);
    }
    spec = insights(keys.sort());
  }

  try {
    const results = await read(spec, ids, batch);
    if (batch) {
      const present = new Set(results.map(row => row.id));
      const missing = ids.filter(id => !present.has(id));
      return sendJson(res, { count: results.length, results, missing });
    }
    if (!results.length) return sendJson(res, { detail: 'No data available' }, 404);
    if (spec === similar) {
      const games = results[0].results;
      return sendJson(res, { count: games.length, results: games });
    }
    return sendJson(res, results[0]);
  } catch (error) {
    return unavailable(res, error);
  }
}

module.exports = { handleInsights, groups, insights, similar, times, read, cached, remember };
