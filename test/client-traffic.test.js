// These are the request sequences used by the released clients. Neither
// client sends priority headers or retries an empty legacy response.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: drain } = require('node:timers/promises');
const request = require('./request');

function play(t, { deepSeries = false, emptyMatches = false } = {}) {
  const base = Date.now() + 100000 * ++play.round;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: base });
  const elapsed = () => Date.now() - base;
  t.mock.method(performance, 'now', elapsed);
  process.env.IGDB_CLIENT_ID = 'fixture';
  process.env.IGDB_CLIENT_SECRET = 'fixture';
  const starts = [];
  let active = 0;
  let peak = 0;
  let refreshes = 0;
  t.mock.method(global, 'fetch', async (url, { body }) => {
    if (url.includes('oauth2')) {
      refreshes++;
      return Response.json({ access_token: 'fixture', expires_in: 30 });
    }
    starts.push({ at: elapsed(), body });
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active--;
    const id = Number(/(?:where id = \(?|Poster |id != )(\d+)/.exec(body)?.[1]) || 1;
    if (emptyMatches && body.startsWith('search') && !body.includes('genres')) return Response.json([]);
    const ids = /where id = \(([\d,]+)\)/.exec(body)?.[1].split(',').map(Number) || [id];
    if (body.includes('franchises.games')) {
      return Response.json(ids.reverse().map(id => deepSeries ? { id } :
        { id, franchises: [{ games: [{ id: id+1, name: 'Sequel' }] }] }));
    }
    if (body.startsWith('fields franchises,')) {
      return Response.json(ids.reverse().map(id => ({ id, franchises: [id+10], collections: [id+20] })));
    }
    if (body.includes('id != ')) return Response.json([{ id: id+1, name: 'Sequel' }]);
    // Providers need not return expanded rows in request order.
    return Response.json(ids.reverse().map(id => ({
      id, name: 'Poster ' + id, cover: { image_id: 'p' + id },
      screenshots: [{ id, image_id: 's' + id }],
    })));
  });

  async function advance(ms) {
    await drain();
    for (let left = ms; left > 0; left -= 5) {
      t.mock.timers.tick(Math.min(left, 5));
      await drain();
    }
  }

  function verify(expected) {
    if (expected !== undefined) assert.equal(starts.length, expected);
    assert.equal(refreshes, 1);
    assert.ok(peak <= 8 && active === 0);
    for (const { at } of starts) {
      assert.ok(starts.filter(s => s.at >= at && s.at < at + 1000).length <= 4);
    }
  }
  return { starts, advance, elapsed, verify };
}
play.round = 0;

const search = query => request('games', { search: query, page: '1', page_size: '20' });

test('visible Web posters do not turn into fallback searches or block a Mobile search', async t => {
  const { starts, advance, elapsed, verify } = play(t);
  const posters = Array.from({ length: 10 }, async (_, i) => {
    const title = 'Poster ' + (200 + i);
    const match = await request('games/match', { title });
    const game = match.data.id ? match.data : (await search(title)).data.results[0];
    if (!game) return null;
    const details = await request('games/' + game.id);
    return details.data.background_image;
  });
  await advance(55);
  const mobile = search('New search').then(reply => ({ reply, at: elapsed() }));
  await advance(9000);
  const { reply, at } = await mobile;
  assert.equal(reply.data.count, 1);
  assert.equal(reply.headers['X-Gamenote-Fallback'], undefined);
  assert.ok(at < 700);
  assert.match(starts[1].body, /^search "New search"/);
  const results = await Promise.all(posters);
  results.forEach((url, i) => assert.ok(url?.endsWith('/p' + (200+i) + '.jpg')));
  verify(21);
});

test('twelve simultaneous Mobile saves preserve all galleries and series while Web searches and shares', async t => {
  const { advance, elapsed, verify } = play(t);
  const saves = Array.from({ length: 12 }, (_, i) => {
    const path = 'games/' + (300+i);
    return Promise.all([request(path), request(path + '/screenshots'), request(path + '/game-series')]);
  });
  await advance(55);
  const web = search('Browse').then(reply => ({ reply, at: elapsed() }));
  const share = request('games/355').then(reply => ({ reply, at: elapsed() }));
  await advance(9000);
  assert.equal((await web).reply.data.count, 1);
  assert.ok((await web).at < 700);
  assert.equal((await share).reply.data.id, 355);
  assert.ok((await share).at < 5000);
  (await Promise.all(saves)).forEach(([game, shots, series], i) => {
    assert.equal(game.data.id, 300+i);
    assert.equal(shots.data.results[0]?.id, 300+i);
    assert.equal(series.data.results[0]?.id, 301+i);
  });
  // Two detail groups, three series groups, one search and one share.
  verify(7);
});

test('a refused metadata job cannot manufacture a missing game for an overlapping client', async t => {
  const { starts, advance, verify } = play(t);
  const batch = [601, 602, 603].map(id => request('games/metadata', { ids: String(id) }));
  const detail = request('games/603');
  const shots = request('games/603/screenshots');
  await advance(3000);
  assert.equal((await batch[2]).status, 503);
  assert.equal((await detail).data.id, 603);
  assert.equal((await shots).data.results[0]?.id, 603);
  assert.equal(starts.filter(s => s.body.includes('where id = 603;')).length, 1);
  assert.equal((await batch[0]).status, 200);
  assert.equal((await batch[1]).status, 200);
  verify(3);
});

