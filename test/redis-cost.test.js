const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: drain } = require('node:timers/promises');
const request = require('./request');
const { post } = require('../api/lib/igdb');

Object.assign(process.env, {
  IGDB_CLIENT_ID: 'fixture', IGDB_CLIENT_SECRET: 'fixture', IGDB_COORDINATION: 'redis',
  UPSTASH_REDIS_REST_TOKEN: 'fixture', UPSTASH_REDIS_REST_URL: 'https://test.upstash.io',
  CATALOG_METRICS: '1',
});

function harness(t, command) {
  const events = [];
  const calls = [];
  const sends = [];
  t.mock.method(console, 'log', line => events.push(JSON.parse(line)));
  t.mock.method(global, 'fetch', async (url, { body, signal }) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
    if (url.includes('upstash')) {
      const [, , , , action, id] = JSON.parse(body);
      calls.push(action);
      const result = await command(action, id, signal);
      return Response.json({ result: result || [200, id] });
    }
    sends.push(body);
    return Response.json([{ id: 1, name: 'Test' }]);
  });
  return { events, calls, sends };
}

test('Redis cost distinguishes hits, hints, denied slots, late leases and network uncertainty', async t => {
  let now = Date.now();
  let elapsed = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => elapsed);
  let mode;
  const { events, sends } = harness(t, action => {
    if (action === 'release') {
      if (mode === 'lost release') throw new Error();
      return;
    }
    if (mode === 'denied') return [503, 280, 'slot'];
    if (mode === 'wait') {
      mode = 'ok';
      return [503, 10, 'wait'];
    }
    if (typeof mode === 'number') elapsed += mode;
  });
  async function run(delay, useful, cost) {
    now += 3000;
    mode = delay;
    const result = await request('games', { search: 'Query ' + delay });
    assert.equal(result.data.count, useful ? 1 : 0);
    const event = events.at(-1);
    assert.equal(event.fallback, !useful);
    assert.equal(event.redisCommands, cost);
    return event;
  }
  await run(60, true, 8);
  await run(60, true, 0); // L1
  await run(90, true, 8);
  assert.equal((await run(110, false, 8)).lateGrants, 1);
  now += 300;
  await request('games', { search: 'Blocked during cooldown' });
  assert.equal(events.at(-1).redisCommands, 0);
  assert.ok(events.at(-1).coordinatorFailure);
  assert.equal((await run('denied', false, 3)).redisDenied, 1);
  assert.equal((await run('wait', true, 12)).redisHints, 1);
  const event = await run('lost release', true, 8);
  assert.ok(event.releaseFailure && event.redisCostEstimated);
  assert.equal(sends.length, 4);
});

test('400 ms REST timeout fails closed, counts an uncertain grant and recovers', async t => {
  const base = Date.now() + 100000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: base });
  let blocked = true;
  const { events, sends } = harness(t, (_, id, signal) => {
    if (!blocked) return;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  });
  const first = request('games', { search: 'Timeout' });
  await drain();
  t.mock.timers.tick(400);
  assert.equal((await first).headers['X-Gamenote-Fallback'], '1');
  assert.equal(events[0].redisCommands, 4);
  assert.ok(events[0].redisCostEstimated);
  assert.equal(sends.length, 0);
  blocked = false;
  t.mock.timers.tick(2100);
  assert.equal((await request('games', { search: 'Timeout' })).data.count, 1);
  assert.equal(sends.length, 1);
});

test('cancelled hint stops its timer and a new caller can take the next slot', async t => {
  const base = Date.now() + 200000;
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: base });
  let waiting = true;
  const { calls, sends } = harness(t, () => waiting ? [503, 1200, 'wait'] : undefined);
  const control = new AbortController();
  const first = request('games', { search: 'Abort' }, { signal: control.signal });
  await drain();
  control.abort();
  await first;
  await drain();
  waiting = false;
  t.mock.timers.tick(281);
  await post('games','next');
  assert.deepEqual(calls, ['interactive','interactive','release']);
  assert.deepEqual(sends, ['next']);
});

test('queued denials never contact Redis, a second EVAL observes a newly shared pause', async t => {
  const base = Date.now() + 300000;
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: base });
  const replies = [[503, 10, 'wait'], [429, 3000]];
  const { calls, events, sends } = harness(t, () => replies.shift());
  const readers = Array.from({ length: 20 }, (_, i) => request('games', { search: 'Busy ' + i }));
  await Promise.all(readers);
  assert.equal(events.length, 20);
  assert.equal(events.filter(r => r.redisCommands === 0).length, 19);
  assert.equal(events.filter(r => r.redisCommands === 7).length, 1);
  assert.deepEqual(calls, ['interactive','interactive']);
  assert.equal(sends.length, 0);
});

test('split Mobile sections get one short shared-slot hint, imports skip it', async t => {
  let now = Date.now() + 400000;
  t.mock.method(Date, 'now', () => now);
  const budgets = [];
  let sends = 0;
  t.mock.method(console, 'log', () => {});
  t.mock.method(global, 'fetch', async (url, { body }) => {
    if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
    if (url.includes('upstash')) {
      const [, , , , action, id, , budget] = JSON.parse(body);
      if (action === 'release') return Response.json({ result: [200, id] });
      budgets.push(Number(budget));
      if (action === 'batch') return Response.json({ result: [503, 280, 'slot'] });
      return Response.json({ result: Number(budget) > 0 ? [503, 5, 'wait'] : [200, id] });
    }
    sends++;
    const shots = [{ id: 8, image_id: 'photo' }];
    return Response.json([{ id: 24, screenshots: shots, franchises: [{ games: [{ id: 25, name: 'Two' }] }] }]);
  });
  const a = await request('games/24/screenshots');
  now += 3000;
  const b = await request('games/24/game-series');
  now += 3000;
  const bulk = await request('games/metadata', { ids: '24' });
  assert.equal(a.data.results[0].id, 8);
  assert.equal(b.data.results[0].id, 25);
  assert.equal(bulk.status, 503);
  assert.equal(sends, 2);
  assert.deepEqual(budgets, [1910, 0, 1910, 0, 0]);
});
