import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicInventory } from '../src/public-inventory.ts';

test('public inventory returns the published shape without authentication and fails closed', async () => {
  const request = new Request('https://mcp.progamestore.online/v1/published-games');
  const response = await publicInventory(request, {
    listPublishedGames: async () => [
      { id: 'new', name: 'New', description: 'Fun', category: 'arcade' },
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    games: [{ id: 'new', name: 'New', description: 'Fun', category: 'arcade' }],
  });
  assert.equal(
    (
      await publicInventory(request, {
        listPublishedGames: async () => {
          throw Error();
        },
      })
    ).status,
    503,
  );
});
