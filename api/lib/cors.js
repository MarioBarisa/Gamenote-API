const { mark } = require('./request');

// Shared CORS helpers for every Vercel function.
// The web client (Vue) calls cross-origin in production, so these headers
// are mandatory. OPTIONS preflight requests must NOT require auth.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Gamenote-Client, X-Gamenote-Work',
  'Access-Control-Expose-Headers': 'Retry-After, X-Gamenote-Fallback',
  'Access-Control-Max-Age': '86400',
};

function applyCors(res) {
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    res.setHeader(k, v);
  }
}

// Returns true if this is a preflight we already handled (caller should stop).
function handlePreflight(req, res) {
  if (req.method === 'OPTIONS') {
    applyCors(res);
    res.statusCode = 204;
    res.end();
    return true;
  }
  applyCors(res);
  return false;
}

// Shared response helpers.
function sendJson(res, body, status = 200) {
  applyCors(res);
  let json = JSON.stringify(body);
  if (Buffer.byteLength(json) > 4000000) {
    status = 502;
    json = JSON.stringify({ detail: 'Response too large' });
  }
  mark({ bytes: Buffer.byteLength(json) });
  res.setHeader('Cache-Control', 'private, no-store');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (!res.destroyed) res.end(json);
}

function fallback(res, error) {
  mark({ fallback: true, upstream: error.status || 502 });
  res.setHeader('X-Gamenote-Fallback', '1');
  if (error.retry) res.setHeader('Retry-After', String(error.retry));
}

function unavailable(res, error) {
  const status = error.name === 'TimeoutError' ? 504 : error.status;
  if (error.retry) res.setHeader('Retry-After', String(error.retry));
  return sendJson(res, { detail: 'Catalog temporarily unavailable' },
    [429, 503, 504].includes(status) ? status : 502);
}

module.exports = { fallback, unavailable, applyCors, handlePreflight, sendJson };