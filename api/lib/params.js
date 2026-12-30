const idPattern = /^[1-9]\d{0,9}$/;

// Older Web links can have leading zeros. Keep batch and new detail paths
// canonical. Never coerce signs, exponents, fractions or unsafe integers.
function validLegacyId(value) {
  return /^\d{1,80}$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function queryText(value) {
  return String(value ?? '').replace(/[\t\r\n]+/g, ' ');
}

function parseIds(raw) {
  if (typeof raw !== 'string' || raw.length > 274) return null;
  const list = raw.split(',');
  if (list.length > 25 || list.some(id => !idPattern.test(id))) return null;
  return [...new Set(list.map(Number))];
}

function validDates(raw) {
  if (!/^\d{4}-\d\d-\d\d,\d{4}-\d\d-\d\d$/.test(raw)) return false;
  return raw.split(',').every(date => Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date);
}

const validators = {
  search: text => Boolean(text.trim()),
  title: text => Boolean(text.trim()),
  // Web sends the first four characters of the stored release date. A
  // placeholder is not a year, but must not block a title-only migration.
  year: value => value.length <= 4,
  page: value => /^[1-9]\d{0,6}$/.test(value),
  page_size: value => /^[1-9]\d{0,2}$/.test(value),
  ordering: value => /^-?(metacritic|released|added)$/.test(value),
  dates: validDates,
  metacritic: value => /^\d{1,3}(,\d{1,3})?$/.test(value) && value.split(',').every(n => Number(n) <= 100),
};

function validParams(req, allowed) {
  const url = req.url || '';
  const params = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
  const seen = new Set();
  for (const name of params.keys()) {
    if (seen.has(name)) return false;
    seen.add(name);
  }
  for (const [name, raw] of Object.entries(req.query || {})) {
    if (name === 'key') continue;
    if (!allowed.includes(name) || !['number', 'string'].includes(typeof raw)) return false;
    const maxLength = name === 'ids' ? 274 : name === 'search' ? 2048 : 250;
    if (String(raw).length > maxLength) return false;
    const value = name === 'search' || name === 'title' ? queryText(raw) : String(raw);
    if (/[\x00-\x1f]/.test(value)) return false;
    if (validators[name] && !validators[name](value)) return false;
  }
  return true;
}

module.exports = { idPattern, parseIds, validParams, validLegacyId, queryText };
