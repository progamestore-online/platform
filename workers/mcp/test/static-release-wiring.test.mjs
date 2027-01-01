import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(s,c,n){
 if(s==='cloudflare:workers')return {url:'data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env}}',shortCircuit:true};
 return s.startsWith('.')&&s.endsWith('.js')&&c.parentURL?.includes('/src/')?n(s.slice(0,-3)+'.ts',c):n(s,c);
}`)}`,
);
const { GameRegistry } = await import('../src/game-registry.ts');
const {
  createConfiguredStaticRegistry,
  loadStaticOperatorRegistrations,
  staticRegistryConfigured,
} = await import('../src/static-registry-wiring.ts');
const { wireStaticRelease } = await import('../src/static-release-wiring.ts');
const { installedStaticRuntime } = await import('../src/static-runtime-contract.ts');
const {
  staticBuildSteps,
  staticPackageSteps,
  staticPackageJobName,
  staticBuildWorkflowPath,
  staticReleaseWorkflowPath,
  staticReleaseAudience,
} = await import('../src/static-artifact-admission.ts');
const gameId = 'synthetic-static',
  ownerId = 'synthetic-owner',
  repoId = 123,
  repository = `progamestore-online/${gameId}`;
const sourceSha = 'a'.repeat(40),
  releasingSha = 'b'.repeat(40);
