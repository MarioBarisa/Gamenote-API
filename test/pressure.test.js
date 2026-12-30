// Real router and scheduling policy, virtual time, deterministic 20 ms IGDB.
// Each account waits for its own response and keeps only one batch in flight.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: drain } = require('node:timers/promises');
const request = require('./request');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function latency(values) {
  const sorted = [...values].sort((a,b) => a-b);
  return [50,95,99].map(p => sorted[Math.ceil(sorted.length * p / 100) - 1]);
}

for (const [index, order] of ['search only', 'search first', 'import first'].entries()) {
  test('independent readers under pressure: ' + order, async t => {
    const base = Date.now() + (index + 1) * 100000;
    t.mock.timers.enable({ apis: ['Date','setTimeout'], now: base });
    const now = () => Date.now() - base;
    t.mock.method(performance, 'now', now);
    process.env.IGDB_CLIENT_ID = 'fixture';
    process.env.IGDB_CLIENT_SECRET = 'fixture';
    const starts = [];
    const saved = new Set();
    const searchMs = [];
    const batchMs = [];
    const started = new Map();
    const completed = new Set();
    let denials = 0;
    let fallbacks = 0;
    let detailMs;
    let active = 0;
    let peak = 0;
    t.mock.method(global, 'fetch', async (url, { body }) => {
      if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
      starts.push(now());
      peak = Math.max(peak, ++active);
      await sleep(20);
      active--;
      const ids = /where id = \(?([\d,]+)/.exec(body)?.[1].split(',').map(Number) || [1];
      return Response.json(ids.map(id => ({ id, name: 'Test', screenshots: [] })));
    });

    async function importAccount(account) {
      const firstId = 100000 * index + account * 100 + 1;
      for (let offset = 0; offset < 100; offset += 25) {
        const ids = Array.from({ length: 25 }, (_, i) => firstId + offset + i);
        for (let attempt = 0; ; attempt++) {
          assert.ok(attempt < 70);
          const start = now();
          const reply = await request('games/metadata', { ids: ids.join(',') });
          if (reply.status === 503) {
            denials++;
            const backoff = Number(reply.headers['Retry-After']);
            assert.ok(backoff >= 1);
            // Reproducible client jitter. There is no shared scheduler.
            await sleep(backoff * 1000 + ((account * 7 + attempt * 3) % 21) * 10);
            continue;
          }
          assert.equal(reply.status, 200);
          assert.deepEqual(reply.data.missing, []);
          assert.deepEqual(reply.data.results.map(row => row.id), ids);
          for (const id of ids) {
            assert.ok(!saved.has(id));
            saved.add(id);
          }
          if (!started.has(account)) started.set(account, now());
          batchMs.push(now() - start);
          break;
        }
      }
      completed.add(account);
    }

    async function search(i) {
      const start = now();
      const reply = await request('games', { search: 'Query ' + index + ' ' + i });
      assert.equal(reply.status, 200);
      if (reply.headers['X-Gamenote-Fallback']) {
        assert.ok(Number(reply.headers['Retry-After']) >= 1);
        fallbacks++;
        return;
      }
      assert.equal(reply.data.count, 1);
      searchMs.push(now() - start);
    }

    async function openGame() {
      await sleep(3000);
      const start = now();
      const id = 1000000 + index;
      const reply = await request('games/' + id + '/overview');
      assert.equal(reply.data.game.id, id);
      detailMs = now() - start;
    }

    async function run() {
      const searches = () => Array.from({ length: 20 }, (_, i) => search(i));
      const imports = () => Array.from({ length: 10 }, (_, i) => importAccount(i));
      if (!index) return Promise.all(searches());
      const jobs = index === 1 ? searches() : imports();
      await sleep(60);
      await Promise.all([...jobs, ...(index === 1 ? imports() : searches()), openGame()]);
    }

    const windows = {};
    let finished = false;
    let failure;
    run().then(() => { finished = true; }, error => { failure = error; });
    await drain();
    while ((!finished || now() < 10000) && now() < 90000) {
      t.mock.timers.tick(10);
      await drain();
      if (failure) throw failure;
      if ([1000,5000,10000].includes(now())) {
        windows[now()] = { searches: searchMs.length, batches: batchMs.length, accounts: started.size,
          completed: completed.size, remaining: index ? 1000 - saved.size : 0 };
      }
    }
    const peakStarts = Math.max(...starts.map(t => starts.filter(v => v>=t && v<t+1000).length));
    t.diagnostic(JSON.stringify({ order, windows, searchMs: latency(searchMs), fallbacks, detailMs,
      attempts: starts.length, denials, peak, peakStarts, batchMs: latency(batchMs),
      lastFirstBatchMs: index && Math.max(...started.values()), elapsedMs: index && now() }));
    assert.ok(finished && peak <= 8 && active === 0 && peakStarts <= 4);
    assert.equal(searchMs.length + fallbacks, 20);
    assert.equal(searchMs.length, 20);
    assert.equal(fallbacks, 0);
    assert.ok(Math.max(...searchMs) <= 8020);
    assert.equal(starts.length, searchMs.length + batchMs.length + Number(Boolean(index)));
    if (index) {
      assert.ok(detailMs <= 2020);
      assert.ok(windows[5000].batches > 0);
      assert.equal(completed.size, 10);
      assert.equal(batchMs.length, 40);
      assert.equal(saved.size, 1000);
    }
  });
}
