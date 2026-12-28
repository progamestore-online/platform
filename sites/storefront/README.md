# progamestore-online/storefront

The catalog at https://progamestore.online — a curated marketplace for paid multiplayer browser games.

## What it is

Static site, no backend. `build.js` reads `registry.json` and templates the listing + per-game detail pages, then `dist/` deploys to Cloudflare Pages.

Vendored from `freegamestore-online/freegamestore` on 2026-05-20 and rebranded for the Pro tier (violet accent, subscription pricing, multiplayer-first copy).

## Develop

```bash
node build.js
# From the repository root: pnpm exec playwright install chromium && pnpm test
cd dist && python3 -m http.server 9876
# open http://localhost:9876
```

## Add a game

Edit `registry.json`. Each game declares:
- `id`, `name`, `category`, `icon`, `iconBg`, `description`
- `appUrl` (e.g. `https://chess.progamestore.online`)
- `repo` (e.g. `progamestore-online/chess`)
- `price`: `{ model, amountUsd, period, trialDays }`
- `features`: list of bullet points for the detail page

The marketing repository publishes the live site using the platform commit in its `platform-pin.json`.

## Layout

- `templates/index.html` + `templates/game-detail.html` — string-replaced by `build.js`
- `*.html` at root — static pages (about, pricing, guidelines, etc.)
- `style.css`, `theme.js`, `search.js`, `storefront.js` — copied to `dist/` as-is
- `registry.json` — source of truth for the catalog

## Differences from `freegamestore-online/freegamestore`

- Violet accent (`#9333ea`) instead of emerald
- "Premium web games" copy, subscription pricing model
- No quality dashboard yet (PGS doesn't have a scheduled auditor)
- No leaderboard pages (per-game leaderboards live in the games themselves)
- Catalogue search uses only the local registry


### Published inventory

After the MCP Worker is deployed, set `PGS_INVENTORY_URL` to its public
`https://mcp.progamestore.online/v1/published-games` endpoint and set
`PGS_INVENTORY_CACHE` to a writable file persisted between production builds.
The first configured build requires the endpoint to be available; later builds
use the last successful inventory if it is unreachable. Preserve the cache between
CI jobs and do not deploy a failed build. With no URL, builds remain offline and
use `registry.json`. Preview builds always remain offline. The marketing release
workflow must be updated to persist the cache and rebuild regularly before this
can update the live storefront automatically.
