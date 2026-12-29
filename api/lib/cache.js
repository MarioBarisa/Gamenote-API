const { mark } = require('./request');

// The budgets cover serialized UTF-8 bytes. JS object overhead varies by runtime.
function createCache(limit, maxBytes = 12 * 1024 * 1024) {
  const store = new Map();
  let bytes = 0;

  function remove(key) {
    bytes -= store.get(key)?.size || 0;
    store.delete(key);
  }

  function record(key) {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.hardUntil <= Date.now()) {
      remove(key);
      return null;
    }
    store.delete(key);
    store.set(key, entry);
    return entry;
  }

  function get(key) {
    const entry = record(key);
    if (!entry || entry.freshUntil <= Date.now()) return null;
    mark({ cache: 'l1' });
    return entry.value;
  }

  function stale(key) {
    const entry = record(key);
    if (!entry || entry.value === false) return null;
    mark({ cache: 'stale' });
    return entry.value;
  }

  function set(key, value, freshMs, hardMs = freshMs, fetchedAt = Date.now()) {
    const entry = { schema: 2, fetchedAt, freshUntil: fetchedAt + freshMs, hardUntil: fetchedAt + hardMs, value };
    const size = Buffer.byteLength(JSON.stringify(entry)) + Buffer.byteLength(key);
    if (size > maxBytes || entry.hardUntil <= Date.now() || store.get(key)?.fetchedAt > fetchedAt) return;
    remove(key);
    while (store.size >= limit || bytes + size > maxBytes) remove(store.keys().next().value);
    store.set(key, { ...entry, size });
    bytes += size;
    return entry;
  }

  return { get, record, stale, set, remove };
}

module.exports = { ...createCache(512), createCache };
