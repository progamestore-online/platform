import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { PendingProvisionLedger } = await import('../src/pending-provision.ts');
const {
  DurableFirstWorkerFence,
  assertVacantTarget,
  firstWorkerReadOnlyPlan,
  reserveFirstWorker,
  verifyInitialBuild,
} = await import('../src/first-provision-broker.ts');
const { trustedBuildJobName, trustedBuildRequiredSteps } = await import(
  '../src/trusted-build-scaffold.ts'
);
const key = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...(await exportJWK(key.publicKey)), kid: 'first-provision-test', alg: 'RS256' };
globalThis.fetch = async (url) => {
  assert.equal(String(url), 'https://token.actions.githubusercontent.com/.well-known/jwks');
  return Response.json({ keys: [jwk] });
};
const source = '3'.repeat(40);
const repoId = 1512345678;
const workerId = '7'.repeat(32);
const input = {
  creationId: '20270000-1000-4000-8000-000000000001',
  gameId: 'future-game',
  ownerId: 'verified-owner',
  template: 'template-realtime',
  templateRepoId: 1247095094,
  templateSha: 'bea5c38d5dc26e22cde693041a1935e028b7d801',
  repoOwnerId: 281560872,
  accountId: 'a'.repeat(32),
  zoneId: 'b'.repeat(32),
  buildBlob: 'b'.repeat(40),
  callerBlob: 'c'.repeat(40),
  reusableWorkflowSha: 'd'.repeat(40),
};
function fixture(candidate = input) {
  const db = new DatabaseSync(':memory:');
  const store = {
    sql: {
      exec(query, ...args) {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const value = fn();
        db.exec('COMMIT');
        return value;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  const { creationId, ownerId, ...operator } = candidate;
  const ledger = new PendingProvisionLedger(store, {
    operatorPolicy: () => operator,
    staticConfig: () => ({}),
    registry: () => true,
  });
  let state = ledger.reserve(candidate);
  const p = state.policy;
  const identity = { repoId, repository: p.repository, repoOwnerId: p.repoOwnerId, ref: p.ref };
  for (const evidence of [
    {
      step: 'REPOSITORY',
      ...identity,
      creationId,
      templateRepoId: p.templateRepoId,
      templateSha: p.templateSha,
      sourceSha: '1'.repeat(40),
      provenanceVerified: true,
    },
    {
      step: 'SCAFFOLD',
      ...identity,
      parentSha: '1'.repeat(40),
      sourceSha: '2'.repeat(40),
      buildBlob: p.buildBlob,
      buildPath: p.buildPath,
      legacyDeploymentAbsent: true,
      callerAbsent: true,
    },
    {
      step: 'OWNER',
      ...identity,
      ownerId,
      sourceSha: '2'.repeat(40),
      creationId,
      ownerRecordVerified: true,
    },
    {
      step: 'CALLER',
      ...identity,
      parentSha: '2'.repeat(40),
      sourceSha: source,
      callerBlob: p.callerBlob,
      callerPath: p.callerPath,
      buildBlob: p.buildBlob,
      reusableWorkflowRef: p.reusableWorkflowRef,
      legacyDeploymentAbsent: true,
    },
  ]) {
    const intent = ledger.begin(p.gameId, p.creationId, state.revision, evidence.step).state;
    state = ledger.settle(
      p.gameId,
      p.creationId,
      intent.revision,
      intent.intent.attemptId,
      evidence,
      'readback',
    );
  }
  const fence = new DurableFirstWorkerFence(store);
  return { db, store, ledger, fence, state, p };
}
function hash(data) {
  return createHash('sha256').update(data).digest('hex');
}
function zip(entries) {
  const locals = [],
    dirs = [];
  let offset = 0;
  for (const [path, value] of entries) {
    const filename = Buffer.from(path),
      content = Buffer.from(value),
      local = Buffer.alloc(30),
      central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, filename, content);
    dirs.push(central, filename);
    offset += local.length + filename.length + content.length;
  }
  const body = Buffer.concat(locals),
    directory = Buffer.concat(dirs),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, directory, end]);
}
async function auth(p, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: 'https://token.actions.githubusercontent.com',
    aud: 'pgs-trusted-release',
    sub: `repo:progamestore-online@${p.repoOwnerId}/${p.gameId}@${repoId}:ref:refs/heads/main`,
    iat: now,
    nbf: now - 1,
    exp: now + 300,
    repository: p.repository,
    repository_id: String(repoId),
    repository_owner: 'progamestore-online',
    repository_owner_id: String(p.repoOwnerId),
    ref: 'refs/heads/main',
    event_name: 'workflow_run',
    workflow_ref: `${p.repository}/${p.callerPath}@refs/heads/main`,
    workflow_sha: source,
    sha: source,
    job_workflow_ref: p.reusableWorkflowRef,
    job_workflow_sha: p.reusableWorkflowSha,
    run_id: '8',
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .sign(key.privateKey);
}
function scenario(p, bad = '') {
  const entries = [
    ['modules/worker.js', 'export default {}'],
    ['assets/pgs-build-id.txt', source + '\n'],
    ['assets/index.html', '<html>test</html>'],
  ];
  const hashes = Object.fromEntries(entries.map(([n, v]) => [n, hash(v)]));
  if (bad === 'proof') hashes['assets/index.html'] = 'f'.repeat(64);
  entries.push([
    'assets/pgs-release-proof.json',
    JSON.stringify({ source_sha: source, sha256: hashes }) + '\n',
  ]);
  const archive = zip(entries),
    digest = 'sha256:' + hash(archive);
  const body = { sourceSha: source, buildRunId: 7, artifactId: 9, artifactDigest: digest };
  let mainReads = 0;
  const fetcher = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === 'productionresultssa31.blob.core.windows.net') {
      assert.equal(init.headers, undefined);
      return new Response(archive);
    }
    assert.equal(u.hostname, 'api.github.com');
    assert.equal(init.headers.Authorization, 'Bearer app-read-mock');
    const path = u.pathname.replace('/repos/' + p.repository, '');
    const run = {
      head_sha: source,
      head_branch: 'main',
      repository: { id: repoId },
      head_repository: { id: repoId },
    };
    if (path === '')
      return Response.json({
        id: repoId,
        full_name: p.repository,
        default_branch: 'main',
        archived: false,
        disabled: false,
        description: 'PGS creation ' + p.creationId,
        owner: { id: p.repoOwnerId, login: 'progamestore-online', type: 'Organization' },
        template_repository: {
          id: p.templateRepoId,
          full_name: 'progamestore-online/' + p.template,
        },
      });
    if (path === '/actions/runs/8')
      return Response.json({
        ...run,
        id: 8,
        path: p.callerPath,
        event: 'workflow_run',
        status: 'in_progress',
      });
    if (path === '/commits/main') {
      mainReads++;
      return Response.json({ sha: bad === 'moved' && mainReads > 2 ? 'e'.repeat(40) : source });
    }
    if (path === '/contents/' + p.callerPath)
      return Response.json({
        type: 'file',
        path: p.callerPath,
        sha: bad === 'caller' ? 'e'.repeat(40) : p.callerBlob,
      });
    if (path === '/contents/' + p.buildPath)
      return Response.json({ type: 'file', path: p.buildPath, sha: p.buildBlob });
    if (path === '/actions/runs/7/jobs')
      return Response.json({
        total_count: 1,
        jobs: [
          {
            ...run,
            run_id: 7,
            name: trustedBuildJobName,
            status: 'completed',
            conclusion: 'success',
            steps: trustedBuildRequiredSteps.map((name) => ({
              name,
              status: 'completed',
              conclusion: bad === 'skipped-test' && name === 'Test' ? 'skipped' : 'success',
            })),
          },
        ],
      });
    if (!path)
      return Response.json({ id: repoId, full_name: p.repository, default_branch: 'main' });
    if (path === '/actions/runs/7')
      return Response.json({
        ...run,
        id: 7,
        path: p.buildPath,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      });
    if (path === '/actions/runs/7/artifacts')
      return Response.json({
        total_count: 1,
        artifacts: [
          {
            id: 9,
            name: p.artifactName,
            expired: false,
            size_in_bytes: archive.length,
            digest,
            workflow_run: {
              id: 7,
              repository_id: repoId,
              head_repository_id: repoId,
              head_branch: 'main',
              head_sha: source,
            },
          },
        ],
      });
    if (path === '/actions/artifacts/9/zip')
      return new Response(null, {
        status: 302,
        headers: { location: 'https://productionresultssa31.blob.core.windows.net/zip' },
      });
    throw new Error('Unexpected mock GitHub route: ' + path);
  };
  let worker,
    creates = 0;
  const provider = {
    inventory: async () => ({
      workersComplete: true,
      routesComplete: true,
      workers: worker ? [{ id: worker.id, name: worker.name }] : [],
      routes:
        bad === 'route'
          ? [
              {
                id: '5'.repeat(32),
                pattern: 'https://*.progamestore.online/private/*',
                script: 'foreign',
              },
            ]
          : [],
    }),
    createOnly: async (policy, tag) => {
      creates++;
      if (bad === 'race' || bad === 'lost')
        throw new Error('Create conflict or response uncertain');
      worker = {
        id: workerId,
        name: policy.workerName,
        tags: [tag],
        deployed_on: null,
        subdomain: { enabled: false, previews_enabled: false },
      };
      return worker;
    },
    readEmptyById: async (policy, id) => {
      assert.equal(policy.workerName, worker.name);
      assert.equal(id, worker.id);
      return {
        worker: { ...worker, id: bad === 'readback' ? '8'.repeat(32) : worker.id },
        versionsComplete: true,
        versions: bad === 'version' ? ['foreign'] : [],
        deploymentsComplete: true,
        deployments: [],
        namespacesComplete: true,
        namespaces: [],
      };
    },
    count: () => creates,
  };
  return { fetcher, body, provider };
}
const phase = (db) =>
  JSON.parse(db.prepare('SELECT state FROM first_worker_provision').get().state);
