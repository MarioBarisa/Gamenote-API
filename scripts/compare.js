// Offline comparison against the exact filtered PR snapshot in local history.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, rmdirSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: sleep } = require('node:timers/promises');
const { AsyncLocalStorage } = require('node:async_hooks');

const snapshot = 'ad93d964443d5b71b65eb706ed9dcfe54d6308ca';
function previous() {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-'));
  const files = ['api/index', 'api/lib/auth', 'api/lib/cache', 'api/lib/cors', 'api/lib/igdb',
    'api/lib/images', 'api/lib/insights', 'api/lib/map', 'test/request'];
  mkdirSync(join(dir,'api/lib'), { recursive: true });
  mkdirSync(join(dir,'test'));
  for (const file of files) {
    const data = execFileSync('git', ['show', snapshot + ':' + file + '.js']);
    writeFileSync(join(dir,file+'.js'), data);
  }
  const request = require(join(dir,'test/request'));
  for (const file of files) unlinkSync(join(dir,file+'.js'));
  for (const path of ['api/lib','api','test','']) rmdirSync(join(dir,path));
  return request;
}

function percentile(values, p) {
  const sorted = [...values].sort((a,b) => a-b);
  return Math.round(sorted[Math.ceil(values.length*p/100)-1] || 0);
}

const scope = new AsyncLocalStorage();
let stats;
let active = 0;
const report = console.log;
console.log = line => {
  const metrics = JSON.parse(line);
  if (metrics.fallback) stats.fallbacks = (stats.fallbacks || 0) + 1;
  stats.queue.push(metrics.queueMs);
};
Object.assign(process.env, {
  IGDB_CLIENT_ID: 'fixture', IGDB_CLIENT_SECRET: 'fixture', CATALOG_METRICS: '1',
  IGDB_COORDINATION: 'local', CATALOG_L2: '0', CATALOG_LIVE: '1',
});

