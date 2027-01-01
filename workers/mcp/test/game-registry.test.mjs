import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(s,c,n){
  if(s === 'cloudflare:workers') return {url:'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit:true};
  return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c);
}`)}`,
);
const { GameRegistry } = await import('../src/game-registry.ts');

function registry(env = {}) {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query, ...args) {
      return { toArray: () => db.prepare(query).all(...args) };
    },
  };
  // SQL executes immediately in Durable Objects, including schema statements.
  const eager = {
    exec(query, ...args) {
      const rows = sql.exec(query, ...args).toArray();
      return { toArray: () => rows };
    },
  };
  const alarms = [];
  return {
    store: new GameRegistry(
      {
        storage: {
          sql: eager,
          setAlarm: async (when) => alarms.push(when),
          transactionSync: (fn) => {
            db.exec('BEGIN');
            try {
              const result = fn();
              db.exec('COMMIT');
              return result;
            } catch (error) {
              db.exec('ROLLBACK');
              throw error;
            }
          },
        },
      },
      env,
    ),
    db,
    alarms,
  };
}
const input = {
  gameId: 'new-game',
  name: 'New game',
  template: 'template-realtime',
  ownerId: 'owner',
};

test('reservation stores a random creation id and all step state', async () => {
  const { store } = registry();
  const first = await store.reserveCreation(input);
  assert.match(first.creationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    { ...first },
    {
      creationId: first.creationId,
      gameId: input.gameId,
      name: input.name,
      template: input.template,
      description: null,
      category: null,
      ownerId: input.ownerId,
      state: 'running',
      reserveStep: 'done',
      repoStep: 'pending',
      scaffoldStep: 'pending',
      ownerStep: 'pending',
      repoId: null,
      error: null,
    },
  );
  assert.deepEqual({ ...(await store.getCreation(first.creationId)) }, { ...first });
  assert.equal(await store.getCreation('unknown'), null);
  const second = await store.reserveCreation({ ...input, gameId: 'another-game' });
  assert.notEqual(first.creationId, second.creationId);
});

test('concurrent reservations have one winner; existing games and other owners are refused', async () => {
  const { store, db } = registry();
  const attempts = await Promise.allSettled([
    store.reserveCreation(input),
    store.reserveCreation({ ...input, gameId: 'NEW-GAME' }),
  ]);
  assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter((x) => x.status === 'rejected').length, 1);
  await assert.rejects(store.reserveCreation({ ...input, ownerId: 'other' }), /reserved/);
  db.prepare(
    "INSERT INTO games(id, name, repo, state) VALUES ('existing', 'Existing', 'repo', 'ready')",
  ).run();
  await assert.rejects(store.reserveCreation({ ...input, gameId: 'EXISTING' }), /recorded/);
});

test('only the same owner can resume a failed creation without losing progress', async () => {
  const { store, db } = registry();
  const record = await store.reserveCreation(input);
  await store.updateCreation(record.creationId, {
    state: 'failed',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'failed',
    ownerStep: 'pending',
    repoId: 123,
    error: 'failed',
  });
  await assert.rejects(store.reserveCreation({ ...input, ownerId: 'other' }), /reserved/);
  db.prepare(
    "INSERT INTO games(id, name, repo, owner_id, state) VALUES ('new-game', 'New', 'progamestore-online/new-game', 'owner', 'ready')",
  ).run();
  const resumed = await store.reserveCreation({
    ...input,
    name: 'different',
    template: 'different',
  });
  assert.equal(resumed.creationId, record.creationId);
  assert.equal(resumed.name, input.name);
  assert.equal(resumed.template, input.template);
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.repoId, 123);
  assert.equal(resumed.scaffoldStep, 'failed');
  assert.equal(resumed.error, null);
  await assert.rejects(store.reserveCreation(input), /reserved/);
  await assert.rejects(
    store.updateCreation('missing', { ...resumed, state: 'failed' }),
    /Unknown creation/,
  );
});

