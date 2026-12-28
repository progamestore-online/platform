const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadInventory } = require('./inventory.cjs');

test('inventory rejects control characters in every text field', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgs-inventory-'));
  try {
    const options = { url: 'https://example.test/games', cachePath: path.join(dir, 'cache.json') };
    for (const field of ['name', 'description', 'category']) {
      for (const code of [...Array(32).keys(), 127]) {
        const game = { id: 'new', name: 'New', description: 'Fun', category: 'arcade' };
        game[field] = `before${String.fromCharCode(code)}after`;
        await assert.rejects(
          loadInventory([], { ...options, fetcher: async () => Response.json({ games: [game] }) }),
          /Invalid inventory game/,
          `${field} must reject character ${code}`,
        );
        assert.equal(fs.existsSync(options.cachePath), false);
      }
    }
    const game = { id: 'new', name: 'A B', description: 'C\u0080D', category: 'arcade' };
    const result = await loadInventory([], {
      ...options,
      fetcher: async () => Response.json({ games: [game] }),
    });
    assert.equal(result[0].description, game.description);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inventory refresh adds published games and retains last-good inventory on outage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgs-inventory-'));
  try {
    const options = { url: 'https://example.test/games', cachePath: path.join(dir, 'cache.json') };
    const baseline = [{ id: 'chess' }];
    const fresh = await loadInventory(baseline, {
      ...options,
      fetcher: async () =>
        Response.json({
          games: [
            { id: 'new', name: 'New', description: 'Fun', category: 'arcade' },
            { id: 'minecrast', name: 'Minecrast' },
          ],
        }),
    });
    assert.deepEqual(
      fresh.map((g) => g.id),
      ['chess', 'new'],
    );
    const stale = await loadInventory(baseline, {
      ...options,
      fetcher: async () => {
        throw Error('offline');
      },
    });
    assert.deepEqual(stale, fresh);
    fs.unlinkSync(options.cachePath);
    await assert.rejects(
      loadInventory(baseline, {
        ...options,
        fetcher: async () => {
          throw Error('offline');
        },
      }),
      /no last-good cache/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