global.fetch = async (url, init) => {
  if (url.includes('oauth2')) return Response.json({ access_token: 'fixture', expires_in: 3600 });
  stats.attempts++;
  stats.peak = Math.max(stats.peak, ++active);
  const event = scope.getStore();
  stats.wait.push(performance.now() - event.ready);
  await sleep(20);
  active--;
  const ids = /where id = \(?([\d,]+)/.exec(init.body)?.[1].split(',').map(Number) || [10];
  const rows = ids.map(id => {
    const game = { id, name: 'Test', screenshots: [{ id: 1, image_id: 'pic' }] };
    if (init.body.includes('franchises.games') && id % 3 === 0) return { id, franchises: [{ games: [game] }] };
    if (init.body.startsWith('fields franchises,') && id % 3 === 2) return { id, franchises: [1] };
    return game;
  });
  const result = Response.json(rows);
  event.ready = performance.now();
  return result;
};

function reset() {
  stats = { http: 0, rejected: 0, attempts: 0, peak: 0, bytes: 0, wait: [], latency: [], queue: [] };
}

async function call(request, path, query) {
  stats.http++;
  const result = await scope.run({ ready: performance.now() }, () => request(path, query));
  if (result.status !== 200 || result.headers['X-Gamenote-Fallback']) stats.rejected++;
  stats.bytes += Buffer.byteLength(JSON.stringify(result.data));
  return result;
}

function summarize(name) {
  const { wait, latency, queue, ...counts } = stats;
  report(JSON.stringify({ name, ...counts, success: stats.http-stats.rejected,
    p50: percentile(latency,50), p95: percentile(latency,95), p99: percentile(latency,99),
    wait95: percentile(wait,95), queue95: queue.length ? percentile(queue,95) : null }));
}

async function screen(request, client, id) {
  const start = performance.now();
  const base = 'games/' + id;
  if (client === 'overview') await call(request, base+'/overview');
  else {
    const detail = call(request, base);
    if (client === 'web') await detail;
    await Promise.all([detail,call(request,base+'/screenshots'),call(request,base+'/game-series')]);
  }
  stats.latency.push(performance.now()-start);
}

async function compare(request, label, clients) {
  reset();
  await call(request,'games/999');
  for (const [index, client] of clients.entries()) {
    const counts = [];
    for (const warm of [false,true]) {
      reset();
      for (let i = 0; i < 6; i++) {
        const before = stats.attempts;
        const start = performance.now();
        await screen(request,client,30+index*30+i);
        if (!warm) counts.push(stats.attempts-before);
        // Same 2 s arrival interval, no overlap between screens.
        await sleep(Math.max(0,2000-(performance.now()-start)));
      }
      summarize(label+' '+client+(warm?' warm':' cold'));
      assert.equal(stats.rejected,0);
    }
    report(client,counts);
  }
}

async function burst(request) {
  reset();
  const saved = new Set();
  const deferred = [];
  let retryAt = 0;
  let timing = { search: [], import: [] };

  async function measure(path, params, type) {
    const start = performance.now();
    const result = await call(request, path, params);
    const elapsed = performance.now() - start;
    stats.latency.push(elapsed);
    if (result.status !== 200 || result.headers['X-Gamenote-Fallback']) {
      const seconds = Number(result.headers['Retry-After']);
      assert.ok(seconds > 0);
      retryAt = Math.max(retryAt, performance.now() + seconds * 1000);
      return false;
    }
    timing[type].push(elapsed);
    if (type === 'import') {
      const received = result.data.results.map(row => row.id);
      assert.deepEqual(received, params.ids.split(',').map(Number));
      assert.deepEqual(result.data.missing, []);
      for (const id of received) {
        assert.ok(!saved.has(id));
        saved.add(id);
      }
    } else {
      assert.equal(result.data.count, 1);
    }
    return true;
  }

  function reportProgress(name) {
    stats.search = timing.search.length;
    stats.import = timing.import.length;
    stats.searchSuccessP95 = percentile(timing.search, 95);
    stats.importSuccessP95 = percentile(timing.import, 95);
    stats.remaining = 1000 - saved.size;
    stats.accountsStarted = imports.filter(batches => batches.length < 4).length;
    summarize(name);
  }

  async function nextBatch(batches) {
    if (!batches.length) return;
    if (await measure('games/metadata', { ids: batches[0] }, 'import')) batches.shift();
  }

  const imports = Array.from({ length: 10 }, (_, i) => Array.from({ length: 4 }, (_, j) =>
    Array.from({ length: 25 }, (_, k) => 10000 + 100*i + 25*j + k).join(',')));
  const searches = Array.from({ length: 20 }, async (_, i) => {
    const search = 'Query ' + i;
    if (!await measure('games', { search }, 'search')) deferred.push(search);
  });
  // Keep the original synchronized burst separate from the recovery experiment.
  for (let round = 0; round < 4; round++) {
    await Promise.all(imports.map(nextBatch));
    if (round === 0) await Promise.all(searches);
    await sleep(Math.max(1050, retryAt - performance.now() + 10));
  }
  reportProgress('20 searches + 10 imports');
  assert.equal(stats.http, 60);
  assert.equal(stats.search, 3);
  assert.equal(stats.attempts, stats.search + stats.import);
  assert.ok(stats.import > 0);

  // Simulate a client resuming only unfinished work, rotating accounts.
  // Search retries here represent explicit reconfirmation, never server retries.
  reset();
  timing = { search: [], import: [] };
  const started = performance.now();
  for (let round = 0; round < 4; round++) {
    for (const batches of imports) {
      if (!batches.length) continue;
      const search = deferred.shift();
      if (search) assert.ok(await measure('games', { search }, 'search'));
      await nextBatch(batches);
      if (retryAt > performance.now()) await sleep(retryAt - performance.now() + 10);
    }
  }
  stats.elapsedMs = Math.round(performance.now() - started);
  reportProgress('paced resume');
  assert.equal(saved.size, 1000);
  assert.equal(deferred.length, 0);
  assert.equal(stats.rejected, 0);
  assert.equal(stats.attempts, stats.http);
}

// Replay a saturated FIFO with one new interactive task every 275 ms.
// Apply the same 800 ms queue budget and deterministic receiver jitter.
function model(gap) {
  const starts = [];
  const waits = [];
  const arrivals = [];
  for (let i = 0; i < 400; i++) {
    const at = i*275;
    const next = gap ? (starts.at(-1) ?? -gap)+gap : (starts.at(-4) ?? -1120)+1120;
    const start = Math.max(at,next);
    if (start-at > 800) continue;
    starts.push(start);
    arrivals.push(start+(i*17)%90);
    waits.push(start-at);
  }
  const peak = Math.max(...arrivals.map(t => arrivals.filter(v => v>=t && v<t+1000).length));
  const n = starts.length;
  assert.ok(peak <= 4);
  report({ gap: gap || 'rolling', rate: (n-1)*1000/starts.at(-1), p95: percentile(waits,95),
    rejected: 400-n, peak, commands: n*8 });
}

async function hundred(request) {
  reset();
  for (let i = 0; i < 4; i++) {
    const ids = Array.from({ length: 25 }, (_,j) => 50000+i*25+j);
    const start = performance.now();
    const response = await call(request,'games/metadata',{ ids: ids.join(',') });
    assert.equal(response.data.count,25);
    stats.latency.push(performance.now()-start);
  }
  assert.equal(stats.attempts,4);
  summarize('100 known IDs');
}

async function main() {
  for (const gap of [350,310,280,0]) model(gap);
  const current = require('../test/request');
  await burst(current);
  await hundred(current);
  await compare(previous(),'PR',['web','mobile']);
  await compare(current,'candidate',['web','mobile','overview']);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
