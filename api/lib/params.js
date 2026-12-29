const idPattern = /^[1-9]\d{0,9}$/;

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
  year: value => /^\d{4}$/.test(value),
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
    const value = String(raw);
    if (value.length > (name === 'ids' ? 274 : 250) || /[\x00-\x1f]/.test(value)) return false;
    if (validators[name] && !validators[name](value)) return false;
  }
  return true;
}

module.exports = { idPattern, parseIds, validParams };
