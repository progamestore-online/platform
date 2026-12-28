# pgs/platform

The ProGameStore platform monorepo. Three published npm packages (`@progamestore/games`, `@progamestore/cli`, `@progamestore/compliance`) plus eventual private platform workers (admin, auth, rooms).

## Working notes

- **Vendored from FGS on 2026-05-20.** Mirrors `~/dev/stores/fgs/platform`'s shape: pnpm workspace, `packages/{games-sdk,pgs-cli,compliance}`, Biome lint, OIDC publish. Per the workspace-level `../CLAUDE.md` rule, divergences from FGS happen here, not as cross-store npm deps.
- **Packages:** `@progamestore/games`, `@progamestore/cli`, and `@progamestore/compliance` are published on npm.
- **CLI templates:** `pgs init` uses the `progamestore-online/template-turn-based`, `template-realtime`, and `template-3d-persistent` repositories.
- **Storefront:** `sites/storefront` in this monorepo, imported from legacy revision `31f6f907c2b5fae85e67b3f1937c0e4e258aa281`.
- **Admin, rooms:** Each gets its own repo when built (mirroring `freegamestore-online/{admin,auth,leaderboard}`).

## Dev

```bash
pnpm install
pnpm -r build
pnpm -r test
```

## Layered context

- `~/dev/stores/CLAUDE.md` — workspace-wide rules (no cross-store deps, repo-creation gated through admin/CLI, etc.).
- `~/dev/stores/PLATFORM-LAYOUT.md` — deep-dive on per-store conventions.
- `~/dev/stores/fgs/platform` — the reference shape this repo cloned from.
