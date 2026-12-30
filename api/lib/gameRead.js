// Coalesce overlapping legacy GETs with identical field sets. A single
// reader pays no timer cost. The API still returns a separate result per ID.
const igdb = require('./igdb');
const { collectionMs } = require('./queue');
const { backgroundRequest, failure, job, mark, signal } = require('./request');

function createGameRead(fields, priority, maxIds, validRow) {
  const pending = new Map();
  let collecting;

  function post(ids, pool) {
    const filter = ids.length === 1 ? ids[0] : '(' + ids.join(',') + ')';
    return igdb.post('games', 'fields ' + fields + '; where id = ' + filter + '; limit ' + ids.length + ';', pool);
  }

  function startGroup() {
    const group = { ids: new Set() };
    function close() {
      if (collecting === group) collecting = undefined;
    }
    group.join = job(async () => {
      await new Promise(resolve => setTimeout(resolve, collectionMs(priority)));
      close();
      signal().throwIfAborted();
      const ids = [...group.ids].sort((a, b) => a - b);
      const rows = await post(ids, priority);
      // IGDB can omit missing IDs and return matches in any order. Reject
      // duplicates or unrelated IDs before any reader publishes a result.
      const expected = new Set(ids);
      const found = new Map();
      for (const row of rows) {
        if (!expected.delete(row?.id)) throw failure(502);
        found.set(row.id, row);
      }
      return found;
    }, close);
    return group;
  }

  async function load(id) {
    if (pending.size === 1) return post([id], priority);
    if (!collecting) collecting = startGroup();
    const group = collecting;
    group.ids.add(id);
    if (group.ids.size === maxIds) collecting = undefined;
    try {
      const rows = await group.join();
      if (rows.has(id)) return [rows.get(id)];
      // An omitted ID in a damaged group is not a confirmed absence.
      // Keep other games usable and preserve this ID's last good gallery.
      if (validRow && [...rows.values()].some(row => !validRow(row))) throw failure(502);
      return [];
    } finally {
      group.ids.delete(id);
    }
  }

  return function read(id, pool = priority) {
    // Bulk and optional work retain their own admission rules.
    if (backgroundRequest() || pool !== priority) return post([id], pool);
    if (!pending.has(id)) {
      if (pending.size >= 100) {
        mark({ rejected: true });
        throw failure(503, 1);
      }
      pending.set(id, job(() => load(id), () => pending.delete(id)));
    }
    return pending.get(id)();
  };
}

module.exports = { createGameRead };
