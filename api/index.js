// Single catch-all Vercel function: routes /api/* internally.
// Only the URL path selects a route. Query parameters cannot override it.
//
// Routed paths:
//   /api/health
//   /api/games                           list + search + filter
//   /api/games/:id                       details
//   /api/games/:id/overview and /api/games/metadata
//   /api/games/:id/screenshots
//   /api/games/:id/game-series
//   /api/games/{durations,batch} and /api/games/:id/{time-to-beat,similar,insights}
//   /api/games/match                     migration helper

const { observe, mark, key } = require('./lib/request');
const { validParams, idPattern, validLegacyId, queryText } = require('./lib/params');
const { handlePreflight, sendJson, fallback } = require('./lib/cors');
const { authenticate } = require('./lib/auth');
const igdb = require('./lib/igdb');
const cache = require('./lib/cache');
const { handleGame, handleScreenshots, handleMetadata } = require('./lib/details');
const { createGameRead } = require('./lib/gameRead');
const { handleInsights } = require('./lib/insights');
const { cover } = require('./lib/images');
const { toListItem, dateFromUnix } = require('./lib/map');

function one(v) {
  return Array.isArray(v) ? v[0] : v;
}

// Resolve URL path segments after /api, e.g. /api/games/1942/screenshots
// -> ['games', '1942', 'screenshots'].
function pathSegments(req) {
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
const LIST_TTL = 10 * 60000;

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

function usableGame(row) {
  return Number.isSafeInteger(row?.id) && row.id > 0 && typeof row.name === 'string' && row.name.trim();
}

// A legacy page can still display valid games alongside a broken result.
// Never store a partial result as a complete page or a definitive match.
function usableGames(rows) {
  const games = rows.filter(usableGame);
  if (rows.length && !games.length) throw new Error('Invalid games');
  if (games.length !== rows.length) mark({ cache: 'partial' });
  return games;
}

async function handleGames(req, res) {
  const q = req.query || {};
  const search = queryText(q.search);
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

    const rows = await igdb.post('games', body, 'search');
    const games = usableGames(rows);
    // IGDB's /count endpoint is gone, so report the page size as count.
    const payload = {
      count: games.length,
      next: null,
      previous: null,
      results: games.map(toListItem),
    };
    if (games.length === rows.length) cache.set(cacheKey, payload, LIST_TTL, 3 * LIST_TTL);
    return sendJson(res, payload);
  } catch (err) {
    const stale = cache.stale(cacheKey);
    if (stale) return sendJson(res, stale);
    fallback(res, err);
    return sendJson(res, { count: 0, next: null, previous: null, results: [] });
  }
}

// ---------- series ----------

const SERIES_TTL = 12 * 60 * 60 * 1000;
const SERIES_FIELDS = 'id, name, cover.image_id, first_release_date';

// Keep nested expansions small. The final per-game filters below are never
// combined, since collections and franchises can share numeric IDs.
const expandSeries = prefix => SERIES_FIELDS.split(', ').map(field => prefix + '.' + field).join(', ');
const readSeries = createGameRead(
  expandSeries('franchises.games') + ', ' + expandSeries('collections.games'), 'secondary', 4);
const readRelations = createGameRead('franchises, collections', 'secondary', 10);

