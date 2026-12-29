// Single catch-all Vercel function: routes /api/* internally.
// Parses the path segments from req.url (fallback to req.query.path), so it
// does not depend on Vercel's dynamic-route param injection.
//
// Routed paths:
//   /api/health
//   /api/games                           list + search + filter
//   /api/games/:id                       details
//   /api/games/:id/screenshots
//   /api/games/:id/game-series
//   /api/games/{durations,batch} and /api/games/:id/{time-to-beat,similar,insights}
//   /api/games/match                     migration helper

const { observe, mark, key } = require('./lib/request');
const { validParams, idPattern } = require('./lib/params');
const { handlePreflight, sendJson, fallback } = require('./lib/cors');
const { authenticate } = require('./lib/auth');
const igdb = require('./lib/igdb');
const cache = require('./lib/cache');
const { handleInsights } = require('./lib/insights');
const { cover, screenshot } = require('./lib/images');
const { toListItem, toDetails, dateFromUnix } = require('./lib/map');

function one(v) {
  return Array.isArray(v) ? v[0] : v;
}

// Resolve URL path segments after /api, e.g. /api/games/1942/screenshots
// -> ['games', '1942', 'screenshots'].
function pathSegments(req) {
  if (req.query && req.query.path !== undefined) {
    const p = req.query.path;
    return (Array.isArray(p) ? p : [p]).filter(Boolean);
  }
  const u = (req.url || '').split('?')[0];
  const segs = u.split('/').filter(Boolean);
  if (segs[0] === 'api') segs.shift();
  return segs;
}

function toUnix(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : Math.floor(d.getTime() / 1000);
}

// ---------- list / search / filters ----------

const LIST_FIELDS =
  'name, cover.image_id, first_release_date, aggregated_rating, rating, ' +
  'genres.id, genres.name, screenshots.id, screenshots.image_id';
const LIST_TTL = 2 * 60 * 60 * 1000;

function orderingClause(raw) {
  const desc = raw.startsWith('-');
  const field = raw.replace(/^-/, '');
  const map = { metacritic: 'aggregated_rating', released: 'first_release_date', added: 'hypes' };
  return `${map[field] || 'hypes'} ${desc ? 'desc' : 'asc'}`;
}

function buildWhere(q) {
  const parts = [];
  if (q.dates) {
    const [start, end] = String(q.dates).split(',');
    const s = toUnix(start);
    const e = toUnix(end);
    if (s != null && e != null) {
      parts.push(`first_release_date >= ${Math.min(s, e)} & first_release_date <= ${Math.max(s, e)}`);
    }
  }
  if (q.metacritic) {
    const [min, max] = String(q.metacritic).split(',');
    if (min) parts.push(`aggregated_rating >= ${Number(min)}`);
    if (max) parts.push(`aggregated_rating <= ${Number(max)}`);
  }
  return parts.join(' & ');
}

async function handleGames(req, res) {
  const q = req.query || {};
  const search = one(q.search) || '';
  const page = Math.max(1, parseInt(one(q.page), 10) || 1);
  const pageSize = Math.min(40, Math.max(1, parseInt(one(q.page_size), 10) || 20));
  const ordering = one(q.ordering);
  const where = buildWhere(q);

  const cacheKey = key('list', search, page, pageSize, ordering, where);
  const cached = cache.get(cacheKey);
  if (cached) {
    mark({ cache: 'l1' });
    return sendJson(res, cached);
  }

  try {
    const head = search ? `search ${JSON.stringify(search)}; ` : '';
    let body = `${head}fields ${LIST_FIELDS}; limit ${pageSize}; offset ${(page - 1) * pageSize};`;
    if (where) body += ` where ${where};`;
    if (ordering) body += ` sort ${orderingClause(ordering)};`;

    const rows = await igdb.post('games', body);
    // IGDB's /count endpoint is gone, so report the page size as count.
    const payload = {
      count: (rows || []).length,
      next: null,
      previous: null,
      results: (rows || []).map(toListItem),
    };
    cache.set(cacheKey, payload, LIST_TTL);
    return sendJson(res, payload);
  } catch (err) {
    fallback(res, err);
    return sendJson(res, { count: 0, next: null, previous: null, results: [] });
  }
}

// ---------- details ----------

