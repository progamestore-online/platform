import assert from 'node:assert/strict';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { exportPKCS8, generateKeyPair } from 'jose';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(s,c,n){
  if(s==='cloudflare:workers')return {url:'data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env;} }',shortCircuit:true};
  return s.startsWith('.')&&s.endsWith('.js')&&c.parentURL?.includes('/src/')?n(s.slice(0,-3)+'.ts',c):n(s,c);
}`)}`,
);
const { GameRegistry } = await import('../src/game-registry.ts');
const { inspectLegacyAdoption, confirmLegacyAdoption } = await import('../src/legacy-adoption.ts');
const { knownLegacyGame, legacyAdoptionDigest, loadLegacyAdoptionPolicy } = await import(
  '../src/legacy-adoption-policy.ts'
);
const key = await exportPKCS8((await generateKeyPair('RS256', { extractable: true })).privateKey);

const gameId = 'influenca',
  owner = 'verified-pgs-owner',
  repo = 'progamestore-online/influenca',
  sourceSha = 'a'.repeat(40),
  deploymentId = '11111111-1111-4111-8111-111111111111',
  versionId = '22222222-2222-4222-8222-222222222222',
  authorizationId = '33333333-3333-4333-8333-333333333333',
  routeId = '4'.repeat(32),
  accountId = '5'.repeat(32),
  zoneId = '6'.repeat(32),
  namespace = '7'.repeat(32),
  pin = 'b'.repeat(40),
  routePattern = 'influenca.progamestore.online/*';
