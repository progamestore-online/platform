// Original work for progamestore-online/platform.

const rooms = {
  'template-realtime': { binding: 'ROOM', className: 'RoomDO' },
  'template-turn-based': { binding: 'GAME', className: 'GameDO' },
  'template-3d-persistent': { binding: 'WORLD', className: 'WorldDO' },
} as const;

export type Template = keyof typeof rooms;

/** Substitute only validated values into fixed scaffold files. */
export function renderScaffold(source: string, gameId: string, template: Template): string {
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(gameId)) {
    throw new Error('Invalid game ID');
  }
  if (!Object.hasOwn(rooms, template)) throw new Error('Unknown template');
  const room = rooms[template];
  return source
    .replaceAll('{{GAME_ID}}', gameId)
    .replaceAll('{{BINDING_NAME}}', room.binding)
    .replaceAll('{{CLASS_NAME}}', room.className);
}

// Embedded from the fixed scaffold files; kept in sync by scaffold tests.
export const scaffoldFiles = {
  'wrangler.jsonc':
    '{\n  "name": "pro{{GAME_ID}}",\n  "main": "src/worker.ts",\n  "compatibility_date": "2026-05-01",\n  "assets": {\n    "directory": "./web/dist",\n    "binding": "ASSETS",\n    "not_found_handling": "single-page-application"\n  },\n  "durable_objects": {\n    "bindings": [{ "name": "{{BINDING_NAME}}", "class_name": "{{CLASS_NAME}}" }]\n  },\n  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["{{CLASS_NAME}}"] }],\n  "routes": [{ "pattern": "{{GAME_ID}}.progamestore.online/*", "zone_name": "progamestore.online" }]\n}\n',
  '.github/workflows/deploy.yml':
    '# Adapted from https://github.com/progamestore-online/chess/blob/368e8236e0c73a8f6e68f31ad151dfb17f04bc1a/.github/workflows/deploy.yml\nname: Deploy\n\non:\n  push:\n    branches: [main]\n  workflow_dispatch:\n\npermissions:\n  contents: read\n\nconcurrency:\n  group: deploy-pro{{GAME_ID}}\n  cancel-in-progress: true\n\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: pnpm/action-setup@v4\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n      - run: pnpm install --no-frozen-lockfile\n      - run: pnpm build\n      - run: pnpm test\n      - run: printf "%s" "$GITHUB_SHA" > web/dist/pgs-build-id.txt\n      - name: Deploy Worker\n        run: pnpm exec wrangler deploy\n        env:\n          CLOUDFLARE_API_TOKEN: \u0024{{ secrets.CLOUDFLARE_API_TOKEN }}\n          CLOUDFLARE_ACCOUNT_ID: \u0024{{ secrets.CLOUDFLARE_ACCOUNT_ID }}\n      - name: Smoke test\n        run: |\n          timeout 120s bash -c \'\n            while true; do\n              code=$(curl -sS --max-time 5 -o /dev/null -w "%{http_code}" https://{{GAME_ID}}.progamestore.online/ || true)\n              build=$(curl -fsS --max-time 5 -H "Cache-Control: no-cache" "https://{{GAME_ID}}.progamestore.online/pgs-build-id.txt?sha=$GITHUB_SHA" || true)\n              if [ "$code" = "200" ] && [ "$build" = "$GITHUB_SHA" ]; then exit 0; fi\n              sleep 5\n            done\n          \'\n',
} as const;