const DETAIL_FIELDS =
  'name, summary, cover.image_id, first_release_date, aggregated_rating, rating, ' +
  'genres.id, genres.name, involved_companies.publisher, ' +
  'involved_companies.company.id, involved_companies.company.name, ' +
  'platforms.id, platforms.name, websites.category, websites.url, ' +
  'age_ratings.organization, age_ratings.rating_category, ' +
  'involved_companies.developer, screenshots.id, screenshots.image_id, artworks.image_id';
const DETAIL_TTL = 48 * 60 * 60 * 1000;

async function handleGame(req, res, id) {
  const cacheKey = `details:${id}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    mark({ cache: 'l1' });
    return sendJson(res, cached);
  }

  try {
    const rows = await igdb.post('games', `fields ${DETAIL_FIELDS}; where id = ${id}; limit 1;`);
    const game = rows && rows[0];
    if (!game) return sendJson(res, { detail: 'Not found' }, 404);
    const payload = toDetails(game);
    // The existing detail query already includes these fields. Preserve a
    // fresher dedicated result and leave the legacy response shape intact.
    if (Array.isArray(game.screenshots) && game.screenshots.length &&
        game.screenshots.every(s => Number.isSafeInteger(s?.id) && s.id > 0 && s.image_id) && !cache.get(`shots:${id}`)) {
      cache.set(`shots:${id}`, screenshotPage(game.screenshots), SHOT_TTL);
    }
    cache.set(cacheKey, payload, DETAIL_TTL);
    return sendJson(res, payload);
  } catch (err) {
    fallback(res, err);
    return sendJson(res, { detail: 'Not found' }, 404);
  }
}

// ---------- screenshots ----------

const SHOT_TTL = 7 * 24 * 60 * 60 * 1000;

function screenshotPage(shots) {
  return {
    count: shots.length,
    results: shots.map((s) => ({ id: s.id, image: screenshot(s.image_id) })),
  };
}

async function handleScreenshots(req, res, id) {
  const cacheKey = `shots:${id}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    mark({ cache: 'l1' });
    return sendJson(res, cached);
  }

  try {
    const rows = await igdb.post('games', `fields screenshots.id, screenshots.image_id; where id = ${id}; limit 1;`);
    const shots = (rows && rows[0] && rows[0].screenshots) || [];
    const payload = screenshotPage(shots);
    cache.set(cacheKey, payload, SHOT_TTL);
    return sendJson(res, payload);
  } catch (err) {
    fallback(res, err);
    return sendJson(res, { count: 0, results: [] });
  }
}

// ---------- series ----------

const SERIES_TTL = 7 * 24 * 60 * 60 * 1000;
const SERIES_FIELDS = 'id, name, cover.image_id, first_release_date';

function byReleasedDesc(a, b) {
  if (!a.released && !b.released) return 0;
  if (!a.released) return 1;
  if (!b.released) return -1;
  return b.released.localeCompare(a.released);
}