function seriesSource(rows, id) {
  const game = rows[0];
  if (rows.length > 1 || (game?.id != null && game.id !== id)) throw new Error('Unexpected game');
  return game;
}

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
    const rows = await readSeries(id);
    const game = seriesSource(rows, id);
    const seen = new Map();
    let partial = false;
    for (const group of [...(game?.franchises || []), ...(game?.collections || [])]) {
      if (!Array.isArray(group?.games)) {
        partial = true;
        continue;
      }
      for (const item of group.games) {
        // A later relation may contain the complete record for this ID.
        if (!usableGame(item)) partial = true;
        else if (!seen.has(item.id)) seen.set(item.id, item);
      }
    }
    let rels = Array.from(seen.values());

    // Fallback: resolve franchise/collection ids in two steps.
    if (rels.length === 0) {
      const source = await readRelations(id);
      const relations = seriesSource(source, id);
      // Collections and franchises have independent ID spaces.
      const filters = [];
      for (const relation of ['franchises', 'collections']) {
        const ids = relations?.[relation] || [];
        if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('Invalid relation');
        if (ids.length) filters.push(`${relation} = (${ids.join(',')})`);
      }
      if (filters.length) {
        rels = await igdb.post('games',
          `fields ${SERIES_FIELDS}; where (${filters.join(' | ')}) & id != ${id}; limit 50;`, 'secondary');
      }
    }

    const games = usableGames(rels);
    const payload = {
      count: games.length,
      results: games
        .map((g) => ({
          id: g.id,
          name: g.name,
          released: dateFromUnix(g.first_release_date),
          background_image: cover(g.cover && g.cover.image_id),
        }))
        .sort(byReleasedDesc),
    };
    if (partial) mark({ cache: 'partial' });
    else if (games.length === rels.length) cache.set(cacheKey, payload, SERIES_TTL, SERIES_TTL * 2);
    return sendJson(res, payload);
  } catch (err) {
    const stale = cache.stale(cacheKey);
    if (stale) return sendJson(res, stale);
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
  const title = queryText(q.title);
  const year = /^\d{4}$/.test(q.year) ? Number(q.year) : undefined;
  if (!title) return sendJson(res, { detail: 'title query param required' }, 400);

  const cacheKey = key('match-v2', title, year);
  const cached = cache.get(cacheKey);
  if (cached) {
    mark({ cache: 'l1' });
    return sendJson(res, cached);
  }
  try {
    // Visible Web posters use untagged match calls. Dropping one triggers
    // an immediate full search. Explicit imports are still downgraded.
    const rows = await igdb.post('games', `search ${JSON.stringify(title)}; fields ${MATCH_FIELDS}; limit 20;`, 'secondary');
    const games = usableGames(rows);
    const target = normalize(title);
    const scored = games.map((g) => {
      let score = 0;
      const name = normalize(g.name);
      if (name === target) score += 3;
      else if (name.includes(target) || target.includes(name)) score += 1;

      const released = g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null;
      if (year && released === year) score += 1;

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
      released: dateFromUnix(best.g.first_release_date),
      score: Number(best.score.toFixed(2)),
    };
    if (games.length === rows.length) cache.set(cacheKey, result, 3600000, 6 * 3600000);
    return sendJson(res, result);
  } catch (err) {
    const stale = cache.stale(cacheKey);
    if (stale) return sendJson(res, stale);
    fallback(res, err);
    return sendJson(res, { id: null, name: null, released: null, score: 0 });
  }
}

// ---------- router ----------

const listParams = ['search', 'page', 'page_size', 'ordering', 'dates', 'metacritic'];
const groups = {
  metadata: ['ids'], batch: ['ids', 'include'], durations: ['ids'], insights: ['include'], match: ['title', 'year'],
};
const sections = ['overview', 'similar', 'insights', 'time-to-beat', 'screenshots', 'game-series'];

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
    if (!validParams(req, [])) return invalid();
    return sendJson(res, { status: 'ok' });
  }
  if (a !== 'games') return missing();
  if (!b) {
    mark({ route: '/games' });
    return validParams(req, listParams) ? handleGames(req, res) : invalid();
  }
  if (['match', 'durations', 'batch', 'metadata'].includes(b)) {
    mark({ route: '/games/' + b });
    if (c) return missing();
    if (!validParams(req, groups[b])) return invalid();
    if (b === 'metadata') return handleMetadata(req, res);
    if (b === 'match') return handleMatch(req, res);
    return handleInsights(req, res, segments);
  }
  if (c && !sections.includes(c)) return missing();
  mark({ route: '/games/:id' + (c ? '/' + c : '') });
  const details = !c || c === 'overview';
  const legacy = (!c && req.query?.include === undefined) || c === 'screenshots' || c === 'game-series';
  const validId = legacy ? validLegacyId(b) : idPattern.test(b);
  if (!validId || !validParams(req, details ? ['include'] : groups[c] || [])) return invalid();
  if (details) return handleGame(res, Number(b), Boolean(c), req.query?.include);
  if (c === 'screenshots') return handleScreenshots(res, Number(b));
  if (c === 'game-series') return handleSeries(req, res, Number(b));
  return handleInsights(req, res, segments);
}

module.exports = (req, res) => observe(req, res, () => route(req, res));
