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
const { DurableFirstWorkerFence, reserveFirstWorker } = await import(
  '../src/first-provision-broker.ts'
);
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
    ['assets/pgs-build-id.txt', `${source}\n`],
    ['assets/index.html', '<html>test</html>'],
  ];
  const hashes = Object.fromEntries(entries.map(([n, v]) => [n, hash(v)]));
  if (bad === 'proof') hashes['assets/index.html'] = 'f'.repeat(64);
  entries.push([
    'assets/pgs-release-proof.json',
    `${JSON.stringify({ source_sha: source, sha256: hashes })}\n`,
  ]);
  const archive = zip(entries),
    digest = `sha256:${hash(archive)}`;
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
    const path = u.pathname.replace(`/repos/${p.repository}`, '');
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
    if (path === `/contents/${p.callerPath}`)
      return Response.json({
        type: 'file',
        path: p.callerPath,
        sha: bad === 'caller' ? 'e'.repeat(40) : p.callerBlob,
      });
    if (path === `/contents/${p.buildPath}`)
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
    throw new Error(`Unexpected mock GitHub route: ${path}`);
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
  return {
    fetcher,
    body,
    provider,
    files: Object.fromEntries(entries.map(([name, value]) => [name, Buffer.from(value)])),
  };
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

const { FirstReceiptLedger } = await import('../src/first-receipt-ledger.ts');
const versionId = '11111111-1111-4111-8111-111111111111';
const deploymentId = '22222222-2222-4222-8222-222222222222';
const routeId = '4'.repeat(32);
const namespaceId = '5'.repeat(32);
const deployedAt = '2027-01-01T00:00:00.000Z';
async function finalFixture(bad = '', missingCheckpoint = false) {
  const f = fixture(),
    s = scenario(f.p);
  await launch(f, s);
  const worker = phase(f.db);
  const manifestHash = worker.intent.build.assetManifestSha256;
  f.db.exec(`CREATE TABLE games(id TEXT PRIMARY KEY,repo TEXT,owner_id TEXT);
    CREATE TABLE creations(creation_id TEXT PRIMARY KEY,game_id TEXT,owner_id TEXT,repo_id INTEGER,template TEXT,state TEXT,owner_step TEXT);
    CREATE TABLE trusted_releases(game_id TEXT PRIMARY KEY,phase TEXT,artifact_sha TEXT,deployment_id TEXT,deployed_at TEXT,evidence TEXT);
    CREATE TABLE trusted_release_history(game_id TEXT,source_sha TEXT,receipt TEXT,successor_attempt_id TEXT,PRIMARY KEY(game_id,source_sha));
    CREATE TABLE trusted_release_abandonments(game_id TEXT);
    CREATE TABLE legacy_game_adoptions(game_id TEXT);`);
  f.db.prepare('INSERT INTO games VALUES(?,?,?)').run(f.p.gameId, f.p.repository, f.p.ownerId);
  f.db
    .prepare('INSERT INTO creations VALUES(?,?,?,?,?,?,?)')
    .run(f.p.creationId, f.p.gameId, f.p.ownerId, repoId, f.p.template, 'complete', 'done');
  const checkpoint = {
    gameId: f.p.gameId,
    creationId: f.p.creationId,
    attemptId: worker.intent.attemptId,
    pendingRevision: f.state.revision,
    workerRevision: worker.revision,
    workerId: worker.worker.id,
    build: worker.intent.build,
    versionId,
    deploymentId,
    deployedAt,
    routeId,
    namespaceId,
    assetManifestSha256: bad === 'forged-manifest' ? '9'.repeat(64) : manifestHash,
  };
  const config = {};
  const authz = {
    staticConfig: () => config,
    operatorConfig: () => ({
      enabled: true,
      accountId: f.p.accountId,
      zoneId: f.p.zoneId,
      workerId,
      routeId,
      updateCredentialMode: 'separate-central-updater',
      updateCredentialAccess: 'verified-for-exact-worker',
      allowGitHubArtifactStoragePool: true,
    }),
    gameScopedAppReadToken: async () => 'app-read-mock',
  };
  let reads = 0;
  const provider = {
    ownerWorkerById: async (account, id) => {
      assert.equal(account, f.p.accountId);
      assert.equal(id, workerId);
      reads++;
      return {
        accountId: account,
        id: bad === 'worker' || (bad === 'drift' && reads > 1) ? '9'.repeat(32) : id,
        name: f.p.workerName,
        tags: [`pgs-provision-${worker.intent.attemptId}`],
        deployedAt,
        workersDevEnabled: false,
        previewsEnabled: false,
      };
    },
    versionById: async (account, id, version) => {
      assert.equal(version, versionId);
      return {
        accountId: account,
        workerId: id,
        id: version,
        number: 1,
        mainModule: 'worker.js',
        compatibilityDate: '2026-05-01',
        compatibilityFlags: [],
        migrationTag: 'v1',
        assetConfig: {
          html_handling: 'auto-trailing-slash',
          not_found_handling: 'single-page-application',
          run_worker_first: false,
        },
        assetManifestSha256:
          bad === 'manifest' || bad === 'forged-manifest' ? '9'.repeat(64) : manifestHash,
        bindings: [
          { type: 'assets', name: 'ASSETS' },
          {
            type: 'durable_object_namespace',
            name: f.p.binding,
            class_name: bad === 'class' ? 'Wrong' : f.p.className,
            namespace_id: bad === 'binding' ? '9'.repeat(32) : namespaceId,
            ...(bad === 'foreign-do' ? { script_name: 'foreign-worker' } : {}),
          },
        ],
        modules: [
          {
            name: 'worker.js',
            contentType: 'application/javascript+module',
            bytes: bad === 'module' ? Buffer.from('foreign') : s.files['modules/worker.js'],
          },
        ],
      };
    },
    completeVersionHistory: async (account, id) => ({
      accountId: account,
      workerId: id,
      complete: true,
      versions:
        bad === 'version-history'
          ? [
              { id: versionId, number: 1 },
              { id: crypto.randomUUID(), number: 2 },
            ]
          : [{ id: versionId, number: 1 }],
    }),
    completeDeploymentHistory: async (account, id) => ({
      accountId: account,
      workerId: id,
      complete: true,
      deployments: [
        {
          id: deploymentId,
          createdAt: deployedAt,
          versions: [{ id: versionId, percentage: bad === 'partial' ? 50 : 100 }],
        },
      ],
    }),
    completeRouteInventory: async (zone) => ({
      zoneId: zone,
      complete: true,
      routes: [
        {
          id: routeId,
          pattern: f.p.routePattern,
          script: bad === 'route' ? 'foreign' : f.p.workerName,
        },
        ...(bad === 'overlap'
          ? [
              {
                id: '9'.repeat(32),
                pattern: `https://${f.p.gameId}.progamestore.online/private/*`,
                script: 'foreign',
              },
            ]
          : []),
      ],
    }),
    completeNamespaceInventory: async (account, id) => ({
      accountId: account,
      workerId: id,
      complete: true,
      namespaces: [
        {
          id: bad === 'namespace' ? '9'.repeat(32) : namespaceId,
          workerId: id,
          className: f.p.className,
          storage: 'sqlite',
        },
      ],
    }),
    publicAsset: async (url, maxBytes) => {
      const path = new URL(url).pathname.slice(1);
      const bytes = s.files[`assets/${path}`];
      assert.equal(maxBytes, bytes.byteLength);
      return {
        url:
          bad === 'asset-path' && path === 'index.html'
            ? url.replace('index.html', 'wrong.html')
            : url,
        status: bad === 'asset-missing' && path === 'index.html' ? 404 : 200,
        redirected: bad === 'redirect' || (bad === 'asset-redirect' && path === 'index.html'),
        bytes:
          (bad === 'marker' && path === 'pgs-build-id.txt') ||
          (bad === 'proof' && path === f.p.proofPath)
            ? Buffer.from('foreign')
            : bad === 'asset' && path === 'index.html'
              ? Buffer.alloc(bytes.byteLength, 120)
              : bad === 'asset-size' && path === 'index.html'
                ? Buffer.concat([bytes, Buffer.from('x')])
                : bytes,
      };
    },
  };
  const ledger = new FirstReceiptLedger(f.store, f.ledger, authz, provider);
  // This row is ONLY synthetic test data. Production phase3 never writes it.
  if (!missingCheckpoint)
    f.db
      .prepare('INSERT INTO first_provider_publication VALUES(?,?,?,?,?)')
      .run(f.p.gameId, f.p.creationId, 'PROVIDER_EFFECTS_VERIFIED', 7, JSON.stringify(checkpoint));
  return { ...f, s, worker, checkpoint, config, authz, provider, final: ledger };
}
async function finalize(f, claims = {}, raw = f.s.body, fetcher = f.s.fetcher) {
  return f.final.finalize(f.p.gameId, f.p.creationId, raw, await auth(f.p, claims), fetcher);
}
function counts(f) {
  return ['dynamic_release_registrations', 'trusted_releases', 'first_receipt_audit'].map(
    (table) => f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,
  );
}
function staticRecord(f, record, patch = {}) {
  const copy = structuredClone(record.registration);
  return {
    ...copy,
    gameId: 'static-game',
    repoId: 999,
    target: {
      ...copy.target,
      workerName: 'static-worker',
      routePattern: 'static-game.progamestore.online/*',
      routeId: '8'.repeat(32),
      bindingResources: [
        { type: 'assets', name: 'ASSETS' },
        {
          type: 'durable_object_namespace',
          name: f.p.binding,
          class_name: f.p.className,
          script_name: 'static-worker',
          namespace_id: '8'.repeat(32),
        },
      ],
    },
    ...patch,
  };
}
test('future verified checkpoint + real signed build + exact provider/public readbacks atomically finalize; replay is idempotent', async () => {
  const f = await finalFixture();
  assert.deepEqual(counts(f), [0, 0, 0]);
  const result = await finalize(f);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.receipt.evidence.versionId, versionId);
  assert.equal(result.receipt.deploymentId, deploymentId);
  assert.deepEqual(counts(f), [1, 1, 1]);
  assert.equal(
    f.db.prepare('SELECT phase,revision FROM first_provider_publication').get().phase,
    'FINALIZED',
  );
  assert.equal(f.final.resolve(f.p.gameId).workerId, workerId);
  assert.equal(
    f.final.resolve(f.p.gameId).registration.target.bindingResources[1].namespace_id,
    namespaceId,
  );
  assert.deepEqual(await finalize(f), result);
  assert.deepEqual(counts(f), [1, 1, 1]);
});
test('without future provider checkpoint no first receipt is reachable, including actual phase3 empty Worker', async () => {
  const f = await finalFixture('', true);
  await assert.rejects(finalize(f), /effects not verified/);
  assert.deepEqual(counts(f), [0, 0, 0]);
  assert.equal(f.final.resolve(f.p.gameId), null);
});
test('bad OIDC, stale source, fake artifact and provider identity/route/namespace/proof failures never write a receipt', async () => {
  for (const bad of [
    'oidc',
    'source',
    'artifact',
    'worker',
    'drift',
    'class',
    'binding',
    'foreign-do',
    'manifest',
    'forged-manifest',
    'asset',
    'asset-size',
    'asset-path',
    'asset-missing',
    'asset-redirect',
    'module',
    'version-history',
    'partial',
    'route',
    'overlap',
    'namespace',
    'redirect',
    'marker',
    'proof',
  ]) {
    const f = await finalFixture(bad);
    const raw = { ...f.s.body };
    if (bad === 'source') raw.sourceSha = 'f'.repeat(40);
    if (bad === 'artifact') raw.artifactDigest = `sha256:${'f'.repeat(64)}`;
    await assert.rejects(finalize(f, bad === 'oidc' ? { repository_owner_id: '1' } : {}, raw));
    assert.deepEqual(counts(f), [0, 0, 0], bad);
    assert.equal(f.final.resolve(f.p.gameId), null, bad);
  }
});
test('operator authority unavailable, changed pending/worker fence, owner and checkpoint mismatch all block', async () => {
  for (const bad of ['authority', 'pending', 'worker', 'owner', 'checkpoint']) {
    const f = await finalFixture();
    if (bad === 'authority') f.authz.operatorConfig = () => null;
    if (bad === 'pending') f.db.exec('UPDATE pending_provision_targets SET revision=revision+1');
    if (bad === 'worker') f.db.exec('UPDATE first_worker_provision SET revision=revision+1');
    if (bad === 'owner') f.db.exec("UPDATE games SET owner_id='foreign'");
    if (bad === 'checkpoint')
      f.db
        .prepare('UPDATE first_provider_publication SET state=?')
        .run(JSON.stringify({ ...f.checkpoint, attemptId: crypto.randomUUID() }));
    await assert.rejects(finalize(f));
    assert.deepEqual(counts(f), [0, 0, 0]);
  }
});
test('static registrations take precedence; cross-game repo/worker/route/namespace collision fails; malformed dynamic never harms static', async () => {
  const f = await finalFixture();
  await finalize(f);
  const match = f.final.resolve(f.p.gameId);
  const staticSame = match.registration;
  f.config.TRUSTED_PUBLISHER_REGISTRATIONS = JSON.stringify([staticSame]);
  assert.equal(f.final.resolve(f.p.gameId).source, 'static');
  f.db.exec("UPDATE dynamic_release_registrations SET state='bad'");
  assert.equal(f.final.resolve(f.p.gameId).source, 'static');
  f.config.TRUSTED_PUBLISHER_REGISTRATIONS = 'malformed';
  assert.equal(f.final.resolve(f.p.gameId), null);
  for (const kind of ['repo', 'worker', 'route', 'namespace']) {
    const other = await finalFixture();
    // Derive exact candidate from a separate successful fixture only; no real provider.
    const prototype = await finalFixture();
    await finalize(prototype);
    const existing = prototype.final.resolve(prototype.p.gameId);
    const staticReg = staticRecord(other, existing);
    if (kind === 'repo') staticReg.repoId = repoId;
    if (kind === 'worker') staticReg.target.workerName = other.p.workerName;
    if (kind === 'route') staticReg.target.routeId = routeId;
    if (kind === 'namespace') staticReg.target.bindingResources[1].namespace_id = namespaceId;
    other.config.TRUSTED_PUBLISHER_REGISTRATIONS = JSON.stringify([staticReg]);
    await assert.rejects(finalize(other));
    assert.deepEqual(counts(other), [0, 0, 0]);
    assert.equal(other.final.resolve('static-game').source, 'static');
  }
});
test('first receipt audit failure rolls back dynamic registration, receipt and finalization CAS', async () => {
  const f = await finalFixture();
  f.db.exec(
    "CREATE TRIGGER reject_first_audit BEFORE INSERT ON first_receipt_audit BEGIN SELECT RAISE(ABORT,'audit unavailable'); END",
  );
  await assert.rejects(finalize(f), /audit unavailable/);
  assert.deepEqual(counts(f), [0, 0, 0]);
  assert.equal(
    f.db.prepare('SELECT phase FROM first_provider_publication').get().phase,
    'PROVIDER_EFFECTS_VERIFIED',
  );
});
test('existing release/history rows are never overwritten; later legitimate history preserves dynamic lookup', async () => {
  for (const table of [
    'trusted_releases',
    'trusted_release_history',
    'trusted_release_abandonments',
    'legacy_game_adoptions',
  ]) {
    const f = await finalFixture();
    if (table === 'trusted_releases')
      f.db
        .prepare("INSERT INTO trusted_releases(game_id,phase) VALUES(?,'CREATED')")
        .run(f.p.gameId);
    else if (table === 'trusted_release_history')
      f.db
        .prepare('INSERT INTO trusted_release_history VALUES(?,?,?,?)')
        .run(f.p.gameId, source, 'old', crypto.randomUUID());
    else f.db.prepare(`INSERT INTO ${table} VALUES(?)`).run(f.p.gameId);
    await assert.rejects(finalize(f), /Existing release history/);
    assert.equal(f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 1);
    assert.equal(
      f.db.prepare('SELECT count(*) AS n FROM dynamic_release_registrations').get().n,
      0,
    );
  }
  const f = await finalFixture(),
    result = await finalize(f);
  f.db
    .prepare('INSERT INTO trusted_release_history VALUES(?,?,?,?)')
    .run(f.p.gameId, source, JSON.stringify(result.receipt), crypto.randomUUID());
  f.db
    .prepare('UPDATE trusted_releases SET artifact_sha=?,deployment_id=?')
    .run('f'.repeat(40), crypto.randomUUID());
  assert.equal(f.final.resolve(f.p.gameId).source, 'dynamic');
  f.db.exec('DELETE FROM trusted_release_history');
  assert.equal(f.final.resolve(f.p.gameId), null);
});