async function handleSeries(req, res, id) {
  const cacheKey = `series:${id}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    mark({ cache: 'l1' });
    return sendJson(res, cached);
  }

  try {
    // Flat multi-level expansion (NO `(...)`) - parenthesized nested field lists
    // are rejected by IGDB with a 400.
    const flat = (prefix) => SERIES_FIELDS.split(', ').map((s) => `${prefix}.${s}`).join(', ');
    const body = `fields ${flat('franchises.games')}, ${flat('collections.games')}; where id = ${id}; limit 1;`;
    const rows = await igdb.post('games', body);
    const game = rows && rows[0];

    let rels = [];
    if (game) {
      const seen = new Map();
      for (const group of [...(game.franchises || []), ...(game.collections || [])]) {
        for (const g of group.games || []) {
          if (!seen.has(g.id)) seen.set(g.id, g);
        }
      }
      rels = Array.from(seen.values());
    }

    // Fallback: resolve franchise/collection ids in two steps.
    if (rels.length === 0) {
      const g = await igdb.post('games', `fields franchises, collections; where id = ${id}; limit 1;`);
      const ids = [...((g[0] || {}).franchises || []), ...((g[0] || {}).collections || [])];
      if (ids.length) {
        rels = await igdb.post(
          'games',
          `fields ${SERIES_FIELDS}; where (franchises = (${ids.join(',')}) | collections = (${ids.join(',')})) & id != ${id}; limit 50;`
        );
      }
    }

    const payload = {
      count: rels.length,
      results: rels
        .map((g) => ({
          id: g.id,
          name: g.name,
          released: dateFromUnix(g.first_release_date),
          background_image: cover(g.cover && g.cover.image_id),
        }))
        .sort(byReleasedDesc),
    };
    cache.set(cacheKey, payload, SERIES_TTL);
    return sendJson(res, payload);
  } catch (err) {
    fallback(res, err);
    return sendJson(res, { count: 0, results: [] });
  }
}

// ---------- match (migration helper) ----------

const MATCH_FIELDS = 'name, first_release_date, aggregated_rating, rating';

function normalize(s) {
  return String(s || '').toLowerCase().normalize('NFC').replace(/[^\p{L}\p{M}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
}

async function handleMatch(req, res) {
  const q = req.query || {};
  const title = one(q.title);
  const year = one(q.year);
  if (!title) return sendJson(res, { detail: 'title query param required' }, 400);

  const cacheKey = key('match-v2', title, year);
  const cached = cache.get(cacheKey);
  if (cached) {
    mark({ cache: 'l1' });
    return sendJson(res, cached);
  }
  try {
    const rows = await igdb.post('games', `search ${JSON.stringify(title)}; fields ${MATCH_FIELDS}; limit 20;`);
    const target = normalize(title);
    const scored = (rows || []).map((g) => {
      let score = 0;
      const name = normalize(g.name);
      if (name === target) score += 3;
      else if (name.includes(target) || target.includes(name)) score += 1;

      const released = g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null;
      if (year && released === Number(year)) score += 1;

      score -= Math.abs(name.length - target.length) * 0.05;
      if (/\b(dlc|expansion|edition|bundle|collection|remaster|game of the year|season pass)\b/i.test(name)) score -= 0.4;

      const rating = (g.aggregated_rating ?? g.rating) || 0;
      score += rating / 100;
      return { g, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    if (!best || best.score <= 0) {
      return sendJson(res, { id: null, name: null, released: null, score: 0 });
    }
    const result = {
      id: best.g.id,
      name: best.g.name,
      released: best.g.first_release_date ? new Date(best.g.first_release_date * 1000).toISOString().slice(0, 10) : null,
      score: Number(best.score.toFixed(2)),
    };
    cache.set(cacheKey, result, 3600000);
    return sendJson(res, result);
  } catch (err) {
    fallback(res, err);
    return sendJson(res, { id: null, name: null, released: null, score: 0 });
  }
}

// ---------- router ----------

const listParams = ['search', 'page', 'page_size', 'ordering', 'dates', 'metacritic'];
const groups = {
  batch: ['ids', 'include'], durations: ['ids'], insights: ['include'], match: ['title', 'year'],
};
const sections = ['similar', 'insights', 'time-to-beat', 'screenshots', 'game-series'];

async function route(req, res) {
  if (handlePreflight(req, res)) return;
  if (!authenticate(req)) return sendJson(res, { detail: 'Unauthorized' }, 401);
  const missing = () => sendJson(res, { detail: 'Not found' }, 404);
  const invalid = () => sendJson(res, { detail: 'Invalid parameters' }, 400);
  if (req.method !== 'GET') return sendJson(res, { detail: 'Expected GET' }, 405);
  const segments = pathSegments(req);
  const [a, b, c] = segments;
  if (segments.length > 3 || req.url?.split('?')[0].includes('//')) return missing();
  if (a === 'health' && !b) {
    mark({ route: '/health' });
    return sendJson(res, { status: 'ok' });
  }
  if (a !== 'games') return missing();
  if (!b) {
    mark({ route: '/games' });
    return validParams(req, listParams) ? handleGames(req, res) : invalid();
  }
  if (['match', 'durations', 'batch'].includes(b)) {
    mark({ route: '/games/' + b });
    if (c) return missing();
    if (!validParams(req, groups[b])) return invalid();
    if (b === 'match') return handleMatch(req, res);
    return handleInsights(req, res, segments);
  }
  if (c && !sections.includes(c)) return missing();
  mark({ route: '/games/:id' + (c ? '/' + c : '') });
  if (!idPattern.test(b) || !validParams(req, groups[c] || [])) return invalid();
  if (!c) return handleGame(req, res, Number(b));
  if (c === 'screenshots') return handleScreenshots(req, res, Number(b));
  if (c === 'game-series') return handleSeries(req, res, Number(b));
  return handleInsights(req, res, segments);
}

module.exports = (req, res) => observe(req, res, () => route(req, res));
