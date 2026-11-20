# ProGameStore brand

Kit version **2026-11-18**. Canonical source: [`serge-ivo/stores-workspace` `brand/`](https://github.com/serge-ivo/stores-workspace/tree/main/brand). This repo vendors the exact PGS export in [`brand/assets/`](assets/).

## Identity

- **Name:** ProGameStore. One PascalCase word, no spaces; `Game` is coloured with the accent.
- **Symbol:** the games gamepad, shared with FreeGameStore. Colour and the full name distinguish the two.
- **Wordmark:** Manrope 800, outlined in the SVGs so it does not depend on installed fonts.
- **Colours:** accent violet `#9333ea`; on dark surfaces `#c084fc`.
- **Typography:** Manrope for interface text, Fraunces for editorial headings.

## Assets

| File | Use |
|---|---|
| `favicon.svg` | Standalone rounded icon; browser favicon and header icon |
| `mark.svg` / `mark-mono.svg` | Transparent symbol, in colour or `currentColor` |
| `wordmark-light.svg` / `wordmark-dark.svg` | Complete outlined wordmark for the matching surface |
| `icon-{16,32,48,64,128,180,192,512}.png` | Raster icons; 192 and 512 are the PWA manifest icons |
| `apple-touch-icon.png` | iOS home-screen icon |
| `og-image.svg` / `og-image.png` | 1200×630 platform share card |
| `brand.json` | Kit version and colour/identity provenance |

## Usage rules

- In a header, use a 28–40px icon with the accessible full name.
- A decorative image beside the name takes `alt=""`. A symbol-only link needs the full name as its accessible label.
- `icon-192.png` and `icon-512.png` are opaque, full-bleed and maskable. Do not use them as a square header badge.
- Never redraw, abbreviate or space the name.
- Individual games keep their own names, icons and art. The platform symbol does not replace them.

## Where it ships

Asset and manifest icon URLs carry `?v=2026-11-18`.

- **[`progamestore-online/marketing`](https://github.com/progamestore-online/marketing)**, the live coming-soon site at progamestore.online. Served copies at the repo root: `favicon.svg`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, `og-image.png`. Full export in `brand/assets/`. Fonts in `fonts/`.
- **[`progamestore-online/storefront`](https://github.com/progamestore-online/storefront)**, the catalogue. The same root files, `brand/assets/` and `fonts/`. Its deployment is gated; see below.

## Store-specific notes

- **Marketing owns production.** Its public-asset allowlist publishes the served brand files and fonts; repository docs and kit sources are not deployed.
- **The catalogue is dormant.** Pushes to `storefront` validate and build only. Replacing the marketing site takes a manual workflow dispatch with `launch_catalogue=true`, which is outside branding maintenance.
- **Fonts are self-hosted** in each site's `fonts/`, with their licence files.
- **Themes:** preserve the existing automatic light/dark behaviour and the storefront's explicit theme choice.

## Updating

1. Change the master in the workspace kit and regenerate it there.
2. Copy the new export to `brand/assets/` here and to the surfaces listed above.
3. Bump the `?v=` parameter on every asset and manifest icon URL.
4. Run `python3 brand/check-copies.py` in the workspace.
5. Land each repo through its normal main-branch workflow.