test('live tool schedules one reservation, audits it, and alarm completes using fake GitHub', async () => {
  const { createGame } = await import('../src/tools/create-game.ts');
  const { audited } = await import('../src/tools/audit.ts');
  const { store, alarms } = registry();
  const original = globalThis.fetch;
  const game = {
    id: 'new-game',
    name: 'New game',
    description: 'Description',
    category: 'arcade',
    template: 'template-realtime',
    dry_run: false,
    confirm: true,
  };
  let repository = null;
  let committed = false;
  let commitMessage = '';
  let created = 0;
  const source = {
    'package.json': JSON.stringify({
      name: 'APPNAME',
      scripts: { build: 'pnpm --filter @APPNAME/web build' },
    }),
    'web/package.json': JSON.stringify({ name: '@APPNAME/web', scripts: { test: 'vitest run' } }),
    'web/index.html': '<title>APPNAME</title>',
    'web/src/App.tsx': "const gameId = 'APPNAME'; const title = <h1>APPNAME</h1>;",
    'CLAUDE.md': '# APPNAME',
    LICENSE: 'Copyright APPNAME',
  };
  globalThis.fetch = async (url, options = {}) => {
    if (!url.startsWith('https://api.github.com/')) return new Response(null, { status: 523 });
    const path = url.slice('https://api.github.com/'.length);
    const method = options.method || 'GET';
    if (path.startsWith('orgs/progamestore-online/repos?'))
      return Response.json(repository ? [{ name: 'new-game' }] : []);
    if (path === 'repos/progamestore-online/template-realtime/generate') {
      created++;
      const body = JSON.parse(options.body);
      repository = {
        id: 123,
        full_name: 'progamestore-online/new-game',
        description: body.description,
      };
      return Response.json(repository);
    }
    if (path === 'repos/progamestore-online/new-game') return Response.json(repository);
    if (path.includes('/commits?sha=main'))
      return Response.json(committed ? [{ commit: { message: commitMessage } }] : []);
    if (path.endsWith('/git/trees/HEAD?recursive=1'))
      return Response.json({
        tree: [...Object.keys(source), '.github/workflows/ci.yml'].map((path) => ({
          path,
          type: 'blob',
          mode: '100644',
        })),
      });
    if (path.includes('/contents/')) {
      const name = path.split('/contents/')[1].split('/').map(decodeURIComponent).join('/');
      const bytes = Buffer.from(source[name]);
      return Response.json({
        type: 'file',
        encoding: 'base64',
        content: bytes.toString('base64'),
        size: bytes.length,
      });
    }
    if (path.endsWith('/git/blobs')) return Response.json({ sha: 'blob' });
    if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: 'parent' } });
    if (path.endsWith('/git/commits/parent')) return Response.json({ tree: { sha: 'base' } });
    if (path.endsWith('/git/trees') && method === 'POST') return Response.json({ sha: 'tree' });
    if (path.endsWith('/git/commits') && method === 'POST') {
      commitMessage = JSON.parse(options.body).message;
      return Response.json({ sha: 'commit' });
    }
    if (path.endsWith('/git/refs/heads/main')) {
      committed = true;
      throw new Error('lost branch update response');
    }
    throw Error(`Unexpected fake request ${method} ${path}`);
  };
  try {
    await assert.rejects(
      createGame({ ...game, confirm: false }, 'owner', 'owner', store, 'token'),
      /Confirmation/,
    );
    await assert.rejects(createGame(game, 'other', 'owner', store, 'token'), /not enabled/);
    await assert.rejects(
      createGame(game, 'owner', 'owner', store, 'token', globalThis.fetch, '1'),
      /read-only/,
    );
    const result = await audited(store, 'owner', 'create_game', () =>
      createGame(game, 'owner', 'owner', store, 'token'),
    );
    assert.equal(result.dry_run, false);
    assert.ok(alarms.length);
    await assert.rejects(createGame(game, 'owner', 'owner', store, 'token'), /reserved/);
    store.env = { GITHUB_TOKEN: 'fake' };
    await store.alarm();
    assert.equal((await store.getCreation(result.creation_id)).state, 'failed');
    const resumed = await createGame(game, 'owner', 'owner', store, 'token');
    assert.equal(resumed.creation_id, result.creation_id);
    await store.alarm();
    assert.equal(created, 1);
    assert.equal(committed, true);
    assert.equal((await store.getCreation(result.creation_id)).state, 'complete');
    assert.equal((await store.listGames())[0].ownerId, 'owner');
    assert.equal((await store.listAudit('owner'))[0].action, 'create_game');
  } finally {
    globalThis.fetch = original;
  }
});

test('alarm refuses an existing foreign repository without touching it', async () => {
  const { createGame } = await import('../src/tools/create-game.ts');
  const { store } = registry();
  store.env = { GITHUB_TOKEN: 'fake' };
  const original = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    if (method !== 'GET') writes.push({ url, method });
    if (url.includes('/orgs/progamestore-online/repos?'))
      return Response.json([{ name: 'new-game' }]);
    if (url.endsWith('/repos/progamestore-online/new-game'))
      return Response.json({
        id: 567,
        full_name: 'progamestore-online/new-game',
        description: 'foreign',
      });
    throw Error('unexpected fake request');
  };
  try {
    const game = {
      id: 'new-game',
      name: 'New game',
      description: 'D',
      category: 'arcade',
      template: 'template-realtime',
      dry_run: false,
      confirm: true,
    };
    const created = await createGame(game, 'owner', 'owner', store, 'fake');
    await store.alarm();
    const failed = await store.getCreation(created.creation_id);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.repoStep, 'failed');
    assert.equal(writes.length, 0);
    assert.equal((await store.listGames()).length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('alarm observes read-only mode before contacting GitHub', async () => {
  const { store } = registry();
  const record = await store.startCreation(input);
  store.env = { GITHUB_TOKEN: 'fake', MCP_READ_ONLY: '1' };
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Error('unexpected network');
  };
  try {
    await store.alarm();
    const failed = await store.getCreation(record.creationId);
    assert.equal(failed.state, 'failed');
    assert.match(failed.error, /read-only/);
  } finally {
    globalThis.fetch = original;
  }
});

test('audit persists bounded paths and commit metadata', async () => {
  const { store } = registry();
  const paths = Array.from({ length: 25 }, (_, i) => `file-${i}`);
  await store.addAudit('u', 'write_files', 'success', { gameId: 'new-game', paths, sha: 'abc' });
  const row = (await store.listAudit('u'))[0];
  assert.equal(row.gameId, 'new-game');
  assert.equal(row.pathCount, 25);
  assert.deepEqual(JSON.parse(row.paths), paths.slice(0, 20));
  assert.equal(row.sha, 'abc');
});

test('publishing changes only the owned game', async () => {
  const { store, db } = registry();
  db.prepare(
    "INSERT INTO games(id, name, repo, owner_id, state) VALUES ('new-game', 'New', 'progamestore-online/new-game', 'owner', 'ready')",
  ).run();
  const sha = 'a'.repeat(40);
  await assert.rejects(store.publishGame('new-game', 'other', sha), /ownership/);
  await assert.rejects(store.publishGame('new-game', 'owner', sha), /ownership/);
  db.prepare(
    "INSERT INTO trusted_releases(game_id, phase, artifact_sha, deployment_id, deployed_at) VALUES (?, 'DEPLOYED', ?, 'd', '2026-01-01T00:00:00Z')",
  ).run('new-game', sha);
  assert.equal((await store.listGames())[0].state, 'ready');
  await store.publishGame('new-game', 'owner', sha);
  assert.equal((await store.listGames())[0].state, 'published');
});

test('public inventory includes published games only and excludes restricted games', async () => {
  const { store, db } = registry();
  const insert = db.prepare(
    'INSERT INTO games(id, name, repo, state, description, category) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const [id, state] of [
    ['fresh', 'published'],
    ['draft', 'ready'],
    ['minecrast', 'published'],
    ['roblix', 'published'],
  ])
    insert.run(id, id, `progamestore-online/${id}`, state, 'A game', 'arcade');
  assert.deepEqual(
    (await store.listPublishedGames()).map((row) => ({ ...row })),
    [{ id: 'fresh', name: 'fresh', description: 'A game', category: 'arcade' }],
  );
});