test('readback unavailable, final source movement, namespace drift or exact provider CAS change leave all rows untouched', async () => {
  for (const bad of ['unavailable', 'moved-main', 'namespace-drift', 'provider-cas']) {
    const f = await finalFixture();
    let n = 0;
    if (bad === 'unavailable')
      f.provider.versionById = async () => {
        throw new Error('Unavailable');
      };
    if (bad === 'namespace-drift') {
      const old = f.provider.completeNamespaceInventory;
      f.provider.completeNamespaceInventory = async (...args) => {
        const value = await old(...args);
        if (++n > 1) value.namespaces[0].id = '9'.repeat(32);
        return value;
      };
    }
    if (bad === 'provider-cas') {
      const old = f.provider.publicAsset;
      f.provider.publicAsset = async (...args) => {
        f.db.exec('UPDATE first_provider_publication SET revision=revision+1');
        return old(...args);
      };
    }
    let main = 0;
    const fetcher = async (url, init) => {
      if (bad === 'moved-main' && String(url).endsWith('/commits/main') && ++main === 3)
        return Response.json({ sha: 'f'.repeat(40) });
      return f.s.fetcher(url, init);
    };
    await assert.rejects(finalize(f, {}, f.s.body, fetcher));
    assert.deepEqual(counts(f), [0, 0, 0], bad);
  }
});
test('cross-game static collision blocks dynamic lookup and exact first-receipt replay requires immutable audit', async () => {
  const f = await finalFixture();
  await finalize(f);
  const match = f.final.resolve(f.p.gameId);
  const record = staticRecord(f, match);
  record.repoId = repoId;
  f.config.TRUSTED_PUBLISHER_REGISTRATIONS = JSON.stringify([record]);
  assert.equal(f.final.resolve(f.p.gameId), null);
  assert.equal(f.final.resolve('static-game').source, 'static');
  f.config.TRUSTED_PUBLISHER_REGISTRATIONS = undefined;
  f.db.exec("UPDATE first_receipt_audit SET state='bad'");
  assert.equal(f.final.resolve(f.p.gameId), null);
  await assert.rejects(finalize(f), /replay mismatch/);
  assert.deepEqual(counts(f), [1, 1, 1]);
});

