const test = require('node:test');
const assert = require('node:assert/strict');
const igdb = require('../api/lib/igdb');
const request = require('./request');

test('an unrelated row cannot confirm absence or poison the next batch', async t => {
  const post = t.mock.method(igdb, 'post', async () => [{ id: 15 }]);
  assert.equal((await request('games/batch', { ids: '12' })).status, 502);
  post.mock.mockImplementation(async () => [{ id: 12 }]);
  assert.equal((await request('games/batch', { ids: '12' })).data.count, 1);
});

test('detail expansions without image IDs cannot populate a gallery', async t => {
  const post = t.mock.method(igdb, 'post', async () =>
    [{ id: 15, name: 'Test', screenshots: [{ image_id: 'img' }] }]);
  await request('games/15');
  post.mock.mockImplementation(async () => [{ id: 15, screenshots: [{ id: 9, image_id: 'valid' }] }]);
  assert.equal((await request('games/15/screenshots')).data.results[0].id, 9);
  assert.equal(post.mock.callCount(), 2);
});