test('release checkpoints persist and publish requires a matching receipt', async () => {
  const { store, db } = registry();
  const record = await store.reserveCreation(input);
  await store.updateCreation(record.creationId, {
    state: 'complete',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'done',
    ownerStep: 'done',
    repoId: 123,
    error: null,
  });
  db.prepare(
    "INSERT INTO games(id, name, repo, owner_id, state) VALUES ('new-game', 'New', 'progamestore-online/new-game', 'owner', 'ready')",
  ).run();
  const sha = 'a'.repeat(40);
  assert.equal((await store.getRelease('new-game')).phase, 'CREATED');
  let activations = 0;
  const attemptRelease = async () => {
    const result = await store.beginRelease('new-game', 'owner', sha);
    if (result.status === 'ACQUIRED') activations++;
    return result;
  };
  const attempts = await Promise.all([attemptRelease(), attemptRelease()]);
  assert.equal(activations, 1);
  assert.equal(attempts.filter((a) => a.status === 'ACQUIRED').length, 1);
  assert.equal(attempts.filter((a) => a.status === 'IN_FLIGHT').length, 1);
  const first = attempts.find((a) => a.status === 'ACQUIRED').attemptId;
  assert.equal(attempts.find((a) => a.status === 'IN_FLIGHT').attemptId, first);
  assert.equal((await store.getRelease('new-game')).phase, 'DEPLOYING');
  assert.equal((await store.beginRelease('new-game', 'owner', 'b'.repeat(40))).status, 'CONFLICT');
  assert.equal((await store.getRelease('new-game')).artifactSha, sha);
  await assert.rejects(store.failRelease('new-game', sha, 'wrong-attempt'), /STALE_ATTEMPT/);
  assert.equal((await store.getRelease('new-game')).phase, 'DEPLOYING');
  await assert.rejects(
    store.finishRelease('new-game', sha, 'wrong-attempt', {
      sha,
      deploymentId: 'd1',
      deployedAt: '2026-01-01T00:00:00Z',
      source: 'automatic',
    }),
    /state changed/,
  );
  await store.finishRelease('new-game', sha, first, {
    sha,
    deploymentId: 'd1',
    deployedAt: '2026-01-01T00:00:00Z',
    source: 'automatic',
  });
  assert.equal((await store.getRelease('new-game')).phase, 'DEPLOYED');
  await assert.rejects(store.publishGame('new-game', 'owner', 'b'.repeat(40)));
  await store.publishGame('new-game', 'owner', sha);
  const replay = await store.beginRelease('new-game', 'owner', sha);
  assert.equal(replay.status, 'COMPLETED');
  assert.equal(replay.receipt.deploymentId, 'd1');
});