test('finalized dynamic registration does not depend on future pending template/pin policy approval', async () => {
  const f = await finalFixture();
  await finalize(f);
  const afterRotation = new FirstReceiptLedger(
    f.store,
    {
      status() {
        throw new Error('Future template changed');
      },
    },
    f.authz,
    f.provider,
  );
  assert.equal(afterRotation.resolve(f.p.gameId).source, 'dynamic');
});

test('canonical manifest digest includes every exact artifact asset and is order-stable, not provider-hash based', async () => {
  const { firstAssetManifest } = await import('../src/first-asset-proof.ts');
  const f = await finalFixture();
  const expected = Object.entries(f.s.files)
    .filter(([path]) => path.startsWith('assets/'))
    .map(([path, bytes]) => ({ path: path.slice(7), size: bytes.byteLength, sha256: hash(bytes) }));
  const manifest = await firstAssetManifest(expected);
  assert.equal(manifest.sha256, f.worker.intent.build.assetManifestSha256);
  assert.deepEqual(manifest.entries, f.worker.intent.build.assets);
  assert.equal((await firstAssetManifest([...expected].reverse())).sha256, manifest.sha256);
  assert.notEqual(
    (await firstAssetManifest(expected.filter((e) => e.path !== f.p.proofPath))).sha256,
    manifest.sha256,
  );
  for (const field of ['path', 'size', 'sha256']) {
    const altered = structuredClone(expected);
    altered[0][field] =
      field === 'path' ? 'other.txt' : field === 'size' ? altered[0].size + 1 : 'f'.repeat(64);
    assert.notEqual((await firstAssetManifest(altered)).sha256, manifest.sha256);
  }
  await assert.rejects(firstAssetManifest([...expected, expected[0]]));
  await assert.rejects(firstAssetManifest([{ ...expected[0], path: '../foreign' }]));
  await assert.rejects(firstAssetManifest([{ ...expected[0], size: 5 * 1024 * 1024 + 1 }]));
  assert.ok(Object.isFrozen(manifest.entries) && Object.isFrozen(manifest.entries[0]));
  const paths = [];
  const old = f.provider.publicAsset;
  f.provider.publicAsset = async (url, maxBytes) => {
    paths.push(new URL(url).pathname.slice(1));
    return old(url, maxBytes);
  };
  await finalize(f);
  assert.deepEqual(
    paths,
    manifest.entries.map((e) => e.path),
  );
});
test('even mutually forged checkpoint, normalized provider manifest and stored build cannot replace real artifact proof', async () => {
  const f = await finalFixture('forged-manifest');
  const wrong = '9'.repeat(64);
  const first = structuredClone(f.worker);
  first.intent.build.assetManifestSha256 = wrong;
  const checkpoint = { ...f.checkpoint, assetManifestSha256: wrong, build: first.intent.build };
  f.db.prepare('UPDATE first_worker_provision SET state=?').run(JSON.stringify(first));
  f.db.prepare('UPDATE first_provider_publication SET state=?').run(JSON.stringify(checkpoint));
  await assert.rejects(finalize(f), /fence mismatched/);
  assert.deepEqual(counts(f), [0, 0, 0]);
});
