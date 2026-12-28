// Per warm instance. Separate budgets keep optional catalog reads from evicting
// the legacy library's working set. Map iteration order provides LRU eviction.
function createCache(limit) {
  const store = new Map();

  function get(key) {
    const entry = store.get(key);
    if (!entry) return null;
    store.delete(key);
    if (entry.expiresAt <= Date.now()) return null;
    store.set(key, entry);
    return entry.value;
  }

  function set(key, value, ttlMs) {
    store.delete(key);
    if (store.size >= limit) store.delete(store.keys().next().value);
    store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  return { get, set };
}

module.exports = { ...createCache(512), createCache };