test('expired release attempts cannot finish or fail and remain locked for reconciliation', async () => {
  const { store, db } = registry();
  const record = await store.reserveCreation(input);
  await store.updateCreation(record.creationId, {
    state: 'complete',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'done',
    ownerStep: 'done',
    repoId: 123,
    error: null,
  });
  db.prepare(
    "INSERT INTO games(id, name, repo, owner_id, state) VALUES ('new-game', 'New', 'progamestore-online/new-game', 'owner', 'ready')",
  ).run();
  const sha = 'a'.repeat(40);
  const attempt = (await store.beginRelease('new-game', 'owner', sha)).attemptId;
  db.prepare(
    "UPDATE trusted_releases SET lease_expires_at = unixepoch('now') - 1 WHERE game_id = ?",
  ).run('new-game');
  const receipt = {
    sha,
    deploymentId: 'd1',
    deployedAt: '2026-01-01T00:00:00Z',
    source: 'automatic',
  };
  await assert.rejects(store.finishRelease('new-game', sha, attempt, receipt), /STALE_ATTEMPT/);
  await assert.rejects(store.failRelease('new-game', sha, attempt), /STALE_ATTEMPT/);
  const recovered = await store.beginRelease('new-game', 'owner', sha);
  assert.equal(recovered.status, 'RECOVERY_REQUIRED');
  assert.equal(recovered.attemptId, attempt);
  assert.equal(recovered.sha, sha);
  assert.equal((await store.getRelease('new-game')).phase, 'RECOVERY_REQUIRED');
  assert.equal(
    (await store.beginRelease('new-game', 'owner', 'b'.repeat(40))).status,
    'RECOVERY_REQUIRED',
  );
  await assert.rejects(store.finishRelease('new-game', sha, attempt, receipt), /STALE_ATTEMPT/);
  assert.equal((await store.getRelease('new-game')).receipt, null);
});

test('a failed attempt requires reconciliation before any retry', async () => {
  const { store, db } = registry();
  const record = await store.reserveCreation(input);
  await store.updateCreation(record.creationId, {
    state: 'complete',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'done',
    ownerStep: 'done',
    repoId: 123,
    error: null,
  });
  db.prepare(
    "INSERT INTO games(id, name, repo, owner_id, state) VALUES ('new-game', 'New', 'progamestore-online/new-game', 'owner', 'ready')",
  ).run();
  const sha = 'a'.repeat(40);
  const attempt = await store.beginRelease('new-game', 'owner', sha);
  await store.failRelease('new-game', sha, attempt.attemptId);
  assert.deepEqual(await store.beginRelease('new-game', 'owner', 'b'.repeat(40)), {
    status: 'RECOVERY_REQUIRED',
    attemptId: attempt.attemptId,
    sha,
  });
});

test('authentic uploaded version checkpoint fences the recovery receipt and cannot be replaced', async () => {
  const { store, db } = registry();
  const record = await store.reserveCreation(input);
  await store.updateCreation(record.creationId, {
    state: 'complete',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'done',
    ownerStep: 'done',
    repoId: 123,
    error: null,
  });
  db.prepare(
    "INSERT INTO games(id, name, repo, owner_id, state) VALUES ('new-game', 'New', 'progamestore-online/new-game', 'owner', 'ready')",
  ).run();
  const sha = 'a'.repeat(40);
  const attempt = (await store.beginRelease('new-game', 'owner', sha)).attemptId;
  const evidence = {
    versionId: '11111111-1111-4111-8111-111111111111',
    routeId: '3'.repeat(32),
    artifactId: 42,
    runId: 7,
    artifactDigest: `sha256:${'4'.repeat(64)}`,
    proofPath: 'index.html',
    proofSha256: '5'.repeat(64),
  };
  const receipt = {
    sha,
    deploymentId: '22222222-2222-4222-8222-222222222222',
    deployedAt: '2027-01-01T00:00:00Z',
    source: 'automatic',
    evidence,
  };
  await assert.rejects(store.finishRelease('new-game', sha, attempt, receipt), /STALE_ATTEMPT/);
  await assert.rejects(
    store.recordReleaseVersion('new-game', sha, 'wrong-attempt', evidence),
    /STALE_ATTEMPT/,
  );
  await store.recordReleaseVersion('new-game', sha, attempt, evidence);
  await assert.rejects(
    store.recordReleaseVersion('new-game', sha, attempt, evidence),
    /STALE_ATTEMPT/,
  );
  await store.assertReleaseAttempt('new-game', sha, attempt);
  await assert.rejects(store.reconcileRelease('new-game', sha, attempt, receipt), /STALE_ATTEMPT/);
  await store.failRelease('new-game', sha, attempt);
  assert.deepEqual((await store.getRelease('new-game')).pendingEvidence, evidence);
  await assert.rejects(store.assertReleaseAttempt('new-game', sha, attempt), /STALE_ATTEMPT/);
  await assert.rejects(
    store.reconcileRelease('new-game', sha, attempt, {
      ...receipt,
      evidence: { ...evidence, proofSha256: '6'.repeat(64) },
    }),
    /STALE_ATTEMPT/,
  );
  await store.reconcileRelease('new-game', sha, attempt, receipt);
  assert.deepEqual((await store.getRelease('new-game')).receipt, receipt);
  assert.deepEqual((await store.beginRelease('new-game', 'owner', sha)).receipt, receipt);
  await assert.rejects(store.reconcileRelease('new-game', sha, attempt, receipt), /STALE_ATTEMPT/);
  const nextSha = 'b'.repeat(40);
  assert.equal((await store.beginRelease('new-game', 'owner', nextSha)).status, 'CONFLICT');
  assert.equal(
    (await store.beginRelease('new-game', 'owner', nextSha, { ...receipt, deploymentId: 'forged' }))
      .status,
    'CONFLICT',
  );
  const next = (await store.beginRelease('new-game', 'owner', nextSha, receipt)).attemptId;
  assert.ok(next);
  assert.equal(
    (await store.beginRelease('new-game', 'owner', nextSha, receipt)).status,
    'IN_FLIGHT',
  );
  assert.equal(
    (await store.beginRelease('new-game', 'owner', 'c'.repeat(40), receipt)).status,
    'CONFLICT',
  );
  const prior = db
    .prepare(
      'SELECT receipt, successor_attempt_id FROM trusted_release_history WHERE game_id=? AND source_sha=?',
    )
    .get('new-game', sha);
  assert.deepEqual(JSON.parse(prior.receipt), receipt);
  assert.equal(prior.successor_attempt_id, next);
  const nextEvidence = { ...evidence, versionId: '33333333-3333-4333-8333-333333333333' };
  const nextReceipt = {
    ...receipt,
    sha: nextSha,
    deploymentId: '44444444-4444-4444-8444-444444444444',
    evidence: nextEvidence,
  };
  await store.recordReleaseVersion('new-game', nextSha, next, nextEvidence);
  await store.finishRelease('new-game', nextSha, next, nextReceipt);
  assert.deepEqual((await store.getRelease('new-game')).receipt, nextReceipt);
  assert.deepEqual((await store.beginRelease('new-game', 'owner', nextSha)).receipt, nextReceipt);
  assert.equal(
    (await store.beginRelease('new-game', 'owner', sha, nextReceipt)).status,
    'CONFLICT',
  );
  assert.equal(
    (await store.beginRelease('new-game', 'owner', 'c'.repeat(40), receipt)).status,
    'CONFLICT',
  );
});