const registration = {
  profile: 'pgs-static-v1',
  gameId,
  ownerId,
  repoId,
  repoOwnerId: 456,
  oidcSubjectMode: 'immutable',
  jobWorkflowSha: 'c'.repeat(40),
  releaseWorkflowBlobSha: 'd'.repeat(40),
  buildWorkflowBlobSha: 'e'.repeat(40),
  buildJobName: 'Build static game',
  navigation: 'spa',
};
const requestBody = {
  gameId,
  sourceSha,
  buildRunId: 7,
  artifactId: 42,
  artifactDigest: `sha256:${'f'.repeat(64)}`,
};
const issuer = 'https://token.actions.githubusercontent.com';
const key = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...(await exportJWK(key.publicKey)), kid: 'wiring-synthetic', alg: 'RS256' };
globalThis.fetch = async (url) => {
  assert.equal(String(url), `${issuer}/.well-known/jwks`);
  return Response.json({ keys: [jwk] });
};
const appKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8',
  format: 'pem',
});
async function signed() {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: staticReleaseAudience,
    sub: 'repo:progamestore-online@456/synthetic-static@123:ref:refs/heads/main',
    iat: now,
    nbf: now - 1,
    exp: now + 300,
    repository,
    repository_id: '123',
    repository_owner: 'progamestore-online',
    repository_owner_id: '456',
    ref: 'refs/heads/main',
    event_name: 'workflow_run',
    workflow_ref: `${repository}/${staticReleaseWorkflowPath}@refs/heads/main`,
    workflow_sha: releasingSha,
    sha: releasingSha,
    job_workflow_ref: `progamestore-online/platform/.github/workflows/pgs-static-publisher.yml@${registration.jobWorkflowSha}`,
    job_workflow_sha: registration.jobWorkflowSha,
    run_id: '8',
  })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .sign(key.privateKey);
}
function req(path, token = 'synthetic') {
  return new Request(`https://mcp.progamestore.online${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(requestBody),
  });
}
function dbFixture(env = {}) {
  const db = new DatabaseSync(':memory:');
  const statements = [];
  const storage = {
    sql: {
      exec(query, ...args) {
        statements.push(query);
        const result = db.prepare(query).all(...args);
        return { toArray: () => result };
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
  const registry = new GameRegistry({ storage }, env);
  // Synthetic completed static scaffold/owner only, no actual game or MCP
  // creation path. Existing live creation templates remain unchanged.
  db.prepare("INSERT INTO games(id,name,repo,owner_id,state) VALUES(?,?,?,?,'ready')").run(
    gameId,
    'Synthetic',
    repository,
    ownerId,
  );
  db.prepare(
    "INSERT INTO creations(creation_id,game_id,name,template,owner_id,state,reserve_step,repo_step,scaffold_step,owner_step,repo_id) VALUES('creation',?,'Synthetic','template-static',?,'complete','done','done','done','done',?)",
  ).run(gameId, ownerId, repoId);
  const tables = () =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'static_publish_%' ORDER BY name")
      .all()
      .map((row) => row.name);
  return { registry, db, storage, statements, tables, close: () => db.close() };
}
function envFixture() {
  const counters = { rpc: 0, bucket: 0, runtime: 0, github: 0, fallback: 0 };
  const bucket = {
    async get() {
      counters.bucket++;
      assert.fail('unexpected private bucket access');
    },
    async put() {
      counters.bucket++;
      assert.fail('unexpected private bucket write');
    },
    async head() {
      counters.bucket++;
      assert.fail('unexpected private bucket read');
    },
  };
  const env = {
    STATIC_PUBLISHER_ENABLED: 'true',
    STATIC_PUBLISHER_REGISTRATIONS: JSON.stringify([registration]),
    STATIC_PUBLISHER_GAMES: bucket,
    GITHUB_APP_ID: '100',
    GITHUB_APP_INSTALLATION_ID: '200',
    GITHUB_APP_PRIVATE_KEY: appKey,
    GAME_REGISTRY: {
      getByName() {
        counters.rpc++;
        assert.fail('unexpected registry namespace access');
      },
    },
  };
  return { env, counters, bucket };
}
const runtime = {
  async assertEligibleOrigin() {},
  async observePrior() {
    return { previous: null, live: null };
  },
  async runAcquired() {
    assert.fail('unexpected static runner');
  },
};

test('actual installed runtime absent: even complete-looking enabled config, private R2 and App cannot initialize GameRegistry static state or dispatch', async () => {
  const { env, counters } = envFixture();
  const f = dbFixture(env);
  try {
    assert.equal(installedStaticRuntime(), undefined);
    assert.ok(loadStaticOperatorRegistrations(env)?.has(gameId));
    assert.equal(staticRegistryConfigured(env), false);
    assert.deepEqual(f.tables(), []);
    const before = f.statements.length;
    for (const call of [
      () => f.registry.staticReadRegistration(gameId),
      () => f.registry.staticReleaseStatus(gameId),
      () => f.registry.staticReadFence(gameId),
      () => f.registry.staticRegisterReviewedGame(registration),
    ])
      await assert.rejects(call(), /Static registry unavailable/);
    assert.deepEqual(f.tables(), []);
    assert.equal(f.statements.length, before, 'uninstalled runtime performs no static SQL');
    const engaged = await wireStaticRelease(req('/static-release'), env, () => {
      assert.fail('should fail closed');
    });
    assert.equal(engaged.status, 503);
    const status = await wireStaticRelease(req('/static-release/status'), env, () => {
      assert.fail('should fail closed');
    });
    assert.equal(status.status, 503);
    assert.equal(counters.rpc, 0);
    assert.equal(counters.bucket, 0);
    assert.deepEqual(f.tables(), []);
    // Existing registry operation continues to work, never initializes static tables.
    const reserved = await f.registry.reserveCreation({
      gameId: 'another-game',
      name: 'Another',
      template: 'template-realtime',
      ownerId: 'owner',
    });
    assert.equal(reserved.gameId, 'another-game');
    assert.deepEqual(f.tables(), []);
  } finally {
    f.close();
  }
});

test('disabled exact static paths and all old/unrecognized paths preserve the exact original request/response and no auth/registry/provider calls', async () => {
  const { env, counters } = envFixture();
  const old = [
    '/release',
    '/release/status',
    '/mcp',
    '/authorize',
    '/token',
    '/register',
    '/v1/published-games',
    '/v1/assets/catalogue',
    '/v1/community/posts',
    '/static-release/other',
  ];
  const originalResponse = new Response('legacy', {
    status: 418,
    headers: { 'X-Test': 'unchanged' },
  });
  for (const [path, cfg] of [
    ...old.map((p) => [p, env]),
    ['/static-release', { ...env, STATIC_PUBLISHER_ENABLED: undefined }],
    ['/static-release/status', { ...env, STATIC_PUBLISHER_ENABLED: 'false' }],
  ]) {
    const request = req(path);
    const r = await wireStaticRelease(
      request,
      cfg,
      (received) => {
        counters.fallback++;
        assert.equal(received, request);
        return originalResponse;
      },
      runtime,
      async () => {
        assert.fail('unexpected auth/network');
      },
    );
    assert.equal(r, originalResponse);
  }
  assert.equal(counters.fallback, old.length + 2);
  assert.equal(counters.rpc, 0);
  assert.equal(counters.bucket, 0);
  const denied = await wireStaticRelease(
    req('/static-release'),
    { ...env, MCP_READ_ONLY: '1' },
    () => {
      assert.fail('read-only must close static path');
    },
    runtime,
  );
  assert.equal(denied.status, 503);
  assert.equal(counters.rpc, 0);
});

test('explicit synthetic runtime still requires valid operator/static-only config, scoped App, private bucket; no legacy token fallback', async () => {
  const { env, counters } = envFixture();
  for (const bad of [
    { ...env, STATIC_PUBLISHER_REGISTRATIONS: undefined },
    { ...env, STATIC_PUBLISHER_REGISTRATIONS: JSON.stringify([registration, registration]) },
    { ...env, TRUSTED_PUBLISHER_REGISTRATIONS: '[' },
    { ...env, STATIC_PUBLISHER_GAMES: undefined },
    { ...env, TRUSTED_PUBLISHER_ARTIFACTS: env.STATIC_PUBLISHER_GAMES },
    { ...env, GITHUB_APP_PRIVATE_KEY: undefined, GITHUB_TOKEN: 'legacy-never-use' },
    { ...env, GITHUB_APP_ID: 'bad' },
  ]) {
    const r = await wireStaticRelease(
      req('/static-release'),
      bad,
      () => {
        assert.fail('enabled but incomplete closed');
      },
      runtime,
      async () => {
        assert.fail('unexpected broker call');
      },
    );
    assert.equal(r.status, 503);
  }
  assert.equal(counters.rpc, 0);
  assert.equal(counters.bucket, 0);
});

test('lazy isolated static schema creation requires explicit trusted operator registration; read/claim cannot mutate missing or partial schema', async () => {
  const { env } = envFixture();
  const f = dbFixture(env);
  try {
    assert.equal(createConfiguredStaticRegistry(f.storage, env), null);
    assert.equal(createConfiguredStaticRegistry(f.storage, env, runtime), null);
    assert.deepEqual(f.tables(), []);
    const ledger = createConfiguredStaticRegistry(f.storage, env, runtime, true);
    assert.ok(ledger);
    assert.deepEqual(f.tables(), [
      'static_publish_attempts',
      'static_publish_history',
      'static_publish_registrations',
    ]);
    assert.equal(await ledger.registerReviewedGame(registration), true);
    const statements = f.statements.length;
    const reader = createConfiguredStaticRegistry(f.storage, env, runtime);
    assert.ok(reader);
    assert.deepEqual(reader.status(gameId), { status: 'CREATED' });
    assert.ok(!f.statements.slice(statements).some((sql) => sql.includes('CREATE TABLE')));
    assert.equal(f.db.prepare('SELECT state FROM games').get().state, 'ready');
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM trusted_releases').get().n, 0);
  } finally {
    f.close();
  }
  const partial = dbFixture(env);
  try {
    partial.db.exec('CREATE TABLE static_publish_registrations(game_id TEXT PRIMARY KEY)');
    assert.equal(createConfiguredStaticRegistry(partial.storage, env, runtime, true), null);
    assert.deepEqual(partial.tables(), ['static_publish_registrations']);
  } finally {
    partial.close();
  }
});

test('synthetic configured internal runtime wires exact same games namespace and async RPC; actual App broker scoped read only, signed status claims nothing', async () => {
  const { env, counters } = envFixture();
  const f = dbFixture(env);
  try {
    const ledger = createConfiguredStaticRegistry(f.storage, env, runtime, true);
    assert.ok(ledger);
    assert.equal(await ledger.registerReviewedGame(registration), true);
    const rpc = {
      staticReadRegistration: async (id) => ledger.readRegistration(id),
      staticReleaseStatus: async (id) => ledger.status(id),
      staticClaimVerified: async () => {
        assert.fail('status must not claim');
      },
      staticMarkRecoveryRequired: async () => {
        assert.fail('status must not mark');
      },
      staticReadFence: (id) => ledger.read(id),
      staticHasActivated: (id, sha) => ledger.hasActivated(id, sha),
      staticHasAnyActivation: (id) => ledger.hasAnyActivation(id),
      staticCommitReceipt: () => {
        assert.fail('status must not commit');
      },
    };
    env.GAME_REGISTRY.getByName = (name) => {
      assert.equal(name, 'games');
      counters.rpc++;
      return rpc;
    };
    const base = `https://api.github.com/repos/${repository}`;
    const fetcher = async (url, opts) => {
      counters.github++;
      const u = String(url);
      if (u === 'https://api.github.com/app/installations/200') {
        assert.match(opts.headers.Authorization, /^Bearer [^.]+\.[^.]+\.[^.]+$/);
        return Response.json({
          id: 200,
          account: { login: 'progamestore-online', type: 'Organization' },
          suspended_at: null,
        });
      }
      if (u === 'https://api.github.com/app/installations/200/access_tokens') {
        assert.equal(opts.method, 'POST');
        assert.deepEqual(JSON.parse(opts.body), {
          repositories: [gameId],
          permissions: { contents: 'read', actions: 'read', metadata: 'read' },
        });
        return Response.json({
          token: 'synthetic-scoped',
          expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          repositories: [{ full_name: repository }],
          permissions: { contents: 'read', actions: 'read', metadata: 'read' },
        });
      }
      assert.equal(opts.headers.Authorization, 'Bearer synthetic-scoped');
      assert.ok(u.startsWith(base));
      const path = u.slice(base.length);
      if (path === '')
        return Response.json({
          id: repoId,
          full_name: repository,
          default_branch: 'main',
          owner: { id: 456, login: 'progamestore-online' },
        });
      if (path === '/commits/main') return Response.json({ sha: sourceSha });
      if (path === '/actions/runs/8')
        return Response.json({
          id: 8,
          path: staticReleaseWorkflowPath,
          event: 'workflow_run',
          status: 'in_progress',
          head_sha: releasingSha,
          head_branch: 'main',
          repository: { id: repoId },
          head_repository: { id: repoId },
        });
      if (path === '/actions/runs/7')
        return Response.json({
          id: 7,
          path: staticBuildWorkflowPath,
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          head_sha: sourceSha,
          head_branch: 'main',
          repository: { id: repoId },
          head_repository: { id: repoId },
        });
      if (path === `/contents/${staticReleaseWorkflowPath}?ref=${releasingSha}`)
        return Response.json({
          type: 'file',
          path: staticReleaseWorkflowPath,
          sha: registration.releaseWorkflowBlobSha,
        });
      if (path === `/contents/${staticBuildWorkflowPath}?ref=${sourceSha}`)
        return Response.json({
          type: 'file',
          path: staticBuildWorkflowPath,
          sha: registration.buildWorkflowBlobSha,
        });
      if (path === '/actions/runs/7/jobs?per_page=100')
        return Response.json({
          total_count: 2,
          jobs: [
            [registration.buildJobName, staticBuildSteps],
            [staticPackageJobName, staticPackageSteps],
          ].map(([name, steps]) => ({
            name,
            run_id: 7,
            head_sha: sourceSha,
            status: 'completed',
            conclusion: 'success',
            steps: steps.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
          })),
        });
      if (path === '/actions/runs/7/artifacts?per_page=100')
        return Response.json({
          total_count: 1,
          artifacts: [
            {
              id: 42,
              name: `pgs-${gameId}-static`,
              expired: false,
              size_in_bytes: 100,
              digest: requestBody.artifactDigest,
              workflow_run: {
                id: 7,
                repository_id: repoId,
                head_repository_id: repoId,
                head_branch: 'main',
                head_sha: sourceSha,
              },
            },
          ],
        });
      throw Error('Unexpected synthetic GitHub API path');
    };
    const localRuntime = {
      async assertEligibleOrigin(reg) {
        assert.deepEqual(reg, registration);
        counters.runtime++;
      },
      async observePrior(reg, receipt, bucket) {
        assert.deepEqual(reg, registration);
        assert.equal(receipt, null);
        assert.equal(bucket, env.STATIC_PUBLISHER_GAMES);
        counters.runtime++;
        return { previous: null, live: null };
      },
      async runAcquired() {
        assert.fail('status must not run');
      },
    };
    const result = await wireStaticRelease(
      req('/static-release/status', await signed()),
      env,
      () => {
        assert.fail('exact enabled path');
      },
      localRuntime,
      fetcher,
    );
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { status: 'CREATED', ...requestBody });
    assert.equal(counters.rpc, 1);
    assert.equal(counters.runtime, 2);
    assert.equal(counters.bucket, 0);
    assert.ok(counters.github > 2);
    assert.deepEqual(ledger.status(gameId), { status: 'CREATED' });
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM static_publish_attempts').get().n, 0);
  } finally {
    f.close();
  }
});