const target = {
  accountId,
  workerName: 'proinfluenca',
  zoneId,
  routeId,
  routePattern,
  bindings: ['ASSETS', 'WORLD', 'AUTH'],
  bindingResources: [
    { name: 'ASSETS', type: 'assets' },
    {
      name: 'WORLD',
      type: 'durable_object_namespace',
      class_name: 'InfluencaWorld',
      script_name: 'proinfluenca',
      namespace_id: namespace,
    },
    { name: 'AUTH', type: 'service', service: 'progamestore-auth', environment: 'production' },
  ],
  mainModule: 'worker.js',
  compatibilityDate: '2026-12-30',
  compatibilityFlags: ['nodejs_compat'],
  assetConfig: {
    html_handling: 'auto-trailing-slash',
    not_found_handling: 'none',
    run_worker_first: true,
  },
};
const registration = {
  gameId,
  repoId: 1518,
  repoOwnerId: 2815,
  oidcSubjectMode: 'immutable',
  audience: 'pgs-trusted-release',
  jobWorkflowSha: pin,
  jobWorkflowRef: `progamestore-online/platform/.github/workflows/pgs-trusted-release.yml@${pin}`,
  releaseWorkflowPath: '.github/workflows/influenca-release.yml',
  buildWorkflowPath: '.github/workflows/influenca-build.yml',
  buildWorkflowBlobSha: 'c'.repeat(40),
  buildJobName: 'Build and test',
  buildRequiredSteps: ['Build', 'Test', 'Upload'],
  artifactName: 'pgs-influenca-release',
  proofPath: 'pgs-release-proof.json',
  target,
};
const cfOk = (result) => Response.json({ success: true, result });
function fixtureRegistration(id) {
  if (id === gameId) return registration;
  const workerName = id === 'kpop-world' ? 'progamestore-kpop-world' : 'propop-world';
  return {
    ...registration,
    gameId: id,
    target: {
      ...target,
      workerName,
      routePattern: `${id}.progamestore.online/*`,
      bindingResources: target.bindingResources.map((binding) =>
        binding.type === 'durable_object_namespace'
          ? { ...binding, script_name: workerName }
          : binding,
      ),
    },
  };
}
async function scenario(bad = '', mode = 'github-readback', selectedGame = gameId) {
  const registration = fixtureRegistration(selectedGame);
  const target = registration.target;
  const gameId = selectedGame;
  const repo = `progamestore-online/${gameId}`;
  const routePattern = target.routePattern;
  const now = Date.now(),
    reviewedAt = new Date(now - 1000).toISOString(),
    expiresAt = new Date(now + 600000).toISOString();
  const policy = {
    gameId,
    ownerId: owner,
    repoId: registration.repoId,
    repoOwnerId: registration.repoOwnerId,
    template: 'template-3d-persistent',
    authorizationId,
    reviewedAt,
    expiresAt,
    admin: {
      login: 'verified-admin',
      userId: 42,
      mode,
      evidenceDigest: `sha256:${'d'.repeat(64)}`,
    },
    baseline: {
      sourceSha,
      versionId,
      deploymentId,
      routeId,
      targetDigest: await legacyAdoptionDigest(target),
    },
  };
  const config = {
    LEGACY_GAME_ADOPTION: JSON.stringify(policy),
    TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([registration]),
    TRUSTED_PUBLISHER_CF_TOKEN: 'fixture-only',
    GITHUB_APP_ID: '1',
    GITHUB_APP_INSTALLATION_ID: '2',
    GITHUB_APP_PRIVATE_KEY: key,
  };
  const db = new DatabaseSync(':memory:'),
    logs = [];
  const sql = {
    exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  const store = new GameRegistry(
    {
      storage: {
        sql,
        transactionSync(fn) {
          db.exec('BEGIN');
          try {
            const r = fn();
            db.exec('COMMIT');
            return r;
          } catch (e) {
            db.exec('ROLLBACK');
            throw e;
          }
        },
        setAlarm: async () => {
          throw Error('unexpected creation alarm');
        },
      },
    },
    config,
  );
  let changed = bad;
  const fetcher = async (url, init = {}) => {
    const u = new URL(url),
      path = u.pathname,
      method = init.method ?? 'GET';
    logs.push([u.hostname, path, method]);
    if (u.hostname === 'api.github.com') {
      if (path === '/app/installations/2')
        return Response.json({
          id: 2,
          account: { login: 'progamestore-online', type: 'Organization' },
          suspended_at: null,
        });
      if (path === '/app/installations/2/access_tokens') {
        assert.equal(method, 'POST');
        assert.deepEqual(JSON.parse(init.body), {
          repositories: [gameId],
          permissions: { contents: 'read', actions: 'read', metadata: 'read' },
        });
        return Response.json({
          token: 'fixture-app-read',
          expires_at: new Date(now + 3600000).toISOString(),
          repositories: [{ full_name: repo }],
          permissions: { contents: 'read', actions: 'read', metadata: 'read' },
        });
      }
      assert.equal(method, 'GET');
      if (path === `/repos/${repo}`)
        return Response.json({
          id: changed === 'repo-id' ? 0 : 1518,
          full_name: repo,
          owner: {
            id: changed === 'org-id' ? 7 : 2815,
            login: 'progamestore-online',
            type: 'Organization',
          },
          default_branch: changed === 'branch' ? 'dev' : 'main',
          archived: false,
          disabled: false,
        });
      if (path.endsWith('/git/ref/heads/main'))
        return Response.json({
          object: { type: 'commit', sha: changed === 'main' ? 'e'.repeat(40) : sourceSha },
        });
      if (path.endsWith('/collaborators/verified-admin/permission')) {
        if (changed === 'admin-unavailable') return new Response(null, { status: 403 });
        return Response.json({
          permission: changed === 'admin' ? 'write' : 'admin',
          user: { id: changed === 'admin-id' ? 43 : 42, login: 'verified-admin' },
        });
      }
    }
    assert.equal(method, 'GET', 'never write provider state');
    if (u.hostname === 'api.cloudflare.com') {
      if (path.endsWith('/deployments'))
        return cfOk({
          deployments: [
            {
              id: changed === 'deployment' ? '99999999-9999-4999-8999-999999999999' : deploymentId,
              strategy: 'percentage',
              versions: [{ version_id: versionId, percentage: changed === 'traffic' ? 90 : 100 }],
            },
          ],
        });
      if (path.endsWith(`/versions/${versionId}`))
        return cfOk({
          id: versionId,
          resources: {
            bindings: target.bindingResources.map((b) =>
              b.name === 'WORLD' && changed === 'namespace'
                ? { ...b, namespace_id: '0'.repeat(32) }
                : b,
            ),
          },
        });
      const route = {
        id: changed === 'route' ? '9'.repeat(32) : routeId,
        pattern: routePattern,
        script: target.workerName,
      };
      if (path.endsWith('/workers/routes')) return cfOk([route]);
      if (path.endsWith(`/workers/routes/${routeId}`)) return cfOk(route);
    }
    if (u.hostname === `${gameId}.progamestore.online` && path === '/pgs-build-id.txt')
      return new Response(
        changed === 'marker'
          ? 'e'.repeat(40)
          : changed === 'short-marker'
            ? sourceSha.slice(0, 7)
            : sourceSha,
      );
    throw Error(`Unexpected mock request ${u.hostname} ${path}`);
  };
  const read = (user = owner, id = gameId) =>
    inspectLegacyAdoption(config, store, user, id, fetcher, () => now);
  const confirm = (r, opts = {}) =>
    confirmLegacyAdoption(
      config,
      opts.registry ?? store,
      opts.user ?? owner,
      opts.gameId ?? gameId,
      opts.observedAt ?? r.evidence.observedAt,
      opts.digest ?? r.confirmationDigest,
      opts.confirm ?? true,
      fetcher,
      () => opts.now ?? now,
    );
  const counts = () =>
    ['games', 'creations', 'trusted_releases', 'legacy_game_adoptions', 'mcp_audit'].map(
      (t) => db.prepare(`select count(*) as n from ${t}`).get().n,
    );
  return {
    config,
    policy,
    store,
    db,
    logs,
    read,
    confirm,
    counts,
    now,
    setBad: (value) => {
      changed = value;
    },
  };
}

test('owner-authenticated read-only preview then exact CAS adopts synthetic existing legacy game, no release receipt or duplicate audit', async () => {
  const x = await scenario();
  const r = await x.read();
  assert.equal(r.status, 'READY_FOR_CONFIRMATION');
  assert.deepEqual(x.counts(), [0, 0, 0, 0, 0]);
  const result = await x.confirm(r);
  assert.equal(result.status, 'ADOPTED');
  assert.deepEqual(x.counts(), [1, 1, 0, 1, 1]);
  const g = x.db.prepare('SELECT * FROM games').get();
  assert.equal(g.owner_id, owner);
  assert.equal(g.repo, repo);
  assert.equal(g.state, 'ready');
  const c = x.db.prepare('SELECT * FROM creations').get();
  assert.equal(c.creation_id, result.creationId);
  assert.equal(c.repo_id, 1518);
  assert.equal(c.template, 'template-3d-persistent');
  assert.equal(c.state, 'complete');
  assert.equal(c.scaffold_step, 'already');
  const release = await x.store.getRelease(gameId);
  assert.equal(release.phase, 'CREATED');
  assert.equal(release.receipt, null);
  assert.deepEqual(await x.confirm(r), {
    status: 'ALREADY_ADOPTED',
    creationId: result.creationId,
  });
  assert.equal((await x.read()).status, 'ALREADY_ADOPTED');
  assert.deepEqual(x.counts(), [1, 1, 0, 1, 1]);
  assert.equal(x.logs.filter((x) => x[2] !== 'GET').length, 1, 'only issue scoped read token');
});

test('adoption preserves metadata and compatible pre-existing complete creation; does not silently reassign an existing owner', async () => {
  const x = await scenario();
  x.db
    .prepare('INSERT INTO games VALUES (?,?,?,?,?,?,?,?)')
    .run(
      gameId,
      'Existing name',
      repo,
      null,
      'published',
      'old-date',
      'Existing description',
      'fashion',
    );
  x.db
    .prepare('INSERT INTO creations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      'existing-creation',
      gameId,
      'Existing name',
      'template-3d-persistent',
      owner,
      'complete',
      'done',
      'already',
      'already',
      'done',
      1518,
      null,
      'Old description',
      'fashion',
    );
  const before = x.db.prepare('SELECT * FROM creations').get();
  const r = await x.read(),
    res = await x.confirm(r);
  assert.equal(res.creationId, 'existing-creation');
  assert.deepEqual(x.db.prepare('SELECT * FROM creations').get(), before);
  const g = x.db.prepare('SELECT * FROM games').get();
  assert.deepEqual(
    [g.owner_id, g.name, g.state, g.created_at, g.description, g.category],
    [owner, 'Existing name', 'published', 'old-date', 'Existing description', 'fashion'],
  );
  const y = await scenario();
  y.db
    .prepare('INSERT INTO games VALUES (?,?,?,?,?,?,?,?)')
    .run(gameId, 'Other', repo, 'someone-else', 'ready', null, null, null);
  await assert.rejects(y.read(), /state changed/);
  assert.equal(y.logs.length, 0);
  assert.deepEqual(y.counts(), [1, 0, 0, 0, 0]);
});

test('wrong subject, unknown/fixed game, expired policy, and incomplete App are rejected without ownership mutation', async () => {
  const x = await scenario();
  await assert.rejects(x.read('different'), /not available/);
  await assert.rejects(x.read(owner, 'chess'), /not available/);
  assert.equal(x.logs.length, 0);
  assert.equal(
    loadLegacyAdoptionPolicy({
      LEGACY_GAME_ADOPTION: JSON.stringify({ ...x.policy, gameId: 'chess' }),
    }),
    null,
  );
  assert.equal(loadLegacyAdoptionPolicy({ ...x.config }, Date.parse(x.policy.expiresAt)), null);
  delete x.config.GITHUB_APP_PRIVATE_KEY;
  x.config.GITHUB_TOKEN = 'legacy-must-not-use';
  await assert.rejects(x.read(), /GitHub App unavailable/);
  assert.equal(x.logs.length, 0);
  assert.deepEqual(x.counts(), [0, 0, 0, 0, 0]);
});

test('exact GitHub repo/org/main/admin and provider route/namespace/current traffic/marker are fail closed', async () => {
  for (const bad of [
    'repo-id',
    'org-id',
    'branch',
    'main',
    'admin',
    'admin-id',
    'admin-unavailable',
    'deployment',
    'traffic',
    'namespace',
    'route',
    'marker',
  ]) {
    const x = await scenario(bad);
    await assert.rejects(x.read(), /Legacy/);
    assert.deepEqual(x.counts(), [0, 0, 0, 0, 0], bad);
  }
  const x = await scenario('admin-unavailable', 'operator-attested');
  const r = await x.read();
  assert.equal(r.evidence.github.adminMode, 'operator-attested');
  assert.equal(
    x.logs.some((l) => l[1].includes('/collaborators/')),
    false,
  );
  assert.deepEqual(x.counts(), [0, 0, 0, 0, 0]);
});

test('explicit confirmation and fresh digest, independent baseline change, conflict, and CAS race cannot claim ownership', async () => {
  const x = await scenario();
  const r = await x.read();
  await assert.rejects(x.confirm(r, { confirm: false }), /Explicit/);
  await assert.rejects(x.confirm(r, { digest: `sha256:${'f'.repeat(64)}` }), /mismatch/);
  await assert.rejects(x.confirm(r, { now: x.now + 301000 }), /expired/);
  x.setBad('marker');
  await assert.rejects(x.confirm(r), /baseline/);
  x.setBad('');
  const registry = {
    legacyAdoptionSnapshot: (id) => x.store.legacyAdoptionSnapshot(id),
    adoptLegacyGame: async (e, d) => {
      x.db
        .prepare('INSERT INTO games VALUES (?,?,?,?,?,?,?,?)')
        .run(gameId, 'Race', repo, 'other', 'ready', null, null, null);
      return x.store.adoptLegacyGame(e, d);
    },
  };
  await assert.rejects(x.confirm(r, { registry }), /state changed/);
  assert.deepEqual(x.counts(), [1, 0, 0, 0, 0]);
  const y = await scenario(),
    preview = await y.read();
  y.db.prepare('INSERT INTO trusted_releases(game_id,phase) VALUES (?,?)').run(gameId, 'DEPLOYING');
  await assert.rejects(y.confirm(preview), /state changed/);
  assert.deepEqual(y.counts(), [0, 0, 1, 0, 0]);
});

test('audit write failure rolls back owner and creation together', async () => {
  const x = await scenario(),
    r = await x.read();
  x.db.exec(
    "CREATE TRIGGER force_audit_failure BEFORE INSERT ON legacy_game_adoptions BEGIN SELECT RAISE(ABORT,'test audit failure'); END;",
  );
  await assert.rejects(x.confirm(r), /test audit failure/);
  assert.deepEqual(x.counts(), [0, 0, 0, 0, 0]);
});

test('operator policy or registration changes after preview invalidate confirmation without writing owner', async () => {
  const x = await scenario(),
    r = await x.read();
  x.config.LEGACY_GAME_ADOPTION = JSON.stringify({
    ...x.policy,
    admin: { ...x.policy.admin, evidenceDigest: `sha256:${'f'.repeat(64)}` },
  });
  await assert.rejects(x.confirm(r), /mismatch/);
  assert.deepEqual(x.counts(), [0, 0, 0, 0, 0]);
  const y = await scenario(),
    p = await y.read();
  y.config.TRUSTED_PUBLISHER_REGISTRATIONS = JSON.stringify([
    { ...registration, target: { ...target, routeId: 'a'.repeat(32) } },
  ]);
  await assert.rejects(y.confirm(p), /registration/);
  assert.deepEqual(y.counts(), [0, 0, 0, 0, 0]);
});

test('owner adoption can read and confirm exact reviewed second-shard target; malformed later shard blocks', async () => {
  const x = await scenario();
  const other = {
    ...registration,
    gameId: 'other-game',
    repoId: 999,
    target: {
      ...target,
      workerName: 'proother',
      routePattern: 'other-game.progamestore.online/*',
      routeId: '9'.repeat(32),
      bindings: ['ASSETS'],
      bindingResources: [{ name: 'ASSETS', type: 'assets' }],
    },
  };
  x.config.TRUSTED_PUBLISHER_REGISTRATIONS_2 = x.config.TRUSTED_PUBLISHER_REGISTRATIONS;
  x.config.TRUSTED_PUBLISHER_REGISTRATIONS = JSON.stringify([other]);
  const read = await x.read();
  assert.equal(read.status, 'READY_FOR_CONFIRMATION');
  x.config.TRUSTED_PUBLISHER_REGISTRATIONS_3 = '{';
  await assert.rejects(x.confirm(read), /registration/);
  assert.deepEqual(x.counts(), [0, 0, 0, 0, 0]);
  delete x.config.TRUSTED_PUBLISHER_REGISTRATIONS_3;
  assert.equal((await x.confirm(read)).status, 'ADOPTED');
  assert.deepEqual(x.counts(), [1, 1, 0, 1, 1]);
});

test('only the two exact new legacy repo identities are admitted for a fresh operator-pinned policy', async () => {
  const names = { 'kpop-world': 'K-pop World', 'pop-world': 'Pop World' };
  for (const [id, name] of Object.entries(names)) {
    assert.deepEqual(knownLegacyGame(id), { id, name, repo: `progamestore-online/${id}` });
    const x = await scenario('', 'github-readback', id);
    assert.equal(loadLegacyAdoptionPolicy(x.config, x.now)?.gameId, id);
    // A source identity or catalogue admission alone cannot establish ownership.
    await assert.rejects(x.read('wrong-subject'), /not available/);
    await assert.rejects(
      x.read(owner, id === 'kpop-world' ? 'pop-world' : 'kpop-world'),
      /not available/,
    );
    assert.equal(x.logs.length, 0);
    const r = await x.read();
    assert.equal(r.status, 'READY_FOR_CONFIRMATION');
    assert.equal(r.evidence.gameId, id);
    assert.equal(r.evidence.github.repoId, x.policy.repoId);
    assert.equal(r.evidence.github.repoOwnerId, x.policy.repoOwnerId);
    assert.ok(x.logs.some(([, path]) => path === `/repos/progamestore-online/${id}`));
    assert.ok(
      x.logs.some(
        ([host, path]) => host === `${id}.progamestore.online` && path === '/pgs-build-id.txt',
      ),
    );
    assert.deepEqual(x.counts(), [0, 0, 0, 0, 0]);
    assert.equal(
      loadLegacyAdoptionPolicy(
        {
          LEGACY_GAME_ADOPTION: JSON.stringify({
            ...x.policy,
            baseline: { ...x.policy.baseline, sourceSha: sourceSha.slice(0, 7) },
          }),
        },
        x.now,
      ),
      null,
    );
    x.setBad('short-marker');
    await assert.rejects(x.confirm(r), /baseline/);
    assert.deepEqual(x.counts(), [0, 0, 0, 0, 0]);
    for (const bad of ['repo-id', 'org-id', 'admin-id', 'main', 'marker']) {
      const y = await scenario(bad, 'github-readback', id);
      await assert.rejects(y.read(), /Legacy/);
      assert.deepEqual(y.counts(), [0, 0, 0, 0, 0]);
    }
    const short = await scenario('short-marker', 'github-readback', id);
    await assert.rejects(short.read(), /baseline/);
    assert.deepEqual(short.counts(), [0, 0, 0, 0, 0]);
    // Positive confirmation is confined to the independent in-memory fixture;
    // each candidate uses its own exact existing repo and no release/creation job.
    const confirmed = await scenario('', 'github-readback', id);
    const observation = await confirmed.read();
    assert.deepEqual(confirmed.counts(), [0, 0, 0, 0, 0]);
    assert.equal((await confirmed.confirm(observation)).status, 'ADOPTED');
    const gameRecord = confirmed.db.prepare('SELECT * FROM games').get();
    assert.deepEqual(
      [gameRecord.id, gameRecord.name, gameRecord.repo, gameRecord.owner_id],
      [id, name, `progamestore-online/${id}`, owner],
    );
    assert.deepEqual(confirmed.counts(), [1, 1, 0, 1, 1]);
    assert.equal((await confirmed.store.getRelease(id)).receipt, null);
  }
  for (const id of [
    'chess',
    'minecrast',
    'roblix',
    'meme-garden',
    'venue-studio',
    'kpop',
    'other-game',
    'Kpop-world',
    'pop-world-next',
    '__proto__',
    'constructor',
  ]) {
    assert.equal(knownLegacyGame(id), null, id);
    const x = await scenario();
    assert.equal(
      loadLegacyAdoptionPolicy(
        { LEGACY_GAME_ADOPTION: JSON.stringify({ ...x.policy, gameId: id }) },
        x.now,
      ),
      null,
    );
  }
});