async function recoveryRegistry(env = { TRUSTED_PUBLISHER_ENABLED: 'false' }, pending = false) {
  const { store, db } = registry(env);
  const jade = { ...input, gameId: 'jade-arena', name: 'Jade' };
  const creation = await store.reserveCreation(jade);
  await store.updateCreation(creation.creationId, {
    state: 'complete',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'done',
    ownerStep: 'done',
    repoId: 123,
    error: null,
  });
  db.prepare(
    "INSERT INTO games(id,name,repo,owner_id,state) VALUES ('jade-arena','Jade','progamestore-online/jade-arena','owner','ready')",
  ).run();
  const failedSha = 'a'.repeat(40),
    attemptId = (await store.beginRelease('jade-arena', 'owner', failedSha)).attemptId;
  if (pending)
    await store.recordReleaseVersion('jade-arena', failedSha, attemptId, {
      versionId: '22222222-2222-4222-8222-222222222222',
      routeId: '3'.repeat(32),
      artifactId: 42,
      runId: 7,
      artifactDigest: `sha256:${'4'.repeat(64)}`,
      proofPath: 'manifest.json',
      proofSha256: '5'.repeat(64),
    });
  await store.failRelease('jade-arena', failedSha, attemptId);
  const evidence = {
    gameId: 'jade-arena',
    ownerId: 'owner',
    failedSha,
    attemptId,
    releaseRunId: 8,
    buildRunId: 7,
    artifactId: 42,
    artifactDigest: `sha256:${'4'.repeat(64)}`,
    baseline: {
      sourceSha: 'b'.repeat(40),
      versionId: '66666666-6666-4666-8666-666666666666',
      deploymentId: '77777777-7777-4777-8777-777777777777',
      routeId: '3'.repeat(32),
      proofSha256: '5'.repeat(64),
    },
    gate: { source: 'app', updatedAt: new Date().toISOString() },
  };
  env.TRUSTED_PUBLISHER_RECOVERY = JSON.stringify({
    gameId: evidence.gameId,
    failedSha: evidence.failedSha,
    failedJobWorkflowSha: 'e'.repeat(40),
    releaseRunId: evidence.releaseRunId,
    buildRunId: evidence.buildRunId,
    artifactId: evidence.artifactId,
    artifactDigest: evidence.artifactDigest,
    baseline: evidence.baseline,
  });
  const digest = (e) => `sha256:${createHash('sha256').update(JSON.stringify(e)).digest('hex')}`;
  return { store, db, evidence, digest };
}

