import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const {
  renderTrustedBuildWorkflow,
  renderTrustedCreationDraft,
  trustedBuildPath,
  trustedBuildRequiredSteps,
  trustedBuildJobName,
  trustedProofPath,
  trustedMainModule,
} = await import('../src/trusted-build-scaffold.ts');
const source = {
  'package.json': '{"name":"APPNAME","devDependencies":{"wrangler":"4.94.0"}}',
  'web/package.json': '{"name":"@APPNAME/web","scripts":{"test":"vitest run"}}',
  'web/index.html':
    '<meta name="apple-mobile-web-app-title" content="APPNAME" /><div id="root"></div>',
  'web/src/App.tsx': '<GameShell gameName="APPNAME"/>',
  'CLAUDE.md': 'APPNAME.progamestore.online',
  LICENSE: 'APPNAME',
  'pnpm-lock.yaml': 'lockfileVersion: 9.0\nimporters:\n  .: {}\n',
  'web/public/manifest.json': '{"name":"APPNAME","short_name":"APPNAME","start_url":"/"}',
  'web/tests/pwa.test.ts':
    "expect(manifest).toMatchObject({ name: 'APPNAME', short_name: 'APPNAME' }); expect(html).toContain('<meta name=\"apple-mobile-web-app-title\" content=\"APPNAME\" />');",
};

test('trusted build-only draft grants only contents read and emits exact reviewed artifact contract', () => {
  const workflow = renderTrustedBuildWorkflow('new-game');
  assert.ok(workflow.includes('name: PGS Game Build'));
  assert.ok(workflow.includes(`name: ${trustedBuildJobName}`));
  for (const step of trustedBuildRequiredSteps) assert.ok(workflow.includes(`name: ${step}`));
  assert.ok(workflow.includes('pnpm install --frozen-lockfile --config.minimumReleaseAge=1440'));
  assert.ok(workflow.includes('pnpm exec wrangler deploy --dry-run'));
  assert.ok(workflow.includes(`assets/${trustedProofPath}`));
  assert.ok(workflow.includes(`modules/${trustedMainModule}`));
  assert.ok(workflow.includes('name: pgs-new-game-release'));
  assert.ok(workflow.includes('permissions:\n  contents: read'));
  assert.ok(
    !/id-token:|secrets\.|CLOUDFLARE_API_TOKEN|workflow_run|workflow_call|uses: progamestore-online/.test(
      workflow,
    ),
  );
  assert.throws(() => renderTrustedBuildWorkflow('other/../secret'));
});

test('all template drafts remove legacy direct jobs, retain exact frozen lock and generate real release checks', () => {
  for (const [template, binding, cls] of [
    ['template-realtime', 'ROOM', 'RoomDO'],
    ['template-turn-based', 'GAME', 'GameDO'],
    ['template-3d-persistent', 'WORLD', 'WorldDO'],
  ]) {
    const files = renderTrustedCreationDraft(source, 'new-game', 'New & Game', template);
    assert.equal(files['.github/workflows/deploy.yml'], null);
    assert.equal(files['.github/workflows/ci.yml'], null);
    assert.equal(files[trustedBuildPath], renderTrustedBuildWorkflow('new-game'));
    assert.equal(files['pnpm-lock.yaml'], source['pnpm-lock.yaml']);
    assert.equal(JSON.parse(files['package.json']).devDependencies.wrangler, '4.94.0');
    assert.equal(JSON.parse(files['web/package.json']).scripts.test, 'vitest run');
    const c = JSON.parse(files['wrangler.jsonc']);
    assert.deepEqual(c.durable_objects.bindings, [{ name: binding, class_name: cls }]);
    assert.deepEqual(c.migrations, [{ tag: 'v1', new_sqlite_classes: [cls] }]);
    assert.equal(c.routes[0].pattern, 'new-game.progamestore.online/*');
    assert.equal(JSON.parse(files['web/public/manifest.json']).name, 'New & Game');
    assert.ok(files['web/tests/pwa.test.ts'].includes('New &amp; Game'));
    assert.ok(files['web/tests/trusted-release-contract.test.ts'].includes(cls));
    assert.equal(
      Object.keys(files).filter((p) => p.startsWith('.github/workflows/') && files[p] !== null)
        .length,
      1,
    );
  }
  assert.throws(
    () =>
      renderTrustedCreationDraft(
        { ...source, 'pnpm-lock.yaml': '' },
        'new-game',
        'New',
        'template-realtime',
      ),
    /lockfile/,
  );
  assert.throws(
    () =>
      renderTrustedCreationDraft(
        { ...source, 'web/tests/pwa.test.ts': 'unreviewed' },
        'new-game',
        'New',
        'template-realtime',
      ),
    /Unreviewed/,
  );
});