test('actual index uses static wrapper inside previous origin/rate/body policy with unchanged legacy paths; no Wrangler flags or bindings added', () => {
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const section = index.slice(index.indexOf('const mcpFetch ='));
  assert.match(section, /withOriginPolicy<Env>\(\s*withRateLimits<Env>\(\s*withBoundedBody<Env>/);
  assert.match(section, /wireStaticRelease\(\s*request,\s*env,/);
  assert.match(section, /pathname === '\/release\/status'/);
  assert.match(
    section,
    /handleTrustedPublisher\(legacy, env, env.GAME_REGISTRY.getByName\('games'\)\)/,
  );
  assert.match(section, /pathname === '\/v1\/published-games'/);
  assert.match(section, /provider.fetch\(legacy, env, ctx\)/);
  const wrangler = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.doesNotMatch(wrangler, /STATIC_PUBLISHER_/);
});

test('valid existing stateful registration by exact slug or numeric repository blocks the static policy', () => {
  const { env } = envFixture();
  const stateful = {
    gameId,
    repoId,
    repoOwnerId: 456,
    oidcSubjectMode: 'immutable',
    audience: 'pgs-trusted-release',
    jobWorkflowRef: `progamestore-online/platform/.github/workflows/pgs-trusted-release.yml@${'a'.repeat(40)}`,
    jobWorkflowSha: 'a'.repeat(40),
    releaseWorkflowPath: '.github/workflows/pgs-release.yml',
    buildWorkflowPath: '.github/workflows/pgs-build.yml',
    buildWorkflowBlobSha: 'b'.repeat(40),
    buildJobName: 'Build',
    buildRequiredSteps: ['Build', 'Test'],
    artifactName: `pgs-${gameId}-release`,
    proofPath: 'pgs-release-proof.json',
    target: {
      accountId: '1'.repeat(32),
      workerName: 'prosynthetic',
      zoneId: '2'.repeat(32),
      routeId: '3'.repeat(32),
      routePattern: `${gameId}.progamestore.online/*`,
      bindings: ['ASSETS'],
      bindingResources: [{ name: 'ASSETS', type: 'assets' }],
      mainModule: 'worker.js',
      compatibilityDate: '2026-05-01',
      compatibilityFlags: [],
      assetConfig: {
        html_handling: 'none',
        not_found_handling: 'single-page-application',
        run_worker_first: false,
      },
    },
  };
  assert.equal(
    loadStaticOperatorRegistrations({
      ...env,
      TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([stateful]),
    }),
    null,
  );
  assert.equal(
    loadStaticOperatorRegistrations({
      ...env,
      TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([
        {
          ...stateful,
          gameId: 'other-game',
          target: { ...stateful.target, routePattern: 'other-game.progamestore.online/*' },
        },
      ]),
    }),
    null,
  );
  assert.ok(
    loadStaticOperatorRegistrations({
      ...env,
      TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([
        {
          ...stateful,
          gameId: 'other-game',
          repoId: 999,
          target: { ...stateful.target, routePattern: 'other-game.progamestore.online/*' },
        },
      ]),
    })?.has(gameId),
  );
});
