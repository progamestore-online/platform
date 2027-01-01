import { renderCreationFiles } from './creation.js';
import type { Template } from './scaffold.js';

// Phase 1 draft only: intentionally not wired into existing creation paths.
// The caller, durable target registration and provider admission must be ready first.
export const trustedBuildPath = '.github/workflows/pgs-build.yml';
export const trustedBuildJobName = 'Build and test game';
export const trustedBuildRequiredSteps = [
  'Checkout exact source',
  'Set up pinned pnpm',
  'Set up Node',
  'Install frozen dependencies',
  'Typecheck',
  'Build',
  'Test',
  'Package reviewed Worker and assets',
  'Upload verified release bundle',
] as const;
export const trustedProofPath = 'pgs-release-proof.json';
export const trustedMainModule = 'worker.js';
const canonicalBuildWorkflow =
  [
    'name: PGS Game Build',
    '',
    'on:',
    '  push:',
    '    branches: [main]',
    '',
    'permissions:',
    '  contents: read',
    '',
    'concurrency:',
    '  group: pgs-game-build-${{ github.ref }}',
    '  cancel-in-progress: true',
    '',
    'jobs:',
    '  build:',
    '    name: Build and test game',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    steps:',
    '      - name: Checkout exact source',
    '        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
    '        with:',
    '          persist-credentials: false',
    '      - name: Set up pinned pnpm',
    '        uses: pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1',
    '        with:',
    '          version: 10.30.3',
    '      - name: Set up Node',
    '        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
    '        with:',
    '          node-version: 22',
    '      - name: Install frozen dependencies',
    '        run: pnpm install --frozen-lockfile --config.minimumReleaseAge=1440',
    '      - name: Typecheck',
    '        run: pnpm typecheck',
    '      - name: Build',
    '        run: pnpm build',
    '      - name: Test',
    '        run: pnpm test',
    '      - name: Package reviewed Worker and assets',
    '        env:',
    '          WRANGLER_SEND_METRICS: "false"',
    '        shell: bash',
    '        run: |',
    '          set -euo pipefail',
    '          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
    '          bundle="$RUNNER_TEMP/pgs-release-bundle"',
    '          mkdir -p "$bundle/modules" "$bundle/assets"',
    '          # Dry-run performs the Worker bundling without any provider credentials or write.',
    '          pnpm exec wrangler deploy --dry-run --outdir "$RUNNER_TEMP/pgs-worker"',
    '          cp "$RUNNER_TEMP/pgs-worker/worker.js" "$bundle/modules/worker.js"',
    '          cp -R web/dist/. "$bundle/assets/"',
    '          printf \'%s\\n\' "$GITHUB_SHA" > "$bundle/assets/pgs-build-id.txt"',
    '          # Dedicated proof is not a gameplay asset or an existing PWA manifest.',
    '          # Hash all actual compiled files, including the exact separate build ID.',
    '          python3 - "$bundle" "$GITHUB_SHA" <<\'PYTHON\'',
    '          import hashlib, json, pathlib, sys',
    '          root = pathlib.Path(sys.argv[1])',
    "          p = root / 'assets/pgs-release-proof.json'",
    '          assert not p.exists() and not p.is_symlink()',
    '          hashes = {f.relative_to(root).as_posix(): hashlib.sha256(f.read_bytes()).hexdigest()',
    "                    for f in sorted(root.rglob('*')) if f.is_file()}",
    "          p.write_text(json.dumps({'source_sha': sys.argv[2], 'sha256': hashes}, separators=(',', ':'), sort_keys=True) + '\\n')",
    '          PYTHON',
    '          # Platform cap: uncompressed files <=12MiB, <=5MiB/file, <=500 files.',
    '          # The publisher independently checks the actual GitHub ZIP (<=4MiB).',
    '          python3 - "$bundle" <<\'PY\'',
    '          import pathlib, re, sys, zipfile, tempfile',
    '          root = pathlib.Path(sys.argv[1])',
    "          paths = [p for p in root.rglob('*') if p.is_file()]",
    "          allowed = {'js','mjs','wasm','html','css','json','txt','map','svg','webp','png','jpg','jpeg','gif','ico','avif','woff','woff2','ttf','otf','glb','webmanifest'}",
    '          sizes = [p.stat().st_size for p in paths]',
    '          assert 0 < len(paths) <= 500 and sum(sizes) <= 12*1024*1024 and max(sizes) <= 5*1024*1024',
    '          for p in paths:',
    '              name = p.relative_to(root).as_posix()',
    "              assert re.fullmatch(r'(modules|assets)/[A-Za-z0-9_./-]{1,240}', name)",
    '              assert p.suffix[1:] in allowed and not p.is_symlink()',
    '          with tempfile.TemporaryFile() as f:',
    "              with zipfile.ZipFile(f, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:",
    '                  for p in paths: z.write(p, p.relative_to(root).as_posix())',
    "              print(f'{len(paths)} files, {sum(sizes)} expanded bytes, {f.tell()} sample ZIP bytes')",
    '              assert f.tell() <= 4*1024*1024',
    '          PY',
    '      - name: Upload verified release bundle',
    '        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02',
    '        with:',
    '          name: pgs-{{GAME_ID}}-release',
    '          path: ${{ runner.temp }}/pgs-release-bundle/',
    '          if-no-files-found: error',
    '          compression-level: 6',
    '          retention-days: 3',
  ].join('\n') + '\n';
