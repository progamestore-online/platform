const fs = require('node:fs');

function hasInvalidControl(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

// The cache path must persist between deployments; a transient CI directory is insufficient.
async function loadInventory(baseline, { url, cachePath, fetcher = fetch } = {}) {
  if (!url) return baseline;
  if (!cachePath) throw new Error('PGS_INVENTORY_CACHE must name a persistent last-good cache');
  let published;
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw new Error(`Inventory HTTP ${response.status}`);
    const data = await response.json();
    if (!data || !Array.isArray(data.games)) throw new Error('Invalid inventory');
    const seen = new Set();
    published = data.games
      .map((g) => {
        if (
          !g ||
          typeof g.id !== 'string' ||
          !/^[a-z0-9][a-z0-9-]{0,48}$/.test(g.id) ||
          typeof g.name !== 'string' ||
          !g.name.trim() ||
          g.name.length > 80 ||
          hasInvalidControl(g.name) ||
          (g.description != null &&
            (typeof g.description !== 'string' ||
              !g.description.trim() ||
              g.description.length > 500 ||
              hasInvalidControl(g.description))) ||
          (g.category != null &&
            (typeof g.category !== 'string' ||
              !g.category.trim() ||
              g.category.length > 80 ||
              hasInvalidControl(g.category))) ||
          seen.has(g.id)
        )
          throw new Error('Invalid inventory game');
        seen.add(g.id);
        return g;
      })
      .filter((g) => !['roblix', 'minecrast'].includes(g.id));
    const tmp = `${cachePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ games: published }));
    fs.renameSync(tmp, cachePath);
  } catch (error) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!Array.isArray(cached.games)) throw new Error('Invalid cache');
      published = cached.games;
      console.warn('Inventory unavailable; using last-good cache');
    } catch {
      throw new Error(`Inventory unavailable and no last-good cache: ${error.message}`);
    }
  }
  const existing = new Set(baseline.map((g) => g.id));
  return [
    ...baseline.filter((g) => !['roblix', 'minecrast'].includes(g.id)),
    ...published
      .filter((g) => !existing.has(g.id) && !['roblix', 'minecrast'].includes(g.id))
      .map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description || 'Play this game in your browser.',
        category: g.category || 'games',
        iconBg: '#9333ea',
        appUrl: `https://${g.id}.progamestore.online`,
        repo: `progamestore-online/${g.id}`,
        type: 'multiplayer',
      })),
  ];
}
module.exports = { loadInventory };
