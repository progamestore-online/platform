import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleCommunity } from '../src/community.ts';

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