const templates = {
  'template-realtime': { binding: 'ROOM', className: 'RoomDO' },
  'template-turn-based': { binding: 'GAME', className: 'GameDO' },
  'template-3d-persistent': { binding: 'WORLD', className: 'WorldDO' },
} as const;
export function renderTrustedBuildWorkflow(gameId: string): string {
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(gameId)) throw new Error('Invalid game ID');
  return canonicalBuildWorkflow.replaceAll('{{GAME_ID}}', gameId);
}

function buildContractTest(gameId: string, name: string, template: Template): string {
  const expected = templates[template];
  return `import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
const config=JSON.parse(readFileSync(resolve('../wrangler.jsonc'),'utf8'));
const manifest=JSON.parse(readFileSync(resolve('public/manifest.json'),'utf8'));
describe('trusted deployment contract',()=>{
 it('builds a standalone public game with real JavaScript assets and correct metadata',()=>{
  const html=readFileSync(resolve('dist/index.html'),'utf8');
  expect(html).toContain('id="root"');
  expect(readdirSync(resolve('dist/assets')).some(f=>f.endsWith('.js'))).toBe(true);
  expect(manifest.name).toBe(${JSON.stringify(name)});
  expect(JSON.parse(readFileSync(resolve('dist/manifest.json'),'utf8'))).toEqual(manifest);
 });
 it('declares only the reviewed Worker route, assets and one local Durable Object migration',()=>{
  expect(config.name).toBe(${JSON.stringify('pro' + gameId)});
  expect(config.main).toBe('src/worker.ts');
  expect(config.routes).toEqual([{pattern:${JSON.stringify(gameId + '.progamestore.online/*')},zone_name:'progamestore.online'}]);
  expect(config.assets).toEqual({directory:'./web/dist',binding:'ASSETS',not_found_handling:'single-page-application'});
  expect(config.durable_objects.bindings).toEqual([{name:${JSON.stringify(expected.binding)},class_name:${JSON.stringify(expected.className)}}]);
  expect(config.migrations).toEqual([{tag:'v1',new_sqlite_classes:[${JSON.stringify(expected.className)}]}]);
  expect(readFileSync(resolve('../src/worker.ts'),'utf8')).toContain(${JSON.stringify('export class ' + expected.className + ' extends DurableObject')});
 });
});\n`;
}
/** Reviewed build-only draft: keep exact frozen lock; never inject credentials or a release caller.
 * Not called by production until separately authorized durable admission is implemented. */
export function renderTrustedCreationDraft(
  source: Record<string, string>,
  id: string,
  name: string,
  template: Template,
): Record<string, string | null> {
  if (
    !source['pnpm-lock.yaml']?.startsWith('lockfileVersion:') ||
    !source['web/public/manifest.json']
  )
    throw new Error('Reviewed lockfile and manifest required');
  if (!Object.hasOwn(templates, template)) throw new Error('Unknown template');
  const files = renderCreationFiles(source, id, name, template);
  const manifest = JSON.parse(source['web/public/manifest.json']);
  manifest.name = name;
  manifest.short_name = name;
  files['web/public/manifest.json'] = JSON.stringify(manifest, null, 2) + '\n';
  const pkg = JSON.parse(files['web/package.json']!);
  pkg.scripts.test = 'vitest run';
  files['web/package.json'] = JSON.stringify(pkg, null, 2) + '\n';
  files['pnpm-lock.yaml'] = source['pnpm-lock.yaml'];
  files['.github/workflows/deploy.yml'] = null;
  files['.github/workflows/ci.yml'] = null;
  files[trustedBuildPath] = renderTrustedBuildWorkflow(id);
  files['web/tests/trusted-release-contract.test.ts'] = buildContractTest(id, name, template);
  // Existing template PWA tests used a placeholder name; update only the two known assertions.
  const pwa = source['web/tests/pwa.test.ts'];
  if (pwa !== undefined) {
    const escaped = name
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
      .replaceAll('{', '&#123;')
      .replaceAll('}', '&#125;');
    const oldName = "name: 'APPNAME', short_name: 'APPNAME'";
    const oldTitle = '\'<meta name="apple-mobile-web-app-title" content="APPNAME" />\'';
    const oldShell = '\'<GameShell gameName="APPNAME"\'';
    if (!pwa.includes(oldName) || (!pwa.includes(oldTitle) && !pwa.includes(oldShell)))
      throw new Error('Unreviewed template PWA test');
    files['web/tests/pwa.test.ts'] = pwa
      .replace(oldName, `name: ${JSON.stringify(name)}, short_name: ${JSON.stringify(name)}`)
      .replace(
        oldTitle,
        JSON.stringify(`<meta name="apple-mobile-web-app-title" content="${escaped}" />`),
      )
      .replace(oldShell, JSON.stringify(`<GameShell gameName="${escaped}"`));
  }
  return files;
}
