const DETAIL_FIELDS =
  'name, summary, cover.image_id, first_release_date, aggregated_rating, rating, ' +
  'genres.id, genres.name, involved_companies.publisher, ' +
  'involved_companies.company.id, involved_companies.company.name, ' +
  'platforms.id, platforms.name, websites.category, websites.url, ' +
  'age_ratings.organization, age_ratings.rating_category, ' +
  'involved_companies.developer, screenshots.id, screenshots.image_id, artworks.image_id';

const { parseIds } = require('./params');
const igdb = require('./igdb');
const cache = require('./cache');
const { job, mark, failure, signal } = require('./request');
const { sendJson, fallback, unavailable } = require('./cors');
const { screenshot } = require('./images');
const { toDetails } = require('./map');
const active = new Map();
const regional = require('./catalogCache');
const { freshMs, hardMs } = regional;

function validShots(shots) {
  return Array.isArray(shots) && shots.every(s => Number.isSafeInteger(s?.id) && s.id > 0 &&
    typeof s.image_id === 'string' && /^[\w-]+$/.test(s.image_id));
}

function gallery(shots) {
  if (!validShots(shots)) throw failure(502);
  return { count: shots.length, results: shots.map(s => ({ id: s.id, image: screenshot(s.image_id) })) };
}

// A shared read may have legacy and strict readers. Only the latter require
// a valid expansion. Never publish the internal null sentinel to clients.
function overview(row) {
  if (typeof row.name !== 'string' || !row.name.trim()) throw failure(502);
  const shots = row.screenshots === undefined ? [] : row.screenshots;
  return { game: toDetails(row), screenshots: validShots(shots) ? gallery(shots) : null };
}

function requireGallery(result) {
  if (!result.screenshots) throw failure(502);
  return result;
}

function publish(id, result, fetchedAt) {
  cache.remove('gameOnly:' + id);
  const current = cache.record('shots:' + id);
  // A fresh standalone gallery may be newer than a regional detail record.
  // Keep the older detail age so combining the two never extends either TTL.
  if (current && current.fetchedAt > fetchedAt) result = { ...result, screenshots: current.value };
  else cache.set('shots:' + id, result.screenshots, freshMs, hardMs, fetchedAt);
  cache.set('details:' + id, result, freshMs, hardMs, fetchedAt);
  return result;
}

function discardOlder(id, fetchedAt) {
  for (const prefix of ['details:', 'gameOnly:', 'shots:']) {
    const key = prefix + id;
    if (cache.record(key)?.fetchedAt <= fetchedAt) cache.remove(key);
  }
}

function rememberMissing(id, fetchedAt) {
  discardOlder(id, fetchedAt);
  cache.set('details:' + id, false, 120000, 120000, fetchedAt);
  return regional.invalidate(id, fetchedAt);
}

function storeResult(row, result, fetchedAt) {
  if (result.screenshots && Array.isArray(row.screenshots)) return publish(row.id, result, fetchedAt);
  // Missing expansions are common. Reuse just the legacy game, without making
  // an empty gallery authoritative for overview, imports or standalone reads.
  cache.set('gameOnly:' + row.id, result.game, freshMs, freshMs, fetchedAt);
  if (!result.screenshots) return result;
  const known = cache.get('shots:' + row.id);
  return known ? { ...result, screenshots: known } : result;
}

async function load(id) {
  const key = 'details:' + id;
  const entry = await regional.read(id, row => requireGallery(overview(row)), cache.record(key)?.fetchedAt);
  if (entry?.invalidatedAt) discardOlder(id, entry.invalidatedAt);
  signal().throwIfAborted();
  const localGame = cache.record('gameOnly:' + id);
  if (entry?.value && (!localGame || entry.fetchedAt > localGame.fetchedAt)) {
    publish(id, entry.value, entry.fetchedAt);
    const value = cache.get(key);
    if (value) {
      mark({ cache: 'l2' });
      return value;
    }
  }
  try {
    const fetchedAt = Date.now();
    const rows = await igdb.post('games', `fields ${DETAIL_FIELDS}; where id = ${id}; limit 1;`);
    signal().throwIfAborted();
    if (!rows.length) {
      await rememberMissing(id, fetchedAt);
      return null;
    }
    if (rows.length !== 1 || rows[0].id !== id) throw failure(502);
    const row = rows[0];
    const result = storeResult(row, overview(row), fetchedAt);
    if (result.screenshots && Array.isArray(row.screenshots)) await regional.write(id, row, fetchedAt);
    return result;
  } catch (error) {
    const stale = cache.stale(key);
    if (stale) return stale;
    throw error;
  }
}

