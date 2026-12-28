import assert from 'node:assert/strict';
import { register } from 'node:module';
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