function authority(p, overrides = {}) {
  return {
    operatorConfig: () => ({
      enabled: true,
      accountId: p.accountId,
      zoneId: p.zoneId,
      provisionCredentialMode: 'separate-central-provisioner',
      updateCredentialMode: 'separate-central-updater',
      allowGitHubArtifactStoragePool: true,
      ...overrides,
    }),
    gameScopedAppReadToken: async (game) => {
      assert.equal(game, p.gameId);
      return 'app-read-mock';
    },
  };
}
async function launch(f, s, claims = {}, a = authority(f.p)) {
  return reserveFirstWorker(
    f.ledger,
    f.p.gameId,
    f.p.creationId,
    s.body,
    await auth(f.p, claims),
    a,
    s.fetcher,
    f.fence,
    s.provider,
  );
}

test('real OIDC and actual ZIP proof are verified; create-only fenced Worker is never called live', async () => {
  const f = fixture(),
    s = scenario(f.p);
  const result = await launch(f, s);
  assert.deepEqual(result, {
    status: 'WORKER_RESERVED_NOT_LIVE',
    workerId,
    next: 'BLOCKED_PROVIDER_BOUNDARY',
  });
  assert.equal(s.provider.count(), 1);
  assert.equal(phase(f.db).phase, 'WORKER_RESERVED_NOT_LIVE');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM first_worker_provision_audit').get().n, 3);
  assert.equal(f.ledger.status(f.p.gameId, f.p.creationId).phase, 'AWAITING_FIRST_RELEASE');
  assert.equal(firstWorkerReadOnlyPlan(f.p).ready, false);
  assert.equal(firstWorkerReadOnlyPlan(f.p).workerCreate.method, 'POST');
  assert.equal(firstWorkerReadOnlyPlan(f.p).initialVersion.migrations.new_tag, 'v1');
  assert.equal(firstWorkerReadOnlyPlan(f.p).initialVersion.bindings.length, 2);
  await assert.rejects(launch(f, s));
  assert.equal(s.provider.count(), 1);
});
test('forged OIDC, caller blob, skipped test, artifact digest and compiled proof never acquire a fence', async () => {
  for (const bad of ['oidc', 'caller', 'skipped-test', 'digest', 'proof']) {
    const f = fixture(),
      s = scenario(f.p, bad);
    if (bad === 'digest') s.body.artifactDigest = 'sha256:' + 'f'.repeat(64);
    await assert.rejects(launch(f, s, bad === 'oidc' ? { repository_owner_id: '1' } : {}));
    assert.equal(s.provider.count(), 0);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM first_worker_provision').get().n, 0);
  }
});
test('route overlaps, unknown/incomplete inventory, and existing Worker fail closed', async () => {
  const f = fixture(),
    s = scenario(f.p, 'route');
  await assert.rejects(launch(f, s), /occupancy/);
  assert.equal(s.provider.count(), 0);
  for (const inventory of [
    { workersComplete: false, routesComplete: true, workers: [], routes: [] },
    {
      workersComplete: true,
      routesComplete: true,
      workers: [{ id: workerId, name: f.p.workerName }],
      routes: [],
    },
    {
      workersComplete: true,
      routesComplete: true,
      workers: [],
      routes: [{ id: '8'.repeat(32), pattern: '*', script: 'foreign' }],
    },
    {
      workersComplete: true,
      routesComplete: true,
      workers: [],
      routes: [{ id: '8'.repeat(32), pattern: 'unknown?pattern', script: null }],
    },
  ])
    assert.throws(() => assertVacantTarget(f.p, inventory), /occupancy/);
});
test('foreign create race/lost response stays fenced without adoption or blind retry', async () => {
  for (const bad of ['race', 'lost', 'moved']) {
    const f = fixture(),
      s = scenario(f.p, bad);
    await assert.rejects(launch(f, s));
    assert.equal(phase(f.db).phase, 'RECOVERY_REQUIRED');
    assert.equal(phase(f.db).worker, null);
    const n = s.provider.count();
    await assert.rejects(launch(f, s));
    assert.equal(s.provider.count(), n);
  }
});
test('wrong immutable readback or nonempty version retains original checkpoint and recovery lock', async () => {
  for (const bad of ['readback', 'version']) {
    const f = fixture(),
      s = scenario(f.p, bad);
    await assert.rejects(launch(f, s));
    assert.equal(phase(f.db).phase, 'RECOVERY_REQUIRED');
    assert.equal(phase(f.db).worker.id, workerId);
    assert.equal(s.provider.count(), 1);
    await assert.rejects(launch(f, s));
    assert.equal(s.provider.count(), 1);
  }
});
test('durable CAS refuses forged evidence, duplicate acquisition after restart, or changed reservation', async () => {
  const f = fixture(),
    s = scenario(f.p);
  const build = await verifyInitialBuild(
    f.state,
    s.body,
    await auth(f.p),
    'app-read-mock',
    s.fetcher,
    true,
  );
  await assert.rejects(
    f.fence.acquire({ pending: f.state, build: { ...build } }),
    /source mismatch/,
  );
  const altered = structuredClone(f.state);
  altered.completed[0].repoId += 1;
  await assert.rejects(
    f.fence.acquire({ pending: altered, build }),
    /source mismatch|not verified/,
  );
  const intent = await f.fence.acquire({ pending: f.state, build });
  const restarted = new DurableFirstWorkerFence(f.store);
  assert.equal(await restarted.acquire({ pending: f.state, build }), null);
  await assert.rejects(
    restarted.assert({ ...intent, attemptId: crypto.randomUUID() }),
    /fence changed/,
  );
  f.db.exec('UPDATE pending_provision_targets SET revision=revision+1');
  await assert.rejects(restarted.assert(intent), /reservation changed/);
  await restarted.uncertain(intent);
  assert.equal(phase(f.db).phase, 'RECOVERY_REQUIRED');
});