test('exact Jade unpublished recovery CAS retains immutable audit and forbids abandoned source reuse', async () => {
  const { store, db, evidence, digest } = await recoveryRegistry();
  for (const changed of [
    { ...evidence, ownerId: 'other' },
    { ...evidence, attemptId: '11111111-1111-4111-8111-111111111111' },
    { ...evidence, failedSha: 'c'.repeat(40) },
  ])
    await assert.rejects(
      store.abandonUnpublishedRelease(changed, digest(changed)),
      /state changed|Recovery not allowed/,
    );
  await assert.rejects(
    store.abandonUnpublishedRelease(evidence, `sha256:${'0'.repeat(64)}`),
    /confirmation mismatch/,
  );
  assert.equal((await store.getRelease('jade-arena')).phase, 'RECOVERY_REQUIRED');
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM trusted_release_abandonments').get().count,
    0,
  );
  await store.abandonUnpublishedRelease(evidence, digest(evidence));
  const current = await store.getRelease('jade-arena');
  assert.equal(current.phase, 'CREATED');
  assert.equal(current.artifactSha, null);
  assert.equal(current.receipt, null);
  const audit = db.prepare('SELECT * FROM trusted_release_abandonments').get();
  assert.equal(audit.attempt_id, evidence.attemptId);
  assert.equal(audit.failed_sha, evidence.failedSha);
  assert.equal(audit.owner_id, evidence.ownerId);
  assert.deepEqual(JSON.parse(audit.evidence), evidence);
  assert.equal(audit.confirmation_digest, digest(evidence));
  assert.equal(
    (await store.beginRelease('jade-arena', 'owner', evidence.failedSha)).status,
    'CONFLICT',
  );
  await assert.rejects(
    store.abandonUnpublishedRelease(evidence, digest(evidence)),
    /state changed/,
  );
  assert.equal(
    (await store.beginRelease('jade-arena', 'owner', 'c'.repeat(40))).status,
    'ACQUIRED',
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM trusted_release_abandonments').get().count,
    1,
  );
});
test('recovery CAS refuses pending version checkpoint, enabled publisher and stale attestation', async () => {
  for (const [env, pending, bad] of [
    [{ TRUSTED_PUBLISHER_ENABLED: 'false' }, true, 'pending'],
    [{ TRUSTED_PUBLISHER_ENABLED: 'true' }, false, 'enabled'],
    [{ TRUSTED_PUBLISHER_ENABLED: 'false' }, false, 'stale'],
  ]) {
    const { store, db, evidence, digest } = await recoveryRegistry(env, pending);
    if (bad === 'stale')
      evidence.gate = {
        source: 'operator-attested',
        updatedAt: new Date(Date.now() - 400000).toISOString(),
        observedAt: new Date(Date.now() - 360000).toISOString(),
      };
    await assert.rejects(store.abandonUnpublishedRelease(evidence, digest(evidence)));
    assert.equal((await store.getRelease('jade-arena')).phase, 'RECOVERY_REQUIRED');
    assert.equal(
      db.prepare('SELECT COUNT(*) AS count FROM trusted_release_abandonments').get().count,
      0,
    );
  }
});

test('unpublished recovery CAS cannot abandon a failed successor after historical successful receipt', async () => {
  const { store, db, evidence, digest } = await recoveryRegistry();
  db.prepare(
    'INSERT INTO trusted_release_history(game_id,source_sha,receipt,successor_attempt_id) VALUES(?,?,?,?)',
  ).run(evidence.gameId, 'b'.repeat(40), '{}', evidence.attemptId);
  await assert.rejects(
    store.abandonUnpublishedRelease(evidence, digest(evidence)),
    /state changed/,
  );
  assert.equal((await store.getRelease(evidence.gameId)).phase, 'RECOVERY_REQUIRED');
});

