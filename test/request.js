const router = require('../api/index');

// Exercise the same entry point as Vercel without sending requests to production.
async function request(path, query = {}, options = {}) {
  const headers = {};
  let data;
  const res = {
    setHeader(name, value) { headers[name] = value; },
    end(json) { data = json && JSON.parse(json); },
  };
  await router({
    method: 'GET', headers: {}, url: '/api/' + path,
    query: { key: process.env.API_SECRET, ...query }, ...options,
  }, res);
  return { status: res.statusCode, data, headers };
}

module.exports = request;
