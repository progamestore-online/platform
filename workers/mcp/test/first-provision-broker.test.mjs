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
function fixture() {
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
  const { creationId, ownerId, ...operator } = input;
  const ledger = new PendingProvisionLedger(store, {
    operatorPolicy: () => operator,
    staticConfig: () => ({}),
    registry: () => true,
  });
  let state = ledger.reserve(input);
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
    aud: 'https://mcp.progamestore.online/release',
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
