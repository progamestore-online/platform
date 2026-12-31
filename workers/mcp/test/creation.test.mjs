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

const { creationStatus } = await import('../src/creation.ts');
test('creation status reports steps and earliest release while refusing other users', async () => {
  const record = {
    creationId: 'c',
    gameId: 'my-game',
    ownerId: 'owner',
    state: 'failed',
    reserveStep: 'done',
    repoStep: 'already',
    scaffoldStep: 'failed',
    ownerStep: 'pending',
    error: 'failed',
  };
  const store = { getCreation: async () => record };
  const fake = async (url) =>
    url.includes('api.github.com')
      ? Response.json({
          workflow_runs: [
            {
              status: 'completed',
              conclusion: 'success',
              html_url: 'https://example.com/later',
              created_at: '2026-02-01T00:00:00Z',
            },
            {
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://example.com/first',
              created_at: '2026-01-01T00:00:00Z',
            },
          ],
        })
      : new Response(null, { status: 523 });
  const status = await creationStatus(store, 'c', 'owner', 'token', fake);
  assert.deepEqual(status.steps, {
    reserve: '+',
    repository: '~',
    scaffold: '-',
    owner: 'unknown',
  });
  assert.deepEqual(status.firstRelease, {
    status: 'completed',
    conclusion: 'failure',
    url: 'https://example.com/first',
  });
  assert.equal(status.address, 'not answering');
  await assert.rejects(creationStatus(store, 'c', 'other', 'token', fake), /Unknown creation/);
});

test('creation status does not turn unreadable external state into success', async () => {
  const store = {
    getCreation: async () => ({
      creationId: 'c',
      gameId: 'my-game',
      ownerId: 'owner',
      state: 'running',
      reserveStep: 'done',
      repoStep: 'pending',
      scaffoldStep: 'pending',
      ownerStep: 'pending',
      error: null,
    }),
  };
  const status = await creationStatus(store, 'c', 'owner', 'token', async () => {
    throw Error('offline');
  });
  assert.equal(status.address, 'unknown');
  assert.equal(status.firstRelease, 'unknown');
});

const { runCreation } = await import('../src/creation.ts');
function freshProgress() {
  return {
    creationId: 'c',
    gameId: 'my-game',
    name: 'Name',
    template: 'template-realtime',
    ownerId: 'owner',
    state: 'running',
    reserveStep: 'done',
    repoStep: 'pending',
    scaffoldStep: 'pending',
    ownerStep: 'pending',
    repoId: null,
    error: null,
  };
}
test('creation retries each failed step and retains checkpoints', async () => {
  for (const failure of ['findRepository', 'createRepository', 'ensureScaffold', 'ensureOwner']) {
    let fail = true;
    let existing = null;
    const saved = [];
    const record = freshProgress();
    const ops = {
      save: async (r) => saved.push(structuredClone(r)),
      findRepository: async () => {
        if (fail && failure === 'findRepository') throw Error('unreadable');
        return existing;
      },
      createRepository: async () => {
        if (fail && failure === 'createRepository') throw Error('create failed');
        existing = { id: 123, description: 'PGS creation c' };
        return existing;
      },
      ensureScaffold: async () => {
        if (fail && failure === 'ensureScaffold') throw Error('scaffold failed');
        return 'done';
      },
      ensureOwner: async () => {
        if (fail && failure === 'ensureOwner') throw Error('owner failed');
        return 'done';
      },
    };
    await runCreation(record, ops);
    assert.equal(record.state, 'failed');
    assert.ok(saved.length);
    fail = false;
    record.state = 'running';
    await runCreation(record, ops);
    assert.equal(record.state, 'complete');
    assert.equal(record.repoId, 123);
    assert.equal(record.scaffoldStep, 'done');
    assert.equal(record.ownerStep, 'done');
  }
});

test('lost create response is recoverable by marker, other repositories are untouched', async () => {
  const record = freshProgress();
  let repo = null;
  let writes = 0;
  const ops = {
    save: async () => {},
    findRepository: async () => repo,
    createRepository: async () => {
      repo = { id: 123, description: 'PGS creation c' };
      throw Error('lost response');
    },
    ensureScaffold: async () => {
      writes++;
      return 'done';
    },
    ensureOwner: async () => {
      writes++;
      return 'done';
    },
  };
  await runCreation(record, ops);
  assert.equal(record.state, 'failed');
  record.state = 'running';
  await runCreation(record, ops);
  assert.equal(record.repoStep, 'already');
  assert.equal(record.state, 'complete');
  const foreign = freshProgress();
  repo = { id: 456, description: 'unrelated' };
  writes = 0;
  await runCreation(foreign, ops);
  assert.equal(foreign.state, 'failed');
  assert.equal(writes, 0);
});

test('replacement preserves dollar sequences in names', () => {
  const files = renderCreationFiles(source, 'my-game', "$& $` $' $$", 'template-realtime');
  assert.equal(files.LICENSE, "Copyright $& $` $' $$");
  assert.equal(files['web/index.html'], '<title>$&amp; $` $&#39; $$</title>');
});

test('repository initialization retries conflicts against the same repository', async () => {
  const { retryRepositoryInitialization } = await import('../src/creation.ts');
  let attempts = 0;
  let checks = 0;
  const delays = [];
  const result = await retryRepositoryInitialization(
    123,
    async () => {
      checks++;
      return { id: 123 };
    },
    async () => {
      if (++attempts < 3) throw Error('GitHub request failed (409)');
      return 'ready';
    },
    async (ms) => delays.push(ms),
  );
  assert.equal(result, 'ready');
  assert.equal(checks, 3);
  assert.deepEqual(delays, [2000, 4000]);
  await assert.rejects(
    retryRepositoryInitialization(
      123,
      async () => ({ id: 123 }),
      async () => {
        throw Error('GitHub request failed (409)');
      },
      async () => {},
    ),
    /after 5 attempts.*409/,
  );
});
