// Run only as a child of redis-load. Never forward a provider URL.
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { post } = require('../api/lib/igdb');
const { job } = require('../api/lib/request');
const permit = require('../api/lib/permit');
const request = require('../test/request');

const local = global.fetch;
let cost = 0;
let delay = false;
global.fetch = async (url, init) => {
  if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
  if (url.includes('upstash')) {
    const args = JSON.parse(init.body);
    const result = JSON.parse(execFileSync('redis-cli', ['-s', process.env.SOCKET, '--json', ...args]));
    cost += result[0] === 200 || result[2] === 'wait' ? 4 : 3;
    if (delay && args[4] !== 'release') await sleep(120);
    return Response.json({ result });
  }
  return local('http://127.0.0.1:' + process.env.PORT, init);
};

process.on('message', async ({ id, crash, late, route }) => {
  delay = late;
  if (crash) {
    await job(() => permit.acquire(false), () => {})();
    process.exit(0);
  }
  try {
    if (route) {
      const params = route === 'games' ? { search: 'Query ' + id } : { ids: String(id) };
      const response = await request(route, params);
      const useful = response.status === 200 && !response.headers['X-Gamenote-Fallback'] &&
        response.data.count === 1 && response.data.results[0].id > 0;
      process.send({ id, status: response.status, cost, useful });
      return;
    }
    await post('games', String(id));
    process.send({ id, status: 200, cost });
  } catch (error) {
    process.send({ id, status: error.status, cost });
  }
});
process.send({ ready: true });
