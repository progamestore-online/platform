import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  creatorCommunityPosts,
  handleCommunity,
  influencaCommunityStatus,
  publishInfluencaPost,
  removeInfluencaPost,
} from '../src/community.ts';

const writer = 'test-writer-influenca-0000000000000';
const base = 'https://mcp.progamestore.online/v1/community/posts';
const drawing = {
  sourceId: '12345',
  topic: 'drawing',
  text: 'Window light',
  path: '/?drawing=12345',
};

function fixture() {
  const events = [];
  return {
    events,
    config: {
      writers: JSON.stringify({
        influenca: writer,
        'canvas-club': 'test-writer-canvas-club-0000000000',
      }),
      game: async (id) => (id === 'influenca' ? { name: 'Influenca', state: 'published' } : null),
      storage: {
        get: async (game, id) => {
          events.push([game, id]);
          return id === 'known' ? { game, sourceId: id, author: 'Public creator' } : null;
        },
        list: async (filter) => {
          events.push(filter);
          return { posts: [], next: null };
        },
        add: async (game, name, post) => {
          events.push([game, name, post]);
          return { id: 1 };
        },
        remove: async (game, id) => {
          events.push([game, id]);
        },
      },
    },
  };
}

test('exact lookup returns public creator and treats missing IDs as unavailable', async () => {
  const { config } = fixture();
  const found = await handleCommunity(new Request(`${base}?game=influenca&id=known`), config);
  assert.equal(found.status, 200);
  assert.equal((await found.json()).post.author, 'Public creator');
  assert.equal(
    (await handleCommunity(new Request(`${base}?game=influenca&id=missing`), config)).status,
    404,
  );
  assert.equal(
    (await handleCommunity(new Request(`${base}?game=influenca&id=bad%2Fid`), config)).status,
    404,
  );
});

test('child-mode reads fail closed without a trusted record-specific approval authority', async () => {
  const { config, events } = fixture();
  const page = await handleCommunity(new Request(`${base}?audience=child`), config);
  assert.deepEqual(await page.json(), { posts: [], next: null });
  const detail = await handleCommunity(
    new Request(`${base}?audience=child&game=influenca&id=known`),
    config,
  );
  assert.equal(detail.status, 404);
  assert.deepEqual(events, []);
});

test('MCP creator reader matches public name and source without treating it as identity', async () => {
  const { config } = fixture();
  config.storage.list = async () => ({
    posts: [
      { game: 'influenca', author: 'Avery', id: 1 },
      { game: 'influenca', author: 'Avery', id: 2 },
      { game: 'canvas-club', author: 'Avery', id: 3 },
    ],
    next: null,
  });
  assert.deepEqual(await creatorCommunityPosts(config, 'Avery', 'influenca', 1), [
    { game: 'influenca', author: 'Avery', id: 1 },
  ]);
  assert.deepEqual(await creatorCommunityPosts(config, 'Avery', 'influenca', 1, 'child'), []);
  await assert.rejects(creatorCommunityPosts(config, 'Avery', 'meme-garden'));
});

test('related feed requires an existing source post and excludes its source ID', async () => {
  const { config, events } = fixture();
  const response = await handleCommunity(
    new Request(`${base}?game=influenca&relatedTo=known&before=12`),
    config,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(events, [
    ['influenca', 'known'],
    { game: 'influenca', topic: undefined, before: 12, excludeSourceId: 'known' },
  ]);
  assert.equal(
    (await handleCommunity(new Request(`${base}?game=influenca&relatedTo=missing`), config)).status,
    404,
  );
});
const post = (game, body, token = writer) =>
  new Request(`${base}?game=${game}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('public readers can filter approved feed fields without a login', async () => {
  const { events, config } = fixture();
  const response = await handleCommunity(
    new Request(`${base}?topic=drawing&game=influenca&before=21`),
    config,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(events, [{ topic: 'drawing', game: 'influenca', before: 21 }]);
  assert.equal((await handleCommunity(new Request(`${base}?before=-3`), config)).status, 400);
});

test('writes enforce game-scoped credentials and source-relative links', async () => {
  const { events, config } = fixture();
  assert.equal(
    (await handleCommunity(post('influenca', drawing, `${writer}x`), config)).status,
    403,
  );
  assert.equal((await handleCommunity(post('canvas-club', drawing), config)).status, 403);
  assert.equal(
    (await handleCommunity(post('influenca', { ...drawing, path: '//offsite.example/' }), config))
      .status,
    400,
  );
  assert.equal(
    (
      await handleCommunity(
        post('canvas-club', drawing, 'test-writer-canvas-club-0000000000'),
        config,
      )
    ).status,
    403,
  );
  assert.equal((await handleCommunity(post('influenca', drawing), config)).status, 201);
  assert.deepEqual(events, [['influenca', 'Influenca', drawing]]);
  const deletion = new Request(`${base}?game=influenca&id=12345`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${writer}` },
  });
  assert.equal((await handleCommunity(deletion, config)).status, 200);
  assert.deepEqual(events.at(-1), ['influenca', '12345']);
});