test('no first-provider authority, wrong account/zone, or shared credentials fails before any effect', async () => {
  for (const patch of [
    { enabled: false },
    { accountId: 'f'.repeat(32) },
    { zoneId: 'f'.repeat(32) },
    { provisionCredentialMode: 'shared' },
    { updateCredentialMode: 'shared' },
    { allowGitHubArtifactStoragePool: false },
  ]) {
    const f = fixture(),
      s = scenario(f.p);
    await assert.rejects(launch(f, s, {}, authority(f.p, patch)), /authority not configured/);
    assert.equal(s.provider.count(), 0);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM first_worker_provision').get().n, 0);
  }
});

const { statefulFirstAdmission, gitBlobIdentity, scopedInventory } = await import(
  '../src/stateful-first-admission.ts'
);
const { wfpFirstReadOnlyPlan, assertWfpVacancy, prepareWfpFirst, wfpDispatcherPreservationPlan } =
  await import('../src/wfp-stateful-first.ts');
const { renderTrustedBuildWorkflow } = await import('../src/trusted-build-scaffold.ts');
const { renderStatefulFirstCaller } = await import('../src/stateful-first-admission.ts');
function canonicalContext(f) {
  f.db.exec(`
    CREATE TABLE games(id TEXT,repo TEXT,owner_id TEXT,state TEXT);
    CREATE TABLE creations(creation_id TEXT,game_id TEXT,owner_id TEXT,template TEXT,repo_id INTEGER,state TEXT,error TEXT,reserve_step TEXT,repo_step TEXT,scaffold_step TEXT,owner_step TEXT);
    CREATE TABLE legacy_game_adoptions(game_id TEXT,repo_id INTEGER);
    CREATE TABLE trusted_releases(game_id TEXT);
    CREATE TABLE trusted_release_history(game_id TEXT);
    CREATE TABLE first_provider_publication(game_id TEXT);
    CREATE TABLE dynamic_release_registrations(game_id TEXT,repo_id INTEGER,worker_key TEXT,state TEXT);
  `);
  f.db
    .prepare('INSERT INTO games VALUES(?,?,?,?)')
    .run(input.gameId, 'progamestore-online/' + input.gameId, input.ownerId, 'ready');
  f.db
    .prepare('INSERT INTO creations VALUES(?,?,?,?,?,?,NULL,?,?,?,?)')
    .run(
      input.creationId,
      input.gameId,
      input.ownerId,
      input.template,
      repoId,
      'complete',
      'done',
      'done',
      'done',
      'done',
    );
  const operator = {
    enabled: true,
    profile: 'stateful-first-v1',
    mode: 'mock-only',
    authorizationId: input.creationId,
    expiresAt: Date.now() + 60000,
    accountId: input.accountId,
    zoneId: input.zoneId,
    provisionCredentialMode: 'separate-central-provisioner',
    updateCredentialMode: 'separate-central-updater',
    reusableWorkflowSha: input.reusableWorkflowSha,
    allowGitHubArtifactStoragePool: true,
    reviewedTemplates: [
      {
        template: input.template,
        templateRepoId: input.templateRepoId,
        templateSha: input.templateSha,
      },
    ],
    protectedSlugs: [],
    approvedWildcardDnsId: '9'.repeat(32),
  };
  const wfp = {
    profile: 'stateful-wfp-first-v1',
    mode: 'mock-only',
    authorizationId: input.creationId,
    expiresAt: operator.expiresAt,
    accountId: input.accountId,
    zoneId: input.zoneId,
    namespaceId: 'f174e90a-fafe-4643-bbbc-4a0ed4fc8415',
    namespaceName: 'mock-games',
    trustedWorkers: false,
    tokenMode: 'single-namespace-editor-only',
    exclusiveWriter: true,
    scopeReceiptSha256: 'e'.repeat(64),
    dispatcherWorker: 'games-dispatcher',
    dispatcherRouteId: '8'.repeat(32),
    dispatcherBinding: 'GAMES',
    dispatcherPattern: '*.progamestore.online/*',
  };
  const ctx = {
    storage: f.store,
    operatorConfig: () => operator,
    staticConfig: () => ({}),
    staticClaims: () => ({ complete: true, claims: [] }),
    wfpOperatorConfig: () => wfp,
  };
  return { ctx, operator, wfp };
}
function occupancy(wfp) {
  return {
    accountId: input.accountId,
    namespaceId: wfp.namespaceId,
    namespaceName: wfp.namespaceName,
    trustedWorkers: false,
    scriptsComplete: true,
    scripts: [],
    dispatcher: {
      worker: wfp.dispatcherWorker,
      routeId: wfp.dispatcherRouteId,
      binding: 'GAMES',
      namespaceName: wfp.namespaceName,
    },
    hostClaimsComplete: true,
    hostClaims: [],
    baseline: {
      accountId: input.accountId,
      zoneId: input.zoneId,
      workersComplete: true,
      routesComplete: true,
      customDomainsComplete: true,
      dnsComplete: true,
      namespacesComplete: true,
      workers: [],
      routes: [
        { id: wfp.dispatcherRouteId, pattern: wfp.dispatcherPattern, script: wfp.dispatcherWorker },
      ],
      customDomains: [],
      dns: [{ id: '9'.repeat(32), name: '*.progamestore.online' }],
      namespaces: [],
    },
  };
}
async function canonicalFixture() {
  const candidate = {
    ...input,
    buildBlob: await gitBlobIdentity(renderTrustedBuildWorkflow(input.gameId)),
    callerBlob: await gitBlobIdentity(
      renderStatefulFirstCaller(input.gameId, input.reusableWorkflowSha),
    ),
  };
  const f = fixture(candidate),
    context = canonicalContext(f);
  return { ...f, ...context };
}
test('canonical first admission derives blobs and refuses registry, scope and static claim drift', async () => {
  const { ctx, operator, db } = await canonicalFixture();
  const result = await statefulFirstAdmission(ctx, input.gameId, input.creationId);
  const bytes = Buffer.from(renderTrustedBuildWorkflow(input.gameId));
  assert.equal(
    result.policy.buildBlob,
    createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex'),
  );
  db.prepare('UPDATE games SET owner_id=?').run('other');
  await assert.rejects(
    () => statefulFirstAdmission(ctx, input.gameId, input.creationId),
    /Canonical/,
  );
  db.prepare('UPDATE games SET owner_id=?').run(input.ownerId);
  await assert.rejects(
    () =>
      statefulFirstAdmission(
        {
          ...ctx,
          staticClaims: () => ({ complete: true, claims: [{ gameId: input.gameId, repoId }] }),
        },
        input.gameId,
        input.creationId,
      ),
    /admission rejected/,
  );
  operator.protectedSlugs.push(input.gameId);
  await assert.rejects(
    () => statefulFirstAdmission(ctx, input.gameId, input.creationId),
    /reserved/,
  );
});
test('WfP namespace plan checks exact route, host, script and complete scoped inventory', async () => {
  const { ctx, wfp } = await canonicalFixture(),
    c = await statefulFirstAdmission(ctx, input.gameId, input.creationId);
  const expected = wfpFirstReadOnlyPlan(c.policy, wfp);
  assert.equal(expected.method, 'PUT');
  assert.equal(expected.semantics, 'upsert-not-atomic-create-only');
  assert.equal(expected.scriptName, 'pgs-' + input.creationId.replaceAll('-', ''));
  assert.deepEqual(expected.metadata.migrations.new_sqlite_classes, ['RoomDO']);
  const v = occupancy(wfp);
  assert.deepEqual(assertWfpVacancy(c, wfp, v), expected);
  assert.throws(
    () =>
      assertWfpVacancy(c, wfp, {
        ...v,
        scripts: [{ name: expected.scriptName, tag: '7'.repeat(32) }],
      }),
    /occupancy/,
  );
  assert.throws(() => assertWfpVacancy(c, wfp, { ...v, scriptsComplete: false }));
  assert.throws(
    () =>
      assertWfpVacancy(c, wfp, {
        ...v,
        baseline: {
          ...v.baseline,
          routes: [
            ...v.baseline.routes,
            { id: '7'.repeat(32), pattern: expected.hostname + '/*', script: 'old' },
          ],
        },
      }),
    /occupancy/,
  );
  assert.throws(
    () =>
      scopedInventory(c.policy, c.operator, {
        ...v.baseline,
        dns: [{ id: '7'.repeat(32), name: expected.hostname }],
      }),
    /occupancy/,
  );
});
test('WfP signed first intent is idempotent, never uploads, and blocks ordinary first acquisition', async () => {
  const f = await canonicalFixture(),
    scenarioRecord = scenario(f.p),
    token = await auth(f.p);
  const provider = { mode: 'mock-only', inventory: async () => occupancy(f.wfp) };
  const args = [
    f.ctx,
    input.gameId,
    input.creationId,
    { gameId: input.gameId, ...scenarioRecord.body },
    token,
    async () => 'app-read-mock',
    scenarioRecord.fetcher,
    provider,
  ];
  const first = await prepareWfpFirst(...args);
  assert.equal(first.disposition, 'FENCED_WITHOUT_PROVIDER_WRITE');
  assert.equal((await prepareWfpFirst(...args)).disposition, 'ALREADY_FENCED');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM wfp_stateful_first_audit').get().n, 1);
  const build = await verifyInitialBuild(
    f.state,
    scenarioRecord.body,
    token,
    'app-read-mock',
    scenarioRecord.fetcher,
    true,
  );
  assert.equal(await f.fence.acquire({ pending: f.state, build }), null);
  await assert.rejects(
    () => prepareWfpFirst(...args.slice(0, -1), { ...provider, mode: 'live' }),
    /refused/,
  );
});

