const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadInventory } = require('./inventory.cjs');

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