test('optional endpoints cannot take all of the original detail and section slots', async t => {
  const { advance } = play(t);
  const optional = Array.from({ length: 25 }, (_, i) => request('games/' + (1100+i) + '/similar'));
  const overviews = Array.from({ length: 18 }, (_, i) => request('games/' + (1200+i) + '/overview'));
  const detail = request('games/1301');
  const joined = request('games/1217');
  const shots = request('games/1301/screenshots');
  const series = request('games/1301/game-series');
  const match = request('games/match', { title: 'Poster 1302' });
  const result = search('Original clients');
  await advance(9000);
  assert.equal((await result).data.count, 1);
  assert.equal((await detail).data.id, 1301);
  assert.equal((await joined).data.id, 1217);
  assert.equal((await shots).data.results[0]?.id, 1301);
  assert.equal((await series).data.results[0]?.id, 1302);
  assert.equal((await match).data.id, 1302);
  for (const replies of [await Promise.all(optional), await Promise.all(overviews)]) {
    assert.ok(replies.some(r => r.status === 200));
    assert.ok(replies.some(r => r.status === 503 && Number(r.headers['Retry-After']) >= 1));
  }
});

test('ten Mobile saves keep series even when every game needs the three-step provider lookup', async t => {
  const { advance, starts, verify } = play(t, { deepSeries: true });
  const saves = Array.from({ length: 10 }, (_, i) => {
    const path = 'games/' + (1400+i);
    return Promise.all([request(path), request(path + '/screenshots'), request(path + '/game-series')]);
  });
  await advance(55);
  const manual = search('Search during series resolution');
  await advance(9000);
  assert.equal((await manual).data.count, 1);
  (await Promise.all(saves)).forEach(([detail, shots, series], i) => {
    const id = 1400+i;
    assert.equal(detail.data.id, id);
    assert.equal(shots.data.results[0]?.id, id);
    assert.equal(series.data.results[0]?.id, id+1);
    assert.ok(starts.some(({ body }) =>
      body.includes('franchises = (' + (id+10) + ') | collections = (' + (id+20) + ')) & id != ' + id)));
  });
  // One detail group, three expansion groups, two relation groups,
  // ten per-game lookups and one manual search.
  verify(17);
});

test('twenty visible posters complete without sending a second search for an expired match', async t => {
  const { advance, starts, elapsed } = play(t);
  const posters = Array.from({ length: 20 }, async (_, i) => {
    const title = 'Poster ' + (1600+i);
    const match = await request('games/match', { title });
    if (!match.data.id) return;
    return (await request('games/' + match.data.id)).data.id;
  });
  await advance(55);
  const manual = search('Manual').then(reply => ({ at: elapsed(), count: reply.data.count }));
  await advance(16000);
  assert.equal((await manual).count, 1);
  assert.ok((await manual).at < 700);
  assert.deepEqual(await Promise.all(posters), Array.from({ length: 20 }, (_, i) => 1600+i));
  assert.ok(starts.length <= 41);
});

test('a continuing stream of posters cannot starve a game opened midway through the list', async t => {
  const { advance, elapsed, starts } = play(t);
  const match = id => request('games/match', { title: 'Poster ' + id });
  const posters = Array.from({ length: 20 }, (_, i) => match(1800+i));
  for (let i = 0; i < 10; i++) {
    await advance(310);
    posters.push(match(1820+i));
  }
  const opened = elapsed();
  const screen = request('games/1901').then(reply => ({ id: reply.data.id, ms: elapsed() - opened }));
  for (let i = 0; i < 23; i++) {
    await advance(310);
    posters.push(match(1830+i));
  }
  await advance(9000);
  await Promise.all(posters);
  assert.equal((await screen).id, 1901);
  assert.ok((await screen).ms < 4800);
  const times = starts.map(s => s.at);
  assert.ok(times.every((at, i) => !i || at - times[i-1] >= 310));
});

for (const emptyMatches of [false, true]) {
  test('twenty manual searches survive an untagged poster import, empty matches = ' + emptyMatches, async t => {
    const { advance, starts, verify } = play(t, { emptyMatches });
    const count = emptyMatches ? 10 : 20;
    const base = emptyMatches ? 2200 : 2100;
    const posters = Array.from({ length: count }, async (_, i) => {
      const title = 'Poster ' + (base+i);
      const match = await request('games/match', { title });
      const game = match.data.id ? match.data : (await search(title)).data.results[0];
      if (!game) return null;
      return (await request('games/' + game.id)).data.id;
    });
    await advance(55);
    const manual = Array.from({ length: 20 }, (_, i) => search('User ' + (base+i)));
    await advance(24000);
    const replies = await Promise.all(manual);
    assert.equal(replies.filter(r => r.data.count === 1 && !r.headers['X-Gamenote-Fallback']).length, 20);
    assert.deepEqual(await Promise.all(posters), Array.from({ length: count }, (_, i) => base+i));
    assert.ok(starts.length <= 20 + 3*count);
    verify();
  });
}