test('WfP wildcard refuses pre-existing custom domains without verified whole-host no-Worker exclusions', async () => {
  const { ctx, wfp } = await canonicalFixture(),
    c = await statefulFirstAdmission(ctx, input.gameId, input.creationId);
  const v = occupancy(wfp),
    h = 'existing.progamestore.online',
    domain = { id: '1'.repeat(32), hostname: h };
  v.baseline.customDomains = [domain];
  const p = wfpDispatcherPreservationPlan(
    scopedInventory(c.policy, c.operator, v.baseline),
    wfp.dispatcherRouteId,
  );
  assert.deepEqual(p.proposedExclusions, [{ hostname: h, pattern: `${h}/*`, script: null }]);
  assert.throws(() => assertWfpVacancy(c, wfp, v), /preservation unresolved/);
  v.baseline.routes.push({ id: '2'.repeat(32), pattern: `${h}/*`, script: 'legacy-worker' });
  assert.throws(() => assertWfpVacancy(c, wfp, v), /preservation unresolved/);
  v.baseline.routes[1].script = null;
  v.baseline.routes.push({
    id: '3'.repeat(32),
    pattern: 'direct.progamestore.online/*',
    script: 'direct-worker',
  });
  assert.equal(
    wfpDispatcherPreservationPlan(
      scopedInventory(c.policy, c.operator, v.baseline),
      wfp.dispatcherRouteId,
    ).existingExclusions.length,
    1,
  );
  assert.doesNotThrow(() => assertWfpVacancy(c, wfp, v));
  v.baseline.routes.push({
    id: '4'.repeat(32),
    pattern: '*.progamestore.online/special/*',
    script: 'legacy-wildcard',
  });
  assert.throws(() => assertWfpVacancy(c, wfp, v), /preservation unresolved/);
});