test('Meme Garden cannot publish through the general free-text writer', async () => {
  const { events, config } = fixture();
  config.writers = JSON.stringify({ 'meme-garden': writer });
  config.game = async () => ({ name: 'Meme Garden', state: 'published' });
  assert.equal((await handleCommunity(post('meme-garden', drawing), config)).status, 403);
  assert.deepEqual(events, []);
});

test('the Influenca publisher fixes game identity and the exact public post URL', async () => {
  const { events, config } = fixture();
  const entry = {
    sourceId: '9f1319c1-ee3b-4487-81cb-a726dab77f22',
    topic: 'fashion',
    text: ' Window light ',
    author: ' Avery Bloom ',
    previewPath: '/media/example',
  };
  assert.deepEqual(await influencaCommunityStatus(config), { ok: true });
  assert.deepEqual(events, []);
  for (const invalid of [
    { ...entry, path: '/?post=another' },
    { ...entry, game: 'another' },
    { ...entry, sourceId: 'a&post=another' },
    { ...entry, previewPath: '//elsewhere.example/preview' },
    { ...entry, text: '' },
  ]) {
    assert.deepEqual(await publishInfluencaPost(invalid, config), { ok: false, retry: false });
  }
  assert.deepEqual(await removeInfluencaPost('/?post=another', config), {
    ok: false,
    retry: false,
  });
  assert.deepEqual(events, []);
  assert.deepEqual(await publishInfluencaPost(entry, config), { ok: true });
  assert.deepEqual(events, [
    [
      'influenca',
      'Influenca',
      {
        ...entry,
        text: 'Window light',
        author: 'Avery Bloom',
        path: `/?post=${entry.sourceId}`,
      },
    ],
  ]);
  assert.deepEqual(await removeInfluencaPost(entry.sourceId, config), { ok: true });
  assert.deepEqual(events.at(-1), ['influenca', entry.sourceId]);
  config.storage.add = async () => null;
  assert.deepEqual(
    await publishInfluencaPost(entry, config),
    { ok: true },
    'a tombstone is terminal',
  );
  assert.equal((await handleCommunity(post('influenca', drawing), config)).status, 409);
});

test('the Influenca binding status and writes honor registration and read-only mode', async () => {
  const { events, config } = fixture();
  const entry = { sourceId: 'valid-id', topic: 'fashion', text: 'Editorial look' };
  const readOnly = { ...config, disabled: true };
  assert.deepEqual(await influencaCommunityStatus(readOnly), { ok: false });
  assert.deepEqual(await publishInfluencaPost(entry, readOnly), { ok: false, retry: true });
  assert.deepEqual(await removeInfluencaPost(entry.sourceId, readOnly), { ok: false, retry: true });
  const unregistered = { ...config, game: async () => null };
  assert.deepEqual(await influencaCommunityStatus(unregistered), { ok: false });
  assert.deepEqual(await publishInfluencaPost(entry, unregistered), { ok: false, retry: false });
  assert.deepEqual(await removeInfluencaPost(entry.sourceId, unregistered), {
    ok: false,
    retry: false,
  });
  const registryError = {
    ...config,
    game: async () => {
      throw new Error('Unavailable');
    },
  };
  assert.deepEqual(await influencaCommunityStatus(registryError), { ok: false });
  assert.deepEqual(await publishInfluencaPost(entry, registryError), { ok: false, retry: true });
  config.storage.add = config.storage.remove = async () => {
    throw new Error('Unavailable');
  };
  assert.deepEqual(await publishInfluencaPost(entry, config), { ok: false, retry: true });
  assert.deepEqual(await removeInfluencaPost(entry.sourceId, config), { ok: false, retry: true });
  assert.deepEqual(events, []);
});
