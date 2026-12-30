// Enrich a game only on explicitly requested screens. Keep these fields out
// of the legacy game, metadata, screenshot and regional cache records.
const igdb = require('./igdb');
const { failure, mark, optionalRead, signal } = require('./request');
const { groups, insights, similar, times, read, cached, remember } = require('./insights');

const defaults = ['profile', 'similar', 'time-to-beat'];
const allowed = [...Object.keys(groups), 'similar', 'time-to-beat'];

function createDisplay(id, include) {
  if (typeof include !== 'string' || include.length > 100) return null;
  const keys = new Set(include.split(',').flatMap(key => key === 'display' ? defaults : [key]));
  if ([...keys].some(key => !allowed.includes(key))) return null;

  const display = { unavailable: [] };
  const missing = [];
  function set(spec, item) {
    if (spec === similar) {
      display.similar = item ? { count: item.results.length, results: item.results } : null;
    } else {
      display[spec.key] = item ? item[spec.key] : null;
    }
  }

  function failed(spec) {
    const stale = cached(spec, id, true);
    if (!stale) display.unavailable.push(spec.key);
    set(spec, stale);
  }

  // Read each group independently, but always query missing game fields together.
  for (const key of [...keys].sort()) {
    if (key === 'time-to-beat') continue;
    const spec = key === 'similar' ? similar : insights([key]);
    const item = cached(spec, id);
    if (item) set(spec, item);
    else missing.push(spec);
  }

  async function fetchGame(baseFields) {
    const fields = new Set(baseFields ? baseFields.split(', ') : []);
    for (const spec of missing) for (const field of spec.fields) fields.add(field);
    const body = 'fields ' + [...fields].join(',') + '; where id = (' + id + '); limit 1;';
    const fetchedAt = Date.now();
    const rows = await igdb.post('games', body, 'optional');
    signal().throwIfAborted();
    if (!rows.length) return null;
    const row = rows[0];
    if (rows.length !== 1 || row.id !== id) throw failure(502);
    if (baseFields && (typeof row.name !== 'string' || !row.name.trim())) throw failure(502);

    // One bad expansion must not discard the game or its other sections.
    for (const spec of missing) {
      try {
        const item = spec.map(row);
        remember(spec, item, fetchedAt);
        set(spec, item);
      } catch {
        failed(spec);
      }
    }
    missing.length = 0;
    return row;
  }

  async function finish() {
    const extras = [];
    if (missing.length) {
      extras.push(optionalRead(fetchGame).catch(() => null).then(row => {
        if (!row) missing.forEach(failed);
      }));
    }
    if (keys.has('time-to-beat')) {
      extras.push(optionalRead(() => read(times, [id], false)).then(rows => {
        display.time_to_beat = rows[0] ?? null;
      }).catch(() => {
        display.time_to_beat = null;
        display.unavailable.push('time-to-beat');
      }));
    }
    await Promise.all(extras);
    if (display.unavailable.length) {
      display.unavailable.sort();
      mark({ unavailable: display.unavailable });
    }
    return display;
  }

  return { needsGames: missing.length > 0, fetchGame, finish };
}

module.exports = { createDisplay };
