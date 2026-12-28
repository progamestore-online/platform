import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { renderCreationFiles } = await import('../src/creation.ts');

const source = {
  'package.json': JSON.stringify({
    name: 'APPNAME',
    scripts: { build: 'pnpm --filter @APPNAME/web build' },
    devDependencies: { typescript: '^5' },
  }),
  'web/package.json': JSON.stringify({ name: '@APPNAME/web', scripts: { test: 'vitest run' } }),
  'web/index.html': '<title>APPNAME</title>',
  'web/src/App.tsx': `const gameId = 'APPNAME';\nconst app = <><GameTopbar title="APPNAME"/><h1>APPNAME</h1></>;`,
  'CLAUDE.md': '# APPNAME\n`APPNAME.progamestore.online`',
  LICENSE: 'Copyright APPNAME',
};

test('renders all templates, placeholders and safe display names in a single set of changes', () => {
  for (const [template, room] of [
    ['template-realtime', 'RoomDO'],
    ['template-turn-based', 'GameDO'],
    ['template-3d-persistent', 'WorldDO'],
  ]) {
    const files = renderCreationFiles(source, 'my-game', '<"{&} >', template);
    const root = JSON.parse(files['package.json']);
    const web = JSON.parse(files['web/package.json']);
    assert.equal(root.name, 'my-game');
    assert.equal(root.scripts.build, 'pnpm --filter @my-game/web build');
    assert.deepEqual(root.devDependencies, { typescript: '^5', wrangler: '4.94.0' });
    assert.equal(web.name, '@my-game/web');
    assert.equal(web.scripts.test, 'vitest run --passWithNoTests');
    assert.equal(files['web/index.html'], '<title>&lt;&quot;&#123;&amp;&#125; &gt;</title>');
    assert.match(files['web/src/App.tsx'], /gameId = "my-game"/);
    assert.match(files['web/src/App.tsx'], /title="&lt;&quot;&#123;&amp;&#125; &gt;"/);
    assert.equal(files['CLAUDE.md'], '# <"{&} >\n`my-game.progamestore.online`');
    assert.equal(files.LICENSE, 'Copyright <"{&} >');
    assert.equal(files['.github/workflows/ci.yml'], null);
    assert.match(files['.github/workflows/deploy.yml'], /pnpm install --no-frozen-lockfile/);
    assert.equal(JSON.parse(files['wrangler.jsonc']).durable_objects.bindings[0].class_name, room);
    assert.ok(!Object.values(files).some((value) => value?.includes('APPNAME')));
  }
});

test('refuses missing template files and invalid scaffold parameters', () => {
  assert.throws(
    () => renderCreationFiles({}, 'my-game', 'Name', 'template-realtime'),
    /Missing template file/,
  );
  assert.throws(
    () => renderCreationFiles(source, '../game', 'Name', 'template-realtime'),
    /Invalid game ID/,
  );
  assert.throws(() => renderCreationFiles(source, 'my-game', 'Name', 'other'), /Unknown template/);
});

// Step B proof, 2026-12-29: the three public templates at 3307143, 1a265a9,
// and b599b98 respectively were rendered outside this repository; pnpm install
// --no-frozen-lockfile, pnpm build, and pnpm test passed for each. Wrangler was
// not invoked, as directed by issue #25's later decision comment.
test('rendered template changes can be applied to a temporary tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pgs-render-'));
  try {
    for (const [template, binding] of [
      ['template-realtime', 'RoomDO'],
      ['template-turn-based', 'GameDO'],
      ['template-3d-persistent', 'WorldDO'],
    ]) {
      const folder = join(root, template);
      const ci = join(folder, '.github/workflows/ci.yml');
      await mkdir(dirname(ci), { recursive: true });
      await writeFile(ci, 'old workflow');
      const files = renderCreationFiles(source, 'proof-game', 'Proof Game', template);
      for (const [path, content] of Object.entries(files)) {
        const target = join(folder, path);
        if (content === null) await rm(target, { force: true });
        else {
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, content);
        }
      }
      const config = JSON.parse(await readFile(join(folder, 'wrangler.jsonc'), 'utf8'));
      assert.equal(config.durable_objects.bindings[0].class_name, binding);
      assert.equal(config.routes[0].pattern, 'proof-game.progamestore.online/*');
      const deploy = await readFile(join(folder, '.github/workflows/deploy.yml'), 'utf8');
      assert.match(deploy, /pnpm install --no-frozen-lockfile/);
      assert.match(deploy, /timeout 120s/);
      await assert.rejects(readFile(ci), { code: 'ENOENT' });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
