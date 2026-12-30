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
const { job, mark, failure, signal, backgroundRequest } = require('./request');
const { sendJson, fallback, unavailable } = require('./cors');
const { screenshot, validImageId } = require('./images');
const { toDetails } = require('./map');
const { createDisplay } = require('./display');
const active = new Map();
const regional = require('./catalogCache');
const { freshMs, hardMs } = regional;

const { createGameRead } = require('./gameRead');
const fetchDetails = createGameRead(DETAIL_FIELDS, 'interactive', 10, row =>
  hasName(row) && (row.screenshots === undefined || validShots(row.screenshots)));

function hasName(row) {
  return typeof row.name === 'string' && row.name.trim();
}

function validShots(shots) {
  return Array.isArray(shots) && shots.every(s => Number.isSafeInteger(s?.id) && s.id > 0 &&
    validImageId(s.image_id));
}

function gallery(shots) {
  if (!validShots(shots)) throw failure(502);
  return { count: shots.length, results: shots.map(s => ({ id: s.id, image: screenshot(s.image_id) })) };
}

// Both original clients save image URLs even when IGDB omits a screenshot
// ID. Only a separate legacy read may use these results. Never cache them.
function partialGallery(shots) {
  if (!Array.isArray(shots)) throw failure(502);
  const results = [];
  for (const shot of shots) {
    const image = screenshot(shot?.image_id);
    if (!image) continue;
    const id = Number.isSafeInteger(shot.id) && shot.id > 0 ? shot.id : undefined;
    results.push({ id, image });
  }
  if (!results.length) throw failure(502);
  mark({ cache: 'partial' });
  return { count: results.length, results };
}

// Keep malformed rows local until all readers of the query have chosen
// their records. Never publish a null game or gallery to clients.
function overview(row) {
  if (!hasName(row)) return { game: null, screenshots: null };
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

async function load(id, legacy) {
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
    const rows = await fetchDetails(id, legacy ? 'interactive' : 'overview');
    signal().throwIfAborted();
    if (!rows.length) {
      await rememberMissing(id, fetchedAt);
      return null;
    }
    if (rows.length !== 1 || rows[0].id !== id) throw failure(502);
    const row = rows[0];
    const mapped = overview(row);
    if (!mapped.game) throw Object.assign(failure(502), { invalidGame: true });
    const result = storeResult(row, mapped, fetchedAt);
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
      return new Map([[id, await load(id, legacy)]]);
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
    const hasLegacyRow = legacy && group.get(ids[0])?.game;
    for (const [id, value] of group) {
      if (value && !hasLegacyRow) requireGallery(value);
      found.set(id, value);
    }
  }
  return found;
}

async function read(id, legacy) {
  try {
    return (await readMany([id], false, legacy)).get(id);
  } catch (error) {
    if (!legacy || signal().aborted) throw error;
    // A batch may have lacked stale data for a different ID.
    const stale = cache.stale('details:' + id);
    if (stale) return stale;
    // A saturated metadata/overview pool must not turn a legacy open
    // into a 404. One independent read only, never after a provider failure.
    if (!error.deferredBeforeSend || backgroundRequest()) throw error;
    return (await readMany([id], false, true)).get(id);
  }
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

async function displayBase(id, combined, view) {
  const game = !combined && cache.get('gameOnly:' + id);
  if (game) return { game };
  // A concurrent save must never depend on an optional expansion. Reuse an
  // existing read (including stale fallback and regional cache) when possible.
  if (!view.needsGames || active.has(id) || cache.record('details:' + id) || process.env.CATALOG_L2 === '1') {
    return read(id, !combined);
  }
  const fetchedAt = Date.now();
  const row = await view.fetchGame(DETAIL_FIELDS);
  if (!row) return null;
  const result = overview(row);
  if (combined) requireGallery(result);
  // Only a clean base projection can warm a future save. Don't replace a
  // normal read that started while the optional request was in flight.
  if (active.has(id) || cache.record('details:' + id) || cache.record('gameOnly:' + id)) return result;
  return storeResult(row, result, fetchedAt);
}

async function handleGame(res, id, combined, include) {
  if (include !== undefined) {
    const view = createDisplay(id, include);
    if (!view) return sendJson(res, { detail: 'Invalid parameters' }, 400);
    try {
      const result = await displayBase(id, combined, view);
      if (!result) return sendJson(res, { detail: 'Not found' }, 404);
      return sendJson(res, { ...(combined ? result : result.game), display: await view.finish() });
    } catch (error) {
      return unavailable(res, error);
    }
  }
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
      try {
        const result = await read(id, true);
        if (!result) return sendJson(res, gallery([]));
        // A valid row from a rejected batch can be used without caching it.
        if (result.screenshots?.count) return sendJson(res, cache.get(key) || result.screenshots);
      } catch (error) {
        // The narrow gallery query doesn't need a game name. A transport
        // failure or a throttle still stops both readers immediately.
        if (!error.invalidGame) throw error;
      }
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
    // A detail read that started later may already have confirmed absence.
    const detailRecord = cache.record('details:' + id);
    if (detailRecord?.value === false && detailRecord.fetchedAt >= fetchedAt) {
      return sendJson(res, gallery([]));
    }
    const newer = cache.record(key);
    if (newer && newer.fetchedAt > fetchedAt) return sendJson(res, newer.value);
    const shots = row?.screenshots ?? [];
    if (!validShots(shots)) return sendJson(res, cache.stale(key) || partialGallery(shots));
    const result = gallery(shots);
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