// Imports skip regional reads and positive writes. Invalidate confirmed misses only.
// A 206, invalid JSON or a failed read is already rejected by the transport.
async function loadBatch(ids) {
  const fetchedAt = Date.now();
  const body = `fields ${DETAIL_FIELDS}; where id = (${ids.join(',')}); limit ${ids.length};`;
  let rows;
  try {
    rows = await igdb.post('games', body, 'background');
  } catch (error) {
    const stale = new Map();
    for (const id of ids) {
      const value = cache.stale('details:' + id);
      if (!value) throw error;
      stale.set(id, value);
    }
    return stale;
  }
  signal().throwIfAborted();
  const expected = new Set(ids);
  const found = new Map();
  for (const row of rows) {
    if (!expected.delete(row?.id)) throw failure(502);
    found.set(row.id, overview(row));
  }
  // Keep valid base data available to joined legacy readers, but reject
  // the whole corrupt batch before writing any positives or negatives.
  if ([...found.values()].some(item => !item.screenshots)) return found;
  for (const row of rows) {
    found.set(row.id, storeResult(row, found.get(row.id), fetchedAt));
  }
  // The request limit bounds the work to 25 IDs. Keep SDK concurrency low.
  const absent = [...expected];
  for (let i = 0; i < absent.length; i += 4) {
    signal().throwIfAborted();
    await Promise.all(absent.slice(i, i + 4).map(id => rememberMissing(id, fetchedAt)));
  }
  return found;
}

/** Each active ID points to a join function for its owning query.
 * Join each distinct query once, then project only the requested IDs. */
async function readMany(ids, batch, legacy = false) {
  const found = new Map();
  const joins = new Set();
  const missing = [];
  for (const id of ids) {
    const cached = cache.get('details:' + id);
    if (cached !== null) found.set(id, cached);
    else if (active.has(id)) joins.add(active.get(id));
    else missing.push(id);
  }
  if (joins.size) mark({ cache: 'shared' });
  if (missing.length) {
    if (found.size || joins.size) mark({ cache: 'partial' });
    // Keep room for interactive IDs even during a burst of 25-game imports.
    if (active.size + missing.length > (batch ? 75 : 100)) {
      mark({ rejected: true });
      throw failure(503, 1);
    }
    missing.sort((a, b) => a - b);
    const join = job(async () => {
      if (batch) return loadBatch(missing);
      const id = missing[0];
      return new Map([[id, await load(id)]]);
    }, () => {
      for (const id of missing) active.delete(id);
    });
    for (const id of missing) active.set(id, join);
    joins.add(join);
  }
  // At most 25 queries, all but one already running.
  const groups = await Promise.all([...joins].map(join => join()));
  for (const group of groups) {
    // A legacy reader can use its own valid base row from a broken batch.
    // A missing row in that same batch is unverified and needs a fallback.
    const hasLegacyRow = legacy && group.has(ids[0]);
    for (const [id, value] of group) {
      if (value && !hasLegacyRow) requireGallery(value);
      found.set(id, value);
    }
  }
  return found;
}

async function read(id, legacy) {
  return (await readMany([id], false, legacy)).get(id);
}

async function handleMetadata(req, res) {
  const ids = parseIds(req.query?.ids);
  if (!ids) return sendJson(res, { detail: 'Expected 1–25 positive game IDs' }, 400);
  try {
    const found = await readMany(ids, true);
    const results = [];
    const missing = [];
    for (const id of ids) {
      const item = found.get(id);
      if (item) results.push({ id, ...item });
      else missing.push(id);
    }
    return sendJson(res, { count: results.length, results, missing });
  } catch (error) {
    return unavailable(res, error);
  }
}

async function handleGame(res, id, combined) {
  if (!combined) {
    const game = cache.get('gameOnly:' + id);
    if (game) return sendJson(res, game);
  }
  try {
    const result = await read(id, !combined);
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
    if (active.has(id)) {
      const result = await read(id, true);
      if (!result) return sendJson(res, gallery([]));
    }
    const detail = cache.get('details:' + id);
    if (detail === false) return sendJson(res, gallery([]));
    const page = cache.get(key) || detail?.screenshots;
    if (page) return sendJson(res, page);
    const fetchedAt = Date.now();
    const body = `fields screenshots.id, screenshots.image_id; where id = ${id}; limit 1;`;
    const rows = await igdb.post('games', body, 'secondary', () => cache.get(key));
    if (rows === null) {
      const ready = cache.get(key);
      if (!ready) throw failure(503, 1);
      return sendJson(res, ready);
    }
    const row = rows[0];
    if (rows.length > 1 || (row && row.id !== id) || row?.screenshots === null) throw failure(502);
    const result = gallery(row?.screenshots ?? []);
    // A detail read that started later may already have confirmed absence.
    const detailRecord = cache.record('details:' + id);
    if (detailRecord?.value === false && detailRecord.fetchedAt >= fetchedAt) {
      return sendJson(res, gallery([]));
    }
    const newer = cache.record(key);
    if (newer && newer.fetchedAt > fetchedAt) return sendJson(res, newer.value);
    if (Array.isArray(row?.screenshots)) cache.set(key, result, freshMs, hardMs, fetchedAt);
    return sendJson(res, result);
  } catch (error) {
    const stale = cache.stale(key);
    if (stale) return sendJson(res, stale);
    fallback(res, error);
    return sendJson(res, gallery([]));
  }
}

module.exports = { handleGame, handleScreenshots, handleMetadata };