const { uploadWfpNamespaceFirst } = await import('../src/wfp-namespace-upload.ts');
async function httpFixture(bad = '') {
  const f = await canonicalFixture(),
    s = scenario(f.p),
    oidc = await auth(f.p);
  const plan = wfpFirstReadOnlyPlan(f.p, f.wfp);
  const scope = {
    profile: 'wfp-namespace-upload-v1',
    mode: 'synthetic-only',
    accountId: f.wfp.accountId,
    namespaceId: f.wfp.namespaceId,
    namespaceName: f.wfp.namespaceName,
    scopeReceiptSha256: f.wfp.scopeReceiptSha256,
    authorizationId: f.wfp.authorizationId,
    expiresAt: f.wfp.expiresAt,
    tokenMode: 'single-namespace-editor-only',
    exclusiveWriter: true,
    untrustedNamespace: true,
    hostMappingAbsent: true,
  };
  f.ctx.namespaceUploadConfig = () => scope;
  let script = null,
    moduleContent = '',
    calls = [],
    bucketCount = 0,
    putCount = 0;
  const editor = 'synthetic-wfp-namespace-editor',
    session = 'synthetic-wfp-session',
    completion = 'synthetic-wfp-completion';
  const envelope = (result, status = 200) =>
    Response.json({ success: true, errors: [], messages: [], result }, { status });
  const transport = {
    mode: 'synthetic-only',
    namespaceToken: async () => editor,
    namespaceReadback: async () => ({
      success: true,
      errors: [],
      messages: [],
      result: {
        namespace_id:
          bad === 'namespace-id' ? 'f174e90a-fafe-4643-bbbc-4a0ed4fc8416' : f.wfp.namespaceId,
        namespace_name: f.wfp.namespaceName,
        trusted_workers: false,
        script_count: (script ? 1 : 0) + (bad === 'incomplete-list' ? 1 : 0),
      },
    }),
    occupancy: {
      mode: 'mock-only',
      inventory: async () => {
        const v = occupancy(f.wfp);
        if (script) v.scripts = [{ name: script.id, tag: script.tag }];
        if (bad === 'domain-collision' || (bad === 'post-route-drift' && script))
          v.baseline.customDomains = [
            { id: '6'.repeat(32), hostname: 'protected.progamestore.online' },
          ];
        return v;
      },
    },
    providerFetch: async (url, init) => {
      const u = new URL(String(url)),
        path = u.pathname.replace('/client/v4', '');
      assert.equal(u.hostname, 'api.cloudflare.com');
      assert.equal(init.redirect, 'error');
      const meth = init.method;
      calls.push(meth + ' ' + path);
      const editorCall = !path.endsWith('/assets/upload');
      assert.equal(init.headers.Authorization, 'Bearer ' + (editorCall ? editor : session));
      if (meth === 'GET' && path === plan.scriptPath.slice(0, plan.scriptPath.lastIndexOf('/')))
        return envelope(script ? [{ dispatch_namespace: f.wfp.namespaceName, script }] : []);
      if (meth === 'POST' && path === plan.assetSessionPath) {
        const m = JSON.parse(init.body).manifest,
          keys = Object.values(m).map((x) => x.hash);
        assert.equal(Object.keys(m).length, 3);
        assert.ok(m['/pgs-release-proof.json']);
        assert.equal(
          f.db
            .prepare('SELECT state FROM wfp_namespace_upload')
            .get()
            .state.includes('ASSET_SESSION_WRITE_INTENT'),
          true,
        );
        if (bad === 'shared-token') return envelope({ jwt: editor, buckets: [] });
        if (bad === 'bad-bucket') return envelope({ jwt: session, buckets: [['0'.repeat(32)]] });
        return envelope({
          jwt: session,
          buckets: bad === 'cache-hit' ? [] : [[keys[0]], keys.slice(1)],
        });
      }
      if (meth === 'POST' && path.endsWith('/assets/upload')) {
        assert.equal(u.search, '?base64=true');
        bucketCount++;
        assert.ok(init.body instanceof FormData);
        for (const [k, v] of init.body) {
          assert.match(k, /^[a-f0-9]{32}$/);
          assert.ok(v instanceof Blob);
        }
        return envelope(
          bucketCount === 2 ? { jwt: completion } : {},
          bucketCount === 2 ? 201 : 202,
        );
      }
      if (meth === 'PUT' && path === plan.scriptPath) {
        putCount++;
        assert.equal(
          f.db
            .prepare('SELECT state FROM wfp_namespace_upload')
            .get()
            .state.includes('SCRIPT_PUT_WRITE_INTENT'),
          true,
        );
        const m = JSON.parse(await init.body.get('metadata').text());
        assert.deepEqual(m.migrations, { new_tag: 'v1', new_sqlite_classes: ['RoomDO'] });
        assert.deepEqual(m.bindings, [
          { type: 'assets', name: 'ASSETS' },
          { type: 'durable_object_namespace', name: 'ROOM', class_name: 'RoomDO' },
        ]);
        assert.equal(m.assets.jwt, bad === 'cache-hit' ? session : completion);
        assert.equal(m.assets.config.run_worker_first, false);
        assert.equal(init.body.get('worker.js').type, 'application/javascript+module');
        moduleContent = await init.body.get('worker.js').text();
        assert.equal(moduleContent, 'export default {}');
        script = {
          id: plan.scriptName,
          tag: '8'.repeat(32),
          etag: 'mock-etag',
          migration_tag: 'v1',
          has_assets: true,
          has_modules: true,
          compatibility_date: f.p.compatibilityDate,
          compatibility_flags: [],
          tags: m.tags,
          exports: { RoomDO: { type: 'durable-object', storage: 'sqlite' } },
        };
        if (bad === 'lost-put') throw new Error('synthetic timeout after upload');
        return envelope({ ...script, entry_point: 'worker.js' });
      }
      if (meth === 'GET' && path === plan.scriptPath)
        return envelope({ dispatch_namespace: f.wfp.namespaceName, script });
      if (meth === 'GET' && path === plan.scriptPath + '/bindings')
        return envelope([
          { type: 'assets', name: 'ASSETS' },
          {
            type: 'durable_object_namespace',
            name: 'ROOM',
            class_name: 'RoomDO',
            namespace_id: '2'.repeat(32),
            ...(bad === 'foreign-do' ? { script_name: 'foreign' } : {}),
          },
        ]);
      if (meth === 'GET' && path === plan.scriptPath + '/content') {
        const form = new FormData();
        form.append(
          'worker.js',
          new Blob([bad === 'wrong-module' ? 'not source' : moduleContent], {
            type: 'application/javascript+module',
          }),
          'worker.js',
        );
        return new Response(form);
      }
      throw new Error('unexpected synthetic provider call');
    },
  };
  const invoke = () =>
    uploadWfpNamespaceFirst(
      f.ctx,
      input.gameId,
      input.creationId,
      { gameId: input.gameId, ...s.body },
      oidc,
      async () => 'app-read-mock',
      s.fetcher,
      transport,
    );
  return {
    ...f,
    scope,
    transport,
    invoke,
    count: () => putCount,
    callLog: () => calls,
    readState: () => JSON.parse(f.db.prepare('SELECT state FROM wfp_namespace_upload').get().state),
  };
}
test('synthetic namespaced HTTP adapter uploads exact manifest, buckets and one ES-module PUT, then blocks public receipt', async () => {
  const f = await httpFixture(),
    r = await f.invoke();
  assert.equal(r.status, 'BLOCKED_ASSET_BYTES_AND_PUBLICATION_UNVERIFIED');
  assert.equal(f.count(), 1);
  assert.equal(f.readState().stage, r.status);
  assert.equal(f.callLog().filter((c) => c.startsWith('POST ')).length, 3);
  assert.ok(f.callLog().every((c) => !c.includes('/routes')));
  assert.ok(
    !JSON.stringify(f.db.prepare('SELECT state FROM wfp_namespace_upload_audit').all()).includes(
      'synthetic-wfp-',
    ),
  );
  await assert.rejects(f.invoke);
  assert.equal(f.count(), 1);
  const cached = await httpFixture('cache-hit');
  assert.equal((await cached.invoke()).status, r.status);
  assert.equal(cached.count(), 1);
});
test('namespace HTTP adapter fails closed for scope, incomplete namespace inventory and pre-existing domain collisions', async () => {
  for (const bad of ['namespace-id', 'incomplete-list', 'domain-collision']) {
    const f = await httpFixture(bad);
    await assert.rejects(f.invoke);
    assert.equal(f.callLog().filter((c) => /^(POST|PUT)/.test(c)).length, 0);
  }
  const f = await httpFixture();
  f.scope.mode = 'live';
  await assert.rejects(f.invoke);
  assert.equal(f.callLog().length, 0);
  const old = await canonicalFixture();
  assert.throws(() => wfpFirstReadOnlyPlan(old.p, { ...old.wfp, namespaceId: 'c'.repeat(32) }));
});
test('unknown asset bucket, lost PUT and mismatched DO/module readback stay fenced without replay', async () => {
  for (const bad of [
    'bad-bucket',
    'shared-token',
    'lost-put',
    'foreign-do',
    'wrong-module',
    'post-route-drift',
  ]) {
    const f = await httpFixture(bad);
    await assert.rejects(f.invoke, /fenced/);
    const calls = f.count();
    assert.equal(calls, ['bad-bucket', 'shared-token'].includes(bad) ? 0 : 1);
    assert.equal(f.readState().stage, 'AMBIGUOUS_OR_REJECTED_NO_RETRY');
    await assert.rejects(f.invoke);
    assert.equal(f.count(), calls);
  }
});

test('concurrent exact WfP HTTP attempts can acquire only one durable writer', async () => {
  const f = await httpFixture();
  const results = await Promise.allSettled([f.invoke(), f.invoke()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(f.count(), 1);
});
