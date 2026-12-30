// Run only as a child of redis-load. Never forward a provider URL.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');
const { post } = require('../api/lib/igdb');
const { job } = require('../api/lib/request');
const permit = require('../api/lib/permit');
const request = require('../test/request');

// Keep one local connection per worker. Forking redis-cli on every EVAL
// adds process startup to the 90 ms grant deadline on busy CI machines.
const cli = spawn('redis-cli', ['-s', process.env.SOCKET, '--json'], { stdio: ['pipe', 'pipe', 'inherit'] });
const replies = createInterface({ input: cli.stdout })[Symbol.asyncIterator]();
process.once('disconnect', () => cli.stdin.end());
async function command(args) {
  cli.stdin.write(args.map(arg => JSON.stringify(arg)).join(' ') + '\n');
  const line = await replies.next();
  if (line.done) throw new Error('Local Redis command stream closed');
  return JSON.parse(line.value);
}

const local = global.fetch;
let cost = 0;
let delay = false;
let lastGrantMs;
global.fetch = async (url, init) => {
  if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
  if (url.includes('upstash')) {
    const args = JSON.parse(init.body);
    const start = performance.now();
    const result = await command(args);
    cost += result[0] === 200 || result[2] === 'wait' ? 4 : 3;
    if (args[4] !== 'release' && result[0] === 200) {
      if (delay) await sleep(120);
      lastGrantMs = Math.round(performance.now() - start);
    }
    return Response.json({ result });
  }
  return local('http://127.0.0.1:' + process.env.PORT, init);
};

process.on('message', async ({ id, crash, late, route }) => {
  delay = late;
  if (crash) {
    await job(() => permit.acquire(false), () => {})();
    return process.disconnect();
  }
  try {
    if (route) {
      const params = route === 'games' ? { search: 'Query ' + id } :
        route === 'games/metadata' ? { ids: String(id) } : {};
      const response = await request(route, params);
      const item = response.data.results?.[0];
      let ok = response.data.count === 1 && item?.id > 0;
      if (route === 'games/' + id) ok = response.data.id === id;
      if (route.endsWith('/screenshots')) ok = item?.image?.endsWith('/pic' + id + '.jpg');
      if (route.endsWith('/game-series')) ok = item?.id === id + 1;
      const useful = response.status === 200 && !response.headers['X-Gamenote-Fallback'] && Boolean(ok);
      process.send({ id, status: response.status, cost, useful });
      return;
    }
    await post('games', String(id));
    process.send({ id, status: 200, cost });
  } catch (error) {
    process.send({ id, status: error.status, cost, lastGrantMs, reason: error.reason });
  }
});
command(['PING']).then(reply => {
  if (reply !== 'PONG') throw new Error('Expected local Redis PONG');
  process.send({ ready: true });
});
