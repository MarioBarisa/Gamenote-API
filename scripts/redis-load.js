// Real Lua, isolated ephemeral Redis, four clients and a slow HTTP receiver.
const assert = require('node:assert/strict');
const { fork, spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, existsSync, rmdirSync } = require('node:fs');
const { createServer } = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');
const { script } = require('../api/lib/permit');
const { key } = require('../api/lib/request');

async function main() {
  const dir = mkdtempSync('/tmp/gn-redis-');
  const socket = dir + '/redis.sock';
  const redis = spawn('redis-server', ['--port','0','--save','','--appendonly','no',
    '--unixsocket', socket, '--dir', dir], { stdio: 'ignore' });
  const cli = (...args) => JSON.parse(execFileSync('redis-cli', ['-s',socket,'--json',...args]));
  // Redis counts commands executed inside Lua separately. Compare the meter
  // with the server, not just another copy of the worker's arithmetic.
  function commandCount() {
    const info = execFileSync('redis-cli', ['-s',socket,'--raw','INFO','commandstats'], { encoding: 'utf8' });
    const calls = info.matchAll(/^cmdstat_(?:eval|get|time|set):calls=(\d+)/gm);
    return [...calls].reduce((total, match) => total + Number(match[1]), 0);
  }
  const workers = [];
  const starts = [];
  let active = 0;
  let peak = 0;
  let bodyMs = 10;
  let throttle = false;
  let collisions = false;
  const server = createServer((req, res) => {
    starts.push(performance.now());
    peak = Math.max(peak, ++active);
    res.on('close', () => active--);
    if (collisions) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const id = Number(/where id = \(?(\d+)/.exec(body)?.[1]) || 1;
        const row = { id, name: 'Search result', screenshots: [{ id, image_id: 'pic' + id }] };
        if (body.includes('franchises.games')) {
          row.franchises = [{ games: [{ id: id+1, name: 'Sequel' }] }];
        }
        setTimeout(() => res.end(JSON.stringify([row])), 20);
      });
      return;
    }
    req.resume();
    if (throttle) {
      res.writeHead(429, { 'Retry-After': '2' });
      return res.end();
    }
    res.write('[');
    setTimeout(() => res.end(']'), bodyMs);
  });
  try {
    for (let n = 0; n < 100 && !existsSync(socket); n++) await sleep(20);
    assert.ok(existsSync(socket), 'Install redis-server and redis-cli');
    const run = (action, id, pause = 0) => cli('EVAL',script,'1','test',action,id,String(pause));
    assert.equal(run('batch','a')[0], 200);
    assert.equal(run('interactive','b')[0], 503);
    await sleep(310);
    assert.equal(run('batch','b')[0], 503);
    assert.equal(run('interactive','b')[0], 200);
    run('release','a',3000);
    run('release','b',500);
    const pause = run('interactive','c');
    assert.ok(pause[0] === 429 && pause[1] > 2000);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const env = {
      PATH: process.env.PATH, SOCKET: socket, PORT: String(server.address().port),
      IGDB_COORDINATION: 'redis', IGDB_CLIENT_ID: 'fixture', IGDB_CLIENT_SECRET: 'fixture',
      UPSTASH_REDIS_REST_TOKEN: 'fixture', UPSTASH_REDIS_REST_URL: 'https://test.upstash.io',
    };
    if (process.env.LD_LIBRARY_PATH) env.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH;
    function start() {
      const worker = fork(require.resolve('./redis-worker'), [], { env });
      workers.push(worker);
      return once(worker, 'message');
    }
    await Promise.all(Array.from({ length: 5 }, start));
    const crashed = workers[4];
    crashed.send({ crash: true });
    assert.equal((await once(crashed, 'exit'))[0], 0);
    const state = () => JSON.parse(cli('GET',key('igdb','fixture')));
    const lost = Object.keys(state().active)[0];
    assert.ok(lost);
    const initialCommands = commandCount();
    const results = new Map();
    const costs = [0,0,0,0];
    for (const [i, worker] of workers.slice(0,4).entries()) {
      worker.on('message', ({ id, status, cost }) => {
        results.set(id, status);
        costs[i] = cost;
      });
    }
    await sleep(310);
    workers[0].send({ id: -1, late: true });
    await sleep(500);
    assert.equal(results.get(-1), 503);
    assert.equal(starts.length, 0);
    await sleep(2000); // Let the late-grant circuit reopen before measuring throughput.
    // Keep an eligible backlog with a small allowance for CLI process startup.
    for (let id = 0; id < 16; id++) {
      workers[id % 4].send({ id });
      await sleep(295);
    }
    const fast = starts.length;
    const rate = (fast - 1) * 1000 / (starts.at(-1) - starts[0]);
    bodyMs = 2900;
    for (let id = 16; id < 40; id++) {
      workers[id % 4].send({ id });
      await sleep(300);
    }
    for (let i = 0; i < 80 && results.size < 41; i++) await sleep(100);
    assert.equal(results.size, 41);
    const metered = commandCount() - initialCommands;
    assert.ok(!state().active[lost]);
    assert.deepEqual(Object.keys(state().active), []);
    const loadCommands = costs.reduce((a, b) => a + b) + 4;
    assert.equal(metered, loadCommands - 4); // crashed lease predates the snapshot
    let window = 0;
    for (let i = 0; i < starts.length; i++) {
      window = Math.max(window, starts.filter(time => time >= starts[i] && time < starts[i]+1000).length);
    }
    const denied = [...results.values()].filter(status => status === 503).length;
    console.log({ fast, rate, received: starts.length, peak, window, denied, commands: loadCommands });
    assert.equal(starts.length + denied, results.size);
    assert.ok(window <= 4 && peak <= 7 && peak >= 5 && fast >= 12);
    assert.equal(active, 0);

    // Check cross-process backoff through the full transport, including release.
    async function probe(index, id, expected) {
      const worker = workers[index];
      const result = once(worker, 'message', { signal: AbortSignal.timeout(3000) });
      worker.send({ id });
      const [reply] = await result;
      assert.equal(reply.id, id);
      assert.equal(reply.status, expected, 'Unexpected reply from Redis worker ' + index + ': ' + JSON.stringify(reply));
    }
    const before = starts.length;
    throttle = true;
    await probe(0, 100, 429);
    throttle = false;
    await probe(1, 101, 429);
    assert.equal(starts.length, before + 1);
    assert.deepEqual(Object.keys(state().active), []);
    await sleep(2050);
    bodyMs = 10;
    await probe(1, 102, 200);
    assert.equal(starts.length, before + 2);
    assert.deepEqual(Object.keys(state().active), []);
    console.log('Cross-process 429, expiry and recovery passed');

    // Six independent collisions. Time the 60 ms from the receiver seeing
    // the batch, not from IPC dispatch or cold worker startup.
    collisions = true;
    async function read(index, id, route) {
      const worker = workers[index];
      const result = once(worker, 'message', { signal: AbortSignal.timeout(4000) });
      worker.send({ id, route });
      const [reply] = await result;
      assert.equal(reply.id, id);
      return reply.useful;
    }
    const sum = () => costs.reduce((a,b) => a+b);
    const beforeCost = sum();
    const beforeRedis = commandCount();
    const beforeReads = starts.length;
    const successes = [];
    for (let round = 0; round < 6; round++) {
      await sleep(1100);
      const arrival = once(server, 'request', { signal: AbortSignal.timeout(3000) });
      const base = 1000 + round * 10;
      const batch = read(0, base, 'games/metadata');
      await arrival;
      await sleep(60);
      const searches = await Promise.all([1,2,3].map(i => read(i, base+i, 'games')));
      assert.ok(await batch);
      assert.ok(searches.some(Boolean), 'no useful search in round ' + round);
      successes.push(searches.filter(Boolean).length);
    }
    const commands = commandCount() - beforeRedis;
    const useful = 6 + successes.reduce((a,b) => a+b);
    assert.equal(sum() - beforeCost, commands);
    assert.equal(starts.length - beforeReads, useful);
    for (const t of starts) assert.ok(starts.filter(v => v >= t && v < t+1000).length <= 4);
    assert.ok(peak <= 7 && active === 0);
    assert.deepEqual(Object.keys(state().active), []);
    console.log({ batches: 6, successes, useful, commands, perUseful: commands / useful });

    // Vercel can send the three GETs for one Mobile save to different
    // instances. There is then no shared in-process gallery or detail.
    await sleep(1100);
    const priorCost = sum();
    const priorCommands = commandCount();
    const priorStarts = starts.length;
    const id = 2000;
    const path = 'games/' + id;
    const first = once(server, 'request', { signal: AbortSignal.timeout(3000) });
    const detail = read(0, id, path);
    await first;
    const mobile = await Promise.all([
      detail, read(1, id, path + '/screenshots'), read(2, id, path + '/game-series'), read(3, id, 'games'),
    ]);
    const screenCommands = commandCount() - priorCommands;
    assert.deepEqual(mobile, [true, true, true, true]);
    assert.equal(starts.length - priorStarts, 4);
    assert.equal(sum() - priorCost, screenCommands);
    assert.ok(screenCommands >= 32 && screenCommands <= 44);
    assert.deepEqual(Object.keys(state().active), []);
    for (const t of starts) assert.ok(starts.filter(v => v >= t && v < t+1000).length <= 4);
    console.log({ mobileAndSearch: mobile, screenCommands });
  } finally {
    for (const worker of workers) if (worker.connected) worker.disconnect();
    server.close();
    if (redis.pid && redis.exitCode === null) {
      redis.kill();
      await once(redis,'exit');
    }
    if (!existsSync(socket)) rmdirSync(dir);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
