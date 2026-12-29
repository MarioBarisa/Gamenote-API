const DETAIL_FIELDS =
  'name, summary, cover.image_id, first_release_date, aggregated_rating, rating, ' +
  'genres.id, genres.name, involved_companies.publisher, ' +
  'involved_companies.company.id, involved_companies.company.name, ' +
  'platforms.id, platforms.name, websites.category, websites.url, ' +
  'age_ratings.organization, age_ratings.rating_category, ' +
  'involved_companies.developer, screenshots.id, screenshots.image_id, artworks.image_id';

const igdb = require('./igdb');
const cache = require('./cache');
const { job, mark, failure, signal } = require('./request');
const { sendJson, fallback, unavailable } = require('./cors');
const { screenshot } = require('./images');
const { toDetails } = require('./map');
const active = new Map();
const ttlMs = 6 * 3600000;

function gallery(shots) {
  if (!Array.isArray(shots) || shots.some(s => !Number.isSafeInteger(s?.id) || s.id <= 0 ||
    typeof s.image_id !== 'string' || !/^[\w-]+$/.test(s.image_id))) throw failure(502);
  return { count: shots.length, results: shots.map(s => ({ id: s.id, image: screenshot(s.image_id) })) };
}

function overview(row) {
  if (typeof row.name !== 'string' || !row.name.trim()) throw failure(502);
  return { game: toDetails(row), screenshots: gallery(row.screenshots ?? []) };
}

async function load(id) {
  const rows = await igdb.post('games', `fields ${DETAIL_FIELDS}; where id = ${id}; limit 1;`);
  signal().throwIfAborted();
  if (!rows.length) return null;
  if (rows.length !== 1 || rows[0].id !== id) throw failure(502);
  const row = rows[0];
  const result = overview(row);
  // An omitted expansion is usable for display but cannot prove absence.
  if (Array.isArray(row.screenshots)) {
    cache.set('details:' + id, result, ttlMs);
    if (!cache.get('shots:' + id)) cache.set('shots:' + id, result.screenshots, ttlMs);
  }
  return result;
}

function read(id) {
  const cached = cache.get('details:' + id);
  if (cached) {
    mark({ cache: 'l1' });
    return cached;
  }
  if (active.has(id)) mark({ cache: 'shared' });
  else {
    if (active.size >= 64) throw failure(503, 1);
    active.set(id, job(() => load(id), () => active.delete(id)));
  }
  return active.get(id)();
}

async function handleGame(res, id, combined) {
  try {
    const result = await read(id);
    if (!result) return sendJson(res, { detail: 'Not found' }, 404);
    return sendJson(res, combined ? result : result.game);
  } catch (error) {
    if (combined) return unavailable(res, error);
    fallback(res, error);
    return sendJson(res, { detail: 'Not found' }, 404);
  }
}

async function handleScreenshots(res, id) {
  const key = 'shots:' + id;
  try {
    const cached = cache.get(key);
    if (cached) {
      mark({ cache: 'l1' });
      return sendJson(res, cached);
    }
    if (active.has(id)) await read(id);
    const page = cache.get(key) || cache.get('details:' + id)?.screenshots;
    if (page) return sendJson(res, page);
    const rows = await igdb.post('games', `fields screenshots.id, screenshots.image_id; where id = ${id}; limit 1;`);
    const row = rows[0];
    const result = gallery(row?.screenshots ?? []);
    if (row?.id === id && Array.isArray(row.screenshots)) cache.set(key, result, ttlMs);
    return sendJson(res, result);
  } catch (error) {
    fallback(res, error);
    return sendJson(res, gallery([]));
  }
}

module.exports = { handleGame, handleScreenshots };
