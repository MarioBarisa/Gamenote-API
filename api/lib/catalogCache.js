const { key, add, mark } = require('./request');
const { simulate } = require('./fixture');
const freshMs = 6 * 3600000;
const hardMs = 24 * 3600000;
const maxBytes = 1900000;
let retryAt = 0;

// The SDK has no abort option. Bound waiting and stop issuing work on failure.
async function access(run) {
  if (simulate() || process.env.CATALOG_L2 !== '1' || Date.now() < retryAt) return;
  let timer;
  try {
    const runtime = require('@vercel/functions').getCache();
    return await Promise.race([
      run(runtime),
      new Promise((_, reject) => { timer = setTimeout(reject, 150); }),
    ]);
  } catch {
    retryAt = Date.now() + 30000;
    mark({ l2Failure: true });
  } finally {
    clearTimeout(timer);
  }
}

async function read(id, map) {
  const json = await access(async runtime => {
    const data = await runtime.get(key('details', id));
    const size = typeof data === 'string' ? Buffer.byteLength(data) : 0;
    add('readUnits', Math.max(1, Math.ceil(size / 8192)));
    if (size && size <= maxBytes) return data;
  });
  if (!json) return;

  // A malformed entry affects one game. Only SDK failures open the circuit.
  try {
    const { schema, fetchedAt, freshUntil, hardUntil, value } = JSON.parse(json);
    if (schema !== 2 || !Number.isSafeInteger(fetchedAt) || fetchedAt > Date.now() ||
        hardUntil !== fetchedAt + hardMs || freshUntil !== fetchedAt + freshMs ||
        hardUntil <= Date.now() || value?.id !== id || !Array.isArray(value.screenshots)) return;
    return { fetchedAt, value: map(value) };
  } catch {
    mark({ invalidL2: true });
  }
}

function write(id, row, fetchedAt) {
  return access(async runtime => {
    const hardUntil = fetchedAt + hardMs;
    const json = JSON.stringify({ schema: 2, fetchedAt, hardUntil, freshUntil: fetchedAt + freshMs, value: row });
    const size = Buffer.byteLength(json);
    const ttl = Math.floor((hardUntil - Date.now()) / 1000);
    if (size > maxBytes || ttl < 1) return;
    add('writeUnits', Math.ceil(size / 8192));
    await runtime.set(key('details', id), json, { ttl });
  });
}

module.exports = { read, write, freshMs, hardMs };