async function repeatRecoveryRegistry() {
  const env = { TRUSTED_PUBLISHER_ENABLED: 'false' };
  const { store, db } = registry(env);
  const gameId = 'new-game';
  const creation = await store.reserveCreation(input);
  await store.updateCreation(creation.creationId, {
    state: 'complete',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'done',
    ownerStep: 'done',
    repoId: 123,
    error: null,
  });
  db.prepare(
    "INSERT INTO games(id,name,repo,owner_id,state) VALUES ('new-game','New','progamestore-online/new-game','owner','ready')",
  ).run();
  const priorSha = 'a'.repeat(40);
  const prior = {
    sha: priorSha,
    deploymentId: '77777777-7777-4777-8777-777777777777',
    deployedAt: new Date(Date.now() - 60000).toISOString(),
    source: 'automatic',
    evidence: {
      versionId: '66666666-6666-4666-8666-666666666666',
      routeId: '3'.repeat(32),
      artifactId: 40,
      runId: 5,
      artifactDigest: `sha256:${'4'.repeat(64)}`,
      proofPath: 'manifest.json',
      proofSha256: '5'.repeat(64),
    },
  };
  const attempt = (await store.beginRelease(gameId, 'owner', priorSha)).attemptId;
  await store.recordReleaseVersion(gameId, priorSha, attempt, prior.evidence);
  await store.finishRelease(gameId, priorSha, attempt, prior);
  const baseline = {
    sourceSha: priorSha,
    versionId: prior.evidence.versionId,
    deploymentId: prior.deploymentId,
    routeId: prior.evidence.routeId,
    proofSha256: prior.evidence.proofSha256,
    versions: [{ id: prior.evidence.versionId, createdOn: prior.deployedAt }],
    deployments: [{ id: prior.deploymentId, createdOn: prior.deployedAt }],
  };
  const digest = (e) => `sha256:${createHash('sha256').update(JSON.stringify(e)).digest('hex')}`;
  async function failedSuccessor(failedSha, currentMainSha, floor) {
    const acquired = await store.beginRelease(gameId, 'owner', failedSha, prior, floor);
    assert.equal(acquired.status, 'ACQUIRED');
    await store.failRelease(gameId, failedSha, acquired.attemptId);
    const repeat = {
      currentMainSha,
      reviewedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 240000).toISOString(),
    };
    const evidence = {
      gameId,
      ownerId: 'owner',
      failedSha,
      attemptId: acquired.attemptId,
      releaseRunId: 8,
      buildRunId: 7,
      artifactId: 42,
      artifactDigest: `sha256:${'4'.repeat(64)}`,
      baseline,
      gate: { source: 'app', updatedAt: new Date().toISOString() },
      repeat: { ...repeat, priorReceipt: prior },
    };
    env.TRUSTED_PUBLISHER_RECOVERY = JSON.stringify({
      gameId,
      failedSha,
      failedJobWorkflowSha: 'e'.repeat(40),
      releaseRunId: evidence.releaseRunId,
      buildRunId: evidence.buildRunId,
      artifactId: evidence.artifactId,
      artifactDigest: evidence.artifactDigest,
      baseline,
      repeat,
    });
    return evidence;
  }
  return { store, db, gameId, prior, digest, failedSuccessor };
}
test('repeat abandonment restores exact recorded predecessor, preserves history and fences the next reviewed source', async () => {
  const { store, db, gameId, prior, digest, failedSuccessor } = await repeatRecoveryRegistry();
  const evidence = await failedSuccessor('b'.repeat(40), 'c'.repeat(40));
  const history = db.prepare('SELECT * FROM trusted_release_history').get();
  assert.deepEqual((await store.getRelease(gameId)).recoveryPredecessor, prior);
  await store.abandonUnpublishedRelease(evidence, digest(evidence));
  const restored = await store.getRelease(gameId);
  assert.equal(restored.phase, 'DEPLOYED');
  assert.deepEqual(restored.receipt, prior);
  assert.equal(restored.restoredRecoveryFloorSha, 'c'.repeat(40));
  assert.equal((await store.beginRelease(gameId, 'owner', prior.sha)).status, 'CONFLICT');
  assert.deepEqual(db.prepare('SELECT * FROM trusted_release_history').get(), history);
  assert.equal(
    (await store.beginRelease(gameId, 'owner', 'b'.repeat(40), prior, 'c'.repeat(40))).status,
    'CONFLICT',
  );
  assert.equal(
    (await store.beginRelease(gameId, 'owner', 'c'.repeat(40), prior)).status,
    'CONFLICT',
  );
  assert.equal(
    (await store.beginRelease(gameId, 'owner', 'c'.repeat(40), prior, 'd'.repeat(40))).status,
    'CONFLICT',
  );
  await assert.rejects(store.abandonUnpublishedRelease(evidence, digest(evidence)));
  const second = await failedSuccessor('c'.repeat(40), 'd'.repeat(40), 'c'.repeat(40));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trusted_release_retry_links').get().n, 1);
  await store.abandonUnpublishedRelease(second, digest(second));
  assert.deepEqual((await store.getRelease(gameId)).receipt, prior);
  assert.equal((await store.getRelease(gameId)).restoredRecoveryFloorSha, 'd'.repeat(40));
  assert.deepEqual(db.prepare('SELECT * FROM trusted_release_history').get(), history);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trusted_release_abandonments').get().n, 2);
  assert.equal(
    (await store.beginRelease(gameId, 'owner', 'c'.repeat(40), prior, 'd'.repeat(40))).status,
    'CONFLICT',
  );
  assert.equal(
    (await store.beginRelease(gameId, 'owner', 'e'.repeat(40), prior, 'd'.repeat(40))).status,
    'ACQUIRED',
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trusted_release_retry_links').get().n, 2);
});
test('repeat abandonment fails atomically on forged history/receipt or failed audit insertion', async () => {
  for (const bad of ['receipt', 'history-link', 'audit-trigger']) {
    const { store, db, gameId, prior, digest, failedSuccessor } = await repeatRecoveryRegistry();
    const evidence = await failedSuccessor('b'.repeat(40), 'c'.repeat(40));
    if (bad === 'receipt')
      evidence.repeat.priorReceipt = { ...prior, evidence: { ...prior.evidence, artifactId: 999 } };
    if (bad === 'history-link')
      db.prepare('UPDATE trusted_release_history SET successor_attempt_id = ?').run(
        '55555555-5555-4555-8555-555555555555',
      );
    if (bad === 'audit-trigger')
      db.exec(
        "CREATE TRIGGER reject_audit BEFORE INSERT ON trusted_release_abandonments BEGIN SELECT RAISE(ABORT,'audit blocked'); END;",
      );
    await assert.rejects(store.abandonUnpublishedRelease(evidence, digest(evidence)));
    assert.equal((await store.getRelease(gameId)).phase, 'RECOVERY_REQUIRED', bad);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trusted_release_abandonments').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trusted_release_history').get().n, 1);
  }
});

test('scoped recovery CAS and acquisition hold affect only one game, including unrelated completion', async () => {
  const env = { TRUSTED_PUBLISHER_ENABLED: 'false' };
  const { store, db, evidence, digest } = await recoveryRegistry(env);
  env.TRUSTED_PUBLISHER_ENABLED = 'true';
  env.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = evidence.gameId;
  const scoped = { ...evidence, maintenanceGameId: evidence.gameId };
  await assert.rejects(
    store.abandonUnpublishedRelease(evidence, digest(evidence)),
    /Recovery not allowed/,
  );
  assert.equal(
    (await store.beginRelease(evidence.gameId, 'owner', 'c'.repeat(40))).status,
    'CONFLICT',
  );

  const other = await store.reserveCreation(input);
  await store.updateCreation(other.creationId, {
    state: 'complete',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'done',
    ownerStep: 'done',
    repoId: 456,
    error: null,
  });
  db.prepare(
    "INSERT INTO games(id,name,repo,owner_id,state) VALUES ('new-game','Other','progamestore-online/new-game','owner','ready')",
  ).run();
  const otherSha = 'd'.repeat(40);
  const otherAttempt = await store.beginRelease('new-game', 'owner', otherSha);
  assert.equal(otherAttempt.status, 'ACQUIRED');
  await store.assertReleaseAttempt('new-game', otherSha, otherAttempt.attemptId);
  const otherEvidence = {
    versionId: '88888888-8888-4888-8888-888888888888',
    routeId: '4'.repeat(32),
    artifactId: 4,
    runId: 5,
    artifactDigest: `sha256:${'6'.repeat(64)}`,
    proofPath: 'index.html',
    proofSha256: '7'.repeat(64),
  };
  await store.recordReleaseVersion('new-game', otherSha, otherAttempt.attemptId, otherEvidence);
  await store.finishRelease('new-game', otherSha, otherAttempt.attemptId, {
    sha: otherSha,
    deploymentId: '99999999-9999-4999-8999-999999999999',
    deployedAt: new Date().toISOString(),
    source: 'automatic',
    evidence: otherEvidence,
  });
  await store.abandonUnpublishedRelease(scoped, digest(scoped));
  assert.equal((await store.getRelease(evidence.gameId)).phase, 'CREATED');
  assert.equal((await store.getRelease('new-game')).phase, 'DEPLOYED');
  assert.deepEqual(await store.beginRelease(evidence.gameId, 'owner', 'c'.repeat(40)), {
    status: 'CONFLICT',
    existingPhase: 'RECOVERY_MAINTENANCE',
  });
  delete env.TRUSTED_PUBLISHER_RECOVERY_GAME_ID;
  assert.equal(
    (await store.beginRelease(evidence.gameId, 'owner', evidence.failedSha)).status,
    'CONFLICT',
  );
  assert.equal(
    (await store.beginRelease(evidence.gameId, 'owner', 'c'.repeat(40))).status,
    'ACQUIRED',
  );
});
test('scoped maintenance is enforced at durable lease/intent boundaries when an admitted release races the hold', async () => {
  const env = { TRUSTED_PUBLISHER_ENABLED: 'false' };
  const { store, db, evidence, digest } = await recoveryRegistry(env);
  await store.abandonUnpublishedRelease(evidence, digest(evidence));
  const newSha = 'c'.repeat(40);
  const acquired = await store.beginRelease(evidence.gameId, 'owner', newSha);
  assert.equal(acquired.status, 'ACQUIRED');
  env.TRUSTED_PUBLISHER_ENABLED = 'true';
  env.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = evidence.gameId;
  const intent = {
    versionId: '11111111-1111-4111-8111-111111111111',
    routeId: '3'.repeat(32),
    artifactId: 42,
    runId: 7,
    artifactDigest: evidence.artifactDigest,
    proofPath: 'manifest.json',
    proofSha256: evidence.baseline.proofSha256,
  };
  await assert.rejects(
    store.assertReleaseAttempt(evidence.gameId, newSha, acquired.attemptId),
    /maintenance/,
  );
  await assert.rejects(
    store.recordReleaseVersion(evidence.gameId, newSha, acquired.attemptId, intent),
    /maintenance/,
  );
  assert.equal((await store.getRelease(evidence.gameId)).phase, 'DEPLOYING');
  assert.equal((await store.getRelease(evidence.gameId)).pendingEvidence, null);
  await assert.rejects(
    store.abandonUnpublishedRelease(
      { ...evidence, maintenanceGameId: evidence.gameId },
      digest({ ...evidence, maintenanceGameId: evidence.gameId }),
    ),
    /state changed/,
  );
  await store.failRelease(evidence.gameId, newSha, acquired.attemptId);
  assert.equal((await store.getRelease(evidence.gameId)).phase, 'RECOVERY_REQUIRED');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trusted_release_abandonments').get().n, 1);
});
test('scoped maintenance cannot abandon an uploaded checkpoint and invalid scope fails closed', async () => {
  const env = { TRUSTED_PUBLISHER_ENABLED: 'false' };
  const { store, evidence, digest } = await recoveryRegistry(env, true);
  env.TRUSTED_PUBLISHER_ENABLED = 'true';
  env.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = evidence.gameId;
  const scoped = { ...evidence, maintenanceGameId: evidence.gameId };
  await assert.rejects(store.abandonUnpublishedRelease(scoped, digest(scoped)), /state changed/);
  assert.notEqual((await store.getRelease(evidence.gameId)).pendingEvidence, null);
  for (const invalid of ['', 'INVALID!']) {
    env.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = invalid;
    assert.equal(
      (await store.beginRelease(evidence.gameId, 'owner', 'c'.repeat(40))).status,
      'CONFLICT',
    );
    await assert.rejects(
      store.abandonUnpublishedRelease(scoped, digest(scoped)),
      /Recovery not allowed/,
    );
  }
  assert.equal((await store.getRelease(evidence.gameId)).phase, 'RECOVERY_REQUIRED');
});
