import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const {
  handleTrustedPublisher: routeHandler,
  loadRegistrations,
  registrationBindings,
} = await import('../src/trusted-publisher.ts');
const handleTrustedPublisher = (...args) =>
  routeHandler(...args, { maxWaitMs: 1_000, initialDelayMs: 2 });
const key = await generateKeyPair('RS256', { extractable: true });
const appKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs1',
  format: 'pem',
});
const jwk = { ...(await exportJWK(key.publicKey)), kid: 'publisher-test', alg: 'RS256' };
const _original = globalThis.fetch;
globalThis.fetch = async (url) => {
  assert.equal(String(url), 'https://token.actions.githubusercontent.com/.well-known/jwks');
  return Response.json({ keys: [jwk] });
};
const sourceSha = 'a'.repeat(40);
const releaseSha = 'b'.repeat(40);
const pin = 'c'.repeat(40);
const workflowBlob = 'd'.repeat(40);
const proof = '<html>new actual asset</html>';
const marker = `${sourceSha}\n`;
const versionId = '11111111-1111-4111-8111-111111111111';
const deploymentId = '22222222-2222-4222-8222-222222222222';
const routeId = '3'.repeat(32);
const registration = {
  gameId: 'test-game',
  repoId: 123,
  repoOwnerId: 456,
  oidcSubjectMode: 'immutable',
  audience: 'https://mcp.progamestore.online/release',
  jobWorkflowRef: `progamestore-online/platform/.github/workflows/publisher.yml@${pin}`,
  jobWorkflowSha: pin,
  releaseWorkflowPath: '.github/workflows/release.yml',
  buildWorkflowPath: '.github/workflows/build.yml',
  buildWorkflowBlobSha: workflowBlob,
  buildJobName: 'Build and test',
  buildRequiredSteps: ['Build', 'Test', 'Upload'],
  artifactName: 'bundle',
  proofPath: 'index.html',
  target: {
    accountId: '1'.repeat(32),
    zoneId: '2'.repeat(32),
    routeId,
    workerName: 'legacy-registered-worker',
    routePattern: 'test-game.progamestore.online/*',
    bindings: ['ASSETS'],
    bindingResources: [{ name: 'ASSETS', type: 'assets' }],
    mainModule: 'main.mjs',
    compatibilityDate: '2025-01-01',
    compatibilityFlags: [],
    assetConfig: {
      html_handling: 'auto-trailing-slash',
      not_found_handling: 'single-page-application',
      run_worker_first: false,
    },
  },
};
function zip(entries) {
  const parts = [],
    directories = [];
  let offset = 0;
  for (const [path, val] of entries) {
    const filename = Buffer.from(path),
      content = Buffer.from(val);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, filename, content);
    directories.push(central, filename);
    offset += local.length + filename.length + content.length;
  }
  const body = Buffer.concat(parts),
    directory = Buffer.concat(directories);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, directory, end]);
}
const archive = zip([
  ['modules/main.mjs', 'export default {fetch(){return new Response("ok")}}'],
  ['assets/pgs-build-id.txt', marker],
  ['assets/index.html', proof],
]);
const artifactDigest = `sha256:${createHash('sha256').update(archive).digest('hex')}`;
const body = {
  gameId: registration.gameId,
  sourceSha,
  buildRunId: 7,
  artifactId: 42,
  artifactDigest,
};
async function token(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({
    iss: 'https://token.actions.githubusercontent.com',
    aud: registration.audience,
    sub: 'repo:progamestore-online@456/test-game@123:ref:refs/heads/main',
    iat: now,
    nbf: now - 1,
    exp: now + 300,
    repository: 'progamestore-online/test-game',
    repository_id: '123',
    repository_owner: 'progamestore-online',
    repository_owner_id: '456',
    ref: 'refs/heads/main',
    event_name: 'workflow_run',
    workflow_ref: 'progamestore-online/test-game/.github/workflows/release.yml@refs/heads/main',
    workflow_sha: releaseSha,
    sha: releaseSha,
    job_workflow_ref: registration.jobWorkflowRef,
    job_workflow_sha: pin,
    run_id: '8',
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .sign(key.privateKey);
}
async function request(overrides = {}, claims = {}, endpoint = '/release') {
  return new Request(`https://mcp.progamestore.online${endpoint}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await token(claims)}` },
    body: JSON.stringify({ ...body, ...overrides }),
  });
}

const { recoveryMaintenancePaused } = await import('../src/recovery-maintenance.ts');

function scenario(bad = '', previous = null, recoveryFloor) {
  const sourceSha = previous ? 'e'.repeat(40) : body.sourceSha;
  const marker = `${sourceSha}\n`;
  const proof = previous ? '<html>next actual asset</html>' : '<html>new actual asset</html>';
  const archive = zip([
    ['modules/main.mjs', 'export default {fetch(){return new Response("ok")}}'],
    ['assets/pgs-build-id.txt', marker],
    ['assets/index.html', proof],
  ]);
  const artifactDigest = `sha256:${createHash('sha256').update(archive).digest('hex')}`;
  const versionId = previous
    ? '55555555-5555-4555-8555-555555555555'
    : '11111111-1111-4111-8111-111111111111';
  const deploymentId = previous
    ? '66666666-6666-4666-8666-666666666666'
    : '22222222-2222-4222-8222-222222222222';
  const secretMode = bad.startsWith('secret-');
  const oldVersion = '77777777-7777-4777-8777-777777777777',
    oldDeployment = '88888888-8888-4888-8888-888888888888';
  const secretBinding = { name: 'COMMUNITY_PUBLISHER_TOKEN', type: 'secret_text' };
  const effectiveTarget = {
    ...registration.target,
    bindings: [...registration.target.bindings, ...(secretMode ? [secretBinding.name] : [])],
    bindingResources: [
      ...registration.target.bindingResources,
      ...(secretMode ? [secretBinding] : []),
    ],
  };
  const objects = new Map();
  const config = {
    TRUSTED_PUBLISHER_ENABLED: 'true',
    TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([
      bad === 'registered-blob' || bad === 'wrong-blob'
        ? {
            ...registration,
            artifactRedirectHosts: ['productionresultssa31.blob.core.windows.net'],
          }
        : bad === 'rotating-blob' || bad === 'pool-lookalike'
          ? { ...registration, allowGitHubArtifactStoragePool: true }
          : { ...registration, target: effectiveTarget },
    ]),
    TRUSTED_PUBLISHER_CF_TOKEN: 'synthetic-cf-token',
    GITHUB_APP_ID: '123',
    GITHUB_APP_INSTALLATION_ID: '456',
    GITHUB_APP_PRIVATE_KEY: appKey,
    TRUSTED_PUBLISHER_ARTIFACTS: {
      async put(key, value, options) {
        assert.equal(options.onlyIf.get('If-None-Match'), '*');
        if (objects.has(key)) return null;
        objects.set(key, value);
        return { key };
      },
      async get(key) {
        if (bad === 'store-reload') return null;
        const value = objects.get(key);
        return value === undefined
          ? null
          : { size: Buffer.byteLength(value), json: async () => JSON.parse(value) };
      },
    },
  };
  const state = {
    gameId: registration.gameId,
    ownerId: 'owner',
    repo: 'progamestore-online/test-game',
    repoId: 123,
    phase: previous ? 'DEPLOYED' : 'CREATED',
    receipt: previous,
    artifactSha: previous?.sha ?? null,
    ...(recoveryFloor !== undefined ? { restoredRecoveryFloorSha: recoveryFloor } : {}),
  };
  let activations = 0,
    uploads = 0,
    assetSessions = 0,
    assetBuckets = 0,
    fenceCount = 0,
    calls = 0,
    deploymentReads = 0,
    markerReads = 0,
    proofReads = 0;
  const registry = {
    async getRelease() {
      return structuredClone(state);
    },
    async beginRelease(_game, _owner, incoming, expected, expectedFloor) {
      assert.equal(expectedFloor, recoveryFloor);
      if (recoveryMaintenancePaused(config, registration.gameId))
        return { status: 'CONFLICT', existingPhase: 'RECOVERY_MAINTENANCE' };
      if (state.phase === 'RECOVERY_REQUIRED') return { status: 'RECOVERY_REQUIRED' };
      if (state.phase === 'DEPLOYING') return { status: 'IN_FLIGHT' };
      if (state.phase === 'DEPLOYED' && state.receipt.sha === incoming)
        return { status: 'COMPLETED', receipt: state.receipt };
      if (state.phase === 'DEPLOYED') assert.deepEqual(expected, state.receipt);
      if (bad === 'stale-generation') return { status: 'CONFLICT' };
      state.phase = 'DEPLOYING';
      state.artifactSha = sourceSha;
      state.attemptId = 'attempt-1';
      return { status: 'ACQUIRED', attemptId: 'attempt-1', leaseExpiresAt: 9999999999 };
    },
    async assertReleaseAttempt(_g, sha, attempt) {
      assert.equal(sha, sourceSha);
      assert.equal(attempt, 'attempt-1');
      fenceCount++;
      if (recoveryMaintenancePaused(config, registration.gameId)) throw Error('maintenance');
      if (bad === 'stale-fence' && fenceCount > 1) throw Error('stale');
    },
    async recordReleaseVersion(_g, sha, attempt, evidence) {
      assert.equal(sha, sourceSha);
      assert.equal(attempt, state.attemptId);
      assert.equal(state.phase, 'DEPLOYING');
      assert.equal(state.pendingEvidence, undefined);
      state.pendingEvidence = evidence;
      if (bad === 'maintenance-after-checkpoint')
        config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = registration.gameId;
    },
    async reconcileRelease(_g, sha, attempt, receipt) {
      assert.equal(state.phase, 'RECOVERY_REQUIRED');
      assert.equal(sha, sourceSha);
      assert.equal(attempt, state.attemptId);
      assert.deepEqual(receipt.evidence, state.pendingEvidence);
      assert.equal(receipt.deploymentId, deploymentId);
      state.phase = 'DEPLOYED';
      state.receipt = receipt;
      delete state.restoredRecoveryFloorSha;
      delete state.attemptId;
      delete state.pendingEvidence;
    },
    async finishRelease(_g, sha, attempt, receipt) {
      assert.equal(sha, sourceSha);
      assert.equal(attempt, 'attempt-1');
      if (bad === 'stale-finish') throw Error('stale');
      assert.deepEqual(receipt.evidence, state.pendingEvidence);
      state.phase = 'DEPLOYED';
      state.receipt = receipt;
      delete state.restoredRecoveryFloorSha;
      delete state.attemptId;
      delete state.pendingEvidence;
    },
    async failRelease() {
      state.phase = 'RECOVERY_REQUIRED';
    },
  };
  const fetcher = async (url, init = {}) => {
    calls++;
    const u = new URL(url),
      path = u.pathname;
    const method = init.method ?? 'GET';
    if (u.hostname === 'api.github.com') {
      if (path === '/app/installations/456')
        return Response.json({
          id: 456,
          account: { login: 'progamestore-online', type: 'Organization' },
          suspended_at: null,
        });
      if (path === '/app/installations/456/access_tokens') {
        const req = JSON.parse(init.body);
        assert.deepEqual(req.repositories, ['test-game']);
        assert.deepEqual(req.permissions, { contents: 'read', actions: 'read', metadata: 'read' });
        return Response.json({
          token: 'synthetic-app-token',
          expires_at: new Date(Date.now() + 3600000).toISOString(),
          repositories: [{ full_name: 'progamestore-online/test-game' }],
          permissions: req.permissions,
        });
      }
      assert.equal(init.headers.Authorization, 'Bearer synthetic-app-token');
      if (path.endsWith('/actions/runs/8'))
        return Response.json({
          id: 8,
          path: registration.releaseWorkflowPath,
          event: 'workflow_run',
          status: 'in_progress',
          head_sha: bad === 'release-sha' ? sourceSha : releaseSha,
          head_branch: 'main',
          repository: { id: 123 },
          head_repository: { id: 123 },
        });
      if (path.endsWith('/commits/main')) return Response.json({ sha: sourceSha });
      if (recoveryFloor && path.endsWith(`/compare/${recoveryFloor}...${sourceSha}`))
        return Response.json({
          status: bad === 'recovery-floor-fork' ? 'diverged' : 'ahead',
          ahead_by: 1,
          behind_by: bad === 'recovery-floor-fork' ? 1 : 0,
          base_commit: { sha: recoveryFloor },
          merge_base_commit: { sha: recoveryFloor },
        });
      if (previous && path.endsWith(`/compare/${previous.sha}...${sourceSha}`))
        return Response.json({
          status: bad === 'non-descendant' ? 'diverged' : 'ahead',
          ahead_by: 1,
          behind_by: bad === 'non-descendant' ? 1 : 0,
          base_commit: { sha: previous.sha },
          merge_base_commit: { sha: previous.sha },
        });
      if (path.includes('/contents/'))
        return Response.json({
          type: 'file',
          path: registration.buildWorkflowPath,
          sha: bad === 'workflow-blob' ? sourceSha : workflowBlob,
        });
      if (path.endsWith('/actions/runs/7/jobs'))
        return Response.json({
          total_count: 1,
          jobs: [
            {
              name: registration.buildJobName,
              run_id: 7,
              head_sha: sourceSha,
              status: 'completed',
              conclusion: 'success',
              steps: registration.buildRequiredSteps.map((name) => ({
                name,
                status: 'completed',
                conclusion: bad === 'skipped-test' && name === 'Test' ? 'skipped' : 'success',
              })),
            },
          ],
        });
      if (path === '/repos/progamestore-online/test-game')
        return Response.json({
          id: 123,
          full_name: 'progamestore-online/test-game',
          default_branch: 'main',
        });
      if (path.endsWith('/actions/runs/7'))
        return Response.json({
          id: 7,
          path: registration.buildWorkflowPath,
          event: 'push',
          status: 'completed',
          conclusion: bad === 'failed-build' ? 'failure' : 'success',
          head_sha: sourceSha,
          head_branch: 'main',
          repository: { id: 123 },
          head_repository: { id: 123 },
        });
      if (path.endsWith('/actions/runs/7/artifacts'))
        return Response.json({
          total_count: 1,
          artifacts: [
            {
              id: 42,
              name: 'bundle',
              expired: false,
              size_in_bytes: archive.length,
              digest: artifactDigest,
              workflow_run: {
                id: 7,
                repository_id: 123,
                head_repository_id: 123,
                head_branch: 'main',
                head_sha: sourceSha,
              },
            },
          ],
        });
      if (path.endsWith('/actions/artifacts/42/zip'))
        return new Response(null, {
          status: 302,
          headers: {
            location:
              bad === 'redirect'
                ? 'https://unknown.invalid/foo'
                : bad === 'registered-blob'
                  ? 'https://productionresultssa31.blob.core.windows.net/foo'
                  : bad === 'wrong-blob'
                    ? 'https://productionresultssa32.blob.core.windows.net/foo'
                    : bad === 'rotating-blob'
                      ? 'https://productionresultssa30.blob.core.windows.net/foo'
                      : bad === 'pool-lookalike'
                        ? 'https://productionresultssa30.blob.core.windows.net.evil.invalid/foo'
                        : 'https://objects.githubusercontent.com/foo',
          },
        });
    }
    if (
      u.hostname === 'objects.githubusercontent.com' ||
      u.hostname === 'productionresultssa31.blob.core.windows.net' ||
      u.hostname === 'productionresultssa30.blob.core.windows.net'
    ) {
      assert.equal(init.headers, undefined);
      assert.equal(init.redirect, 'error');
      return new Response(archive);
    }
    if (u.hostname === 'test-game.progamestore.online') {
      assert.equal(init.headers.Authorization, undefined);
      if (path === '/index.html' && bad === 'proof-network') throw Error('DO NOT LOG RAW ERROR');
      if (path === '/index.html' && bad === 'proof-http')
        return new Response('DO NOT LOG RAW BODY', { status: 403 });
      if (path === '/index.html' && bad === 'proof-too-big')
        return new Response(new Uint8Array(5 * 1024 * 1024 + 1));
      if (path === '/index.html' && activations && bad === 'propagation' && ++proofReads === 1)
        return new Response('<html>old asset</html>');
      if (path === '/index.html')
        return new Response(
          activations || bad === 'unchanged-proof'
            ? bad === 'wrong-asset'
              ? 'wrong'
              : proof
            : previous
              ? bad === 'prior-proof-drift' ||
                (bad === 'fenced-drift' && fenceCount > 0) ||
                (bad === 'activation-drift' && uploads > 0)
                ? 'drift'
                : '<html>new actual asset</html>'
              : '<html>old asset</html>',
        );
      if (path === '/pgs-build-id.txt')
        return new Response(
          bad === 'wrong-marker' || (bad === 'propagation' && ++markerReads === 1)
            ? 'wrong'
            : previous && !activations
              ? `${previous.sha}\n`
              : marker,
        );
    }
    if (u.hostname === 'api.cloudflare.com') {
      assert.equal(
        init.headers.Authorization,
        path.endsWith('/assets/upload') ? 'Bearer session-token' : 'Bearer synthetic-cf-token',
      );
      const t = effectiveTarget;
      if (path.includes('/workers/scripts/'))
        assert.ok(path.includes('/workers/scripts/legacy-registered-worker/'));
      if (path.endsWith('/settings'))
        return Response.json({ success: true, result: { bindings: t.bindingResources } });
      if (path.endsWith('/workers/routes'))
        return Response.json({
          success: true,
          result: [
            {
              id: routeId,
              pattern: t.routePattern,
              script: bad === 'wrong-target' ? 'unknown' : t.workerName,
            },
          ],
        });
      if (path.endsWith(`/workers/routes/${routeId}`))
        return Response.json({
          success: true,
          result: { id: routeId, pattern: t.routePattern, script: t.workerName },
        });
      if (path.endsWith('/assets-upload-session')) {
        assetSessions++;
        assert.equal(method, 'POST');
        assert.deepEqual(Object.keys(JSON.parse(init.body).manifest).sort(), [
          '/index.html',
          '/pgs-build-id.txt',
        ]);
        if (bad === 'asset-session-http')
          return new Response('DO NOT LOG RAW BODY', { status: 403 });
        if (bad === 'maintenance-after-asset-session')
          config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = registration.gameId;
        if (bad === 'asset-bucket-http' || bad === 'maintenance-after-asset-session')
          return Response.json({
            success: true,
            result: {
              jwt: 'session-token',
              buckets: [[Object.values(JSON.parse(init.body).manifest)[0].hash]],
            },
          });
        return Response.json({ success: true, result: { jwt: 'completion', buckets: [] } });
      }
      if (path.endsWith('/assets/upload') && method === 'POST') {
        assetBuckets++;
        return new Response('DO NOT LOG RAW BODY', { status: 429 });
      }
      if (path.endsWith('/versions') && method === 'POST') {
        uploads++;
        if (bad === 'maintenance-after-version')
          config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = registration.gameId;
        const meta = JSON.parse(await init.body.get('metadata').text());
        assert.deepEqual(
          meta.bindings,
          secretMode
            ? [
                { name: 'ASSETS', type: 'assets' },
                { name: secretBinding.name, type: 'inherit', version_id: 'latest' },
              ]
            : t.bindingResources,
        );
        if (secretMode) assert.equal(u.searchParams.get('bindings_inherit'), 'strict');
        else assert.equal(u.searchParams.has('bindings_inherit'), false);
        assert.equal(meta.main_module, t.mainModule);
        assert.equal(init.body.get(t.mainModule).type, 'application/javascript+module');
        assert.equal(init.body.get(t.mainModule).name, t.mainModule);
        if (bad === 'version-http') return new Response('DO NOT LOG RAW BODY', { status: 400 });
        return Response.json({ success: true, result: { id: versionId } });
      }
      if (path.endsWith('/deployments') && method === 'POST') {
        activations++;
        assert.ok(fenceCount >= 2);
        assert.equal(state.pendingEvidence.versionId, versionId);
        if (bad === 'lost-response') throw Error('network lost after deployment');
        if (bad === 'activation-http') return new Response('DO NOT LOG RAW BODY', { status: 403 });
        assert.equal(JSON.parse(init.body).versions[0].version_id, versionId);
        return Response.json({ success: true, result: { id: deploymentId } });
      }
      if (previous && path.endsWith(`/versions/${previous.evidence.versionId}`))
        return Response.json({ success: true, result: { id: previous.evidence.versionId } });
      if (secretMode && path.endsWith('/versions') && method === 'GET') {
        assert.equal(u.searchParams.get('deployable'), 'false');
        return Response.json({
          success: true,
          result: {
            items: [
              {
                id:
                  bad === 'secret-latest-drift'
                    ? '99999999-9999-4999-8999-999999999999'
                    : uploads
                      ? versionId
                      : oldVersion,
              },
            ],
          },
        });
      }
      if (secretMode && path.endsWith(`/versions/${oldVersion}`))
        return Response.json({
          success: true,
          result: {
            id: oldVersion,
            resources: {
              bindings:
                bad === 'secret-missing'
                  ? t.bindingResources.slice(0, 1)
                  : bad === 'secret-value-field'
                    ? [t.bindingResources[0], { ...secretBinding, text: 'never accepted' }]
                    : t.bindingResources,
            },
          },
        });
      if (path.endsWith(`/versions/${versionId}`))
        return Response.json({
          success: true,
          result: {
            id: versionId,
            ...(secretMode
              ? {
                  resources: {
                    bindings:
                      bad === 'secret-upload-missing'
                        ? t.bindingResources.slice(0, 1)
                        : t.bindingResources,
                  },
                }
              : {}),
          },
        });
      if (path.endsWith('/deployments') && bad === 'propagation' && ++deploymentReads === 1)
        return Response.json({
          success: true,
          result: {
            deployments: [
              {
                id: '44444444-4444-4444-8444-444444444444',
                strategy: 'percentage',
                versions: [{ version_id: '55555555-5555-4555-8555-555555555555', percentage: 100 }],
              },
            ],
          },
        });
      if (path.endsWith('/deployments'))
        return Response.json({
          success: true,
          result: {
            deployments: [
              {
                id:
                  secretMode && !activations
                    ? oldDeployment
                    : previous && !activations
                      ? previous.deploymentId
                      : deploymentId,
                strategy: 'percentage',
                versions: [
                  {
                    version_id:
                      secretMode && !activations
                        ? oldVersion
                        : previous && !activations
                          ? previous.evidence.versionId
                          : versionId,
                    percentage: 100,
                  },
                ],
              },
            ],
          },
        });
    }
    assert.fail(`Unexpected synthetic fetch ${u.hostname}${path}`);
  };
  return {
    config,
    registry,
    fetcher,
    overrides: { sourceSha, artifactDigest },
    get state() {
      return state;
    },
    get calls() {
      return calls;
    },
    get activations() {
      return activations;
    },
    get uploads() {
      return uploads;
    },
    get assetWrites() {
      return { sessions: assetSessions, buckets: assetBuckets };
    },
    get storedObjects() {
      return objects.size;
    },
    get readbacks() {
      return { deploymentReads, markerReads, proofReads };
    },
  };
}
test('real route remains disabled until complete reviewed config; no fetches', async () => {
  const s = scenario();
  for (const config of [
    {},
    { ...s.config, TRUSTED_PUBLISHER_ENABLED: 'false' },
    { ...s.config, MCP_READ_ONLY: '1' },
    { ...s.config, TRUSTED_PUBLISHER_ARTIFACTS: undefined },
  ]) {
    assert.equal(
      (await handleTrustedPublisher(await request(), config, s.registry, s.fetcher)).status,
      503,
    );
  }
  assert.equal(s.calls, 0);
});
test('complete trusted release transport and readback use independent release/build SHA and registered worker', async () => {
  const s = scenario();
  const response = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
  assert.equal(response.status, 200, JSON.stringify(s.state));
  const data = await response.json();
  assert.equal(data.receipt.deploymentId, deploymentId);
  assert.equal(data.receipt.evidence.versionId, versionId);
  assert.equal(data.receipt.evidence.artifactDigest, artifactDigest);
  assert.equal(data.receipt.evidence.proofSha256, createHash('sha256').update(proof).digest('hex'));
  assert.equal(s.activations, 1);
  const replay = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
  assert.equal(replay.status, 200);
  assert.equal(s.activations, 1);
  const status = await handleTrustedPublisher(
    await request({}, {}, '/release/status'),
    s.config,
    s.registry,
    s.fetcher,
  );
  assert.equal(status.status, 200);
  assert.equal(s.activations, 1);
});
test('wrong origin workflow, failed build, skipped tests, wrong digest or redirect cannot activate', async () => {
  for (const bad of ['release-sha', 'workflow-blob', 'skipped-test', 'failed-build', 'redirect']) {
    const s = scenario(bad);
    const response = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(response.status, 403, bad);
    assert.equal(s.uploads, 0, bad);
    assert.equal(s.activations, 0, bad);
  }
  const s = scenario();
  for (const claims of [
    { event_name: 'push' },
    { repository_id: '124' },
    { repository_owner_id: '457' },
    { repository_owner: 'other-org' },
    { sub: 'repo:progamestore-online@457/test-game@123:ref:refs/heads/main' },
    { sub: 'repo:progamestore-online@456/test-game@124:ref:refs/heads/main' },
    { sub: 'repo:progamestore-online@456/test-game@123:ref:refs/heads/other' },
    { sub: 'repo:progamestore-online/test-game:ref:refs/heads/main' },
    { ref: 'refs/heads/other' },
    { job_workflow_sha: sourceSha },
  ]) {
    assert.equal(
      (await handleTrustedPublisher(await request({}, claims), s.config, s.registry, s.fetcher))
        .status,
      403,
    );
  }
  assert.equal(s.calls, 0);
  assert.equal(
    (
      await handleTrustedPublisher(
        await request({ artifactDigest: `sha256:${'0'.repeat(64)}` }),
        s.config,
        s.registry,
        s.fetcher,
      )
    ).status,
    403,
  );
  assert.equal(s.activations, 0);
});
test('failed target, stale fence, wrong public readback and stale final receipt remain fenced', async () => {
  for (const bad of [
    'wrong-target',
    'stale-fence',
    'wrong-marker',
    'wrong-asset',
    'stale-finish',
    'lost-response',
  ]) {
    const s = scenario(bad);
    const first = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(first.status, 409, bad);
    assert.equal(s.activations, ['wrong-target', 'stale-fence'].includes(bad) ? 0 : 1, bad);
    assert.equal(s.state.receipt, null);
    const count = s.activations;
    const retry = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(retry.status, ['stale-finish', 'lost-response'].includes(bad) ? 200 : 409, bad);
    assert.equal(s.activations, count, bad);
  }
});

test('unchanged public proof rejects before acquiring a new fence or writing any artifact', async () => {
  const s = scenario('unchanged-proof');
  const response = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { status: 'UNCHANGED_PROOF' });
  assert.equal(s.state.phase, 'CREATED');
  assert.equal(s.state.attemptId, undefined);
  assert.equal(s.storedObjects, 0);
  assert.equal(s.uploads, 0);
  assert.equal(s.activations, 0);
});

test('trusted route accepts only the operator-registered artifact blob host', async () => {
  for (const [bad, expected] of [
    ['registered-blob', 200],
    ['wrong-blob', 403],
  ]) {
    const s = scenario(bad);
    const response = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(response.status, expected);
    assert.equal(s.activations, expected === 200 ? 1 : 0);
    assert.equal(s.uploads, expected === 200 ? 1 : 0);
  }
});

test('proof failures before the fence expose only fixed stage/classification with no writes', async () => {
  for (const [bad, detail] of [
    ['proof-network', 'PUBLIC_PROOF_NETWORK'],
    ['proof-http', 'PUBLIC_PROOF_HTTP'],
    ['proof-too-big', 'PUBLIC_PROOF_SIZE'],
  ]) {
    const s = scenario(bad);
    const res = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), {
      error: 'Trusted release verification failed',
      stage: 'PUBLIC_PROOF_PREFLIGHT',
      detail,
    });
    assert.equal(s.state.phase, 'CREATED');
    assert.equal(s.storedObjects, 0);
    assert.equal(s.uploads, 0);
    assert.equal(s.activations, 0);
  }
});

test('real trusted route explicitly opts into verified GitHub pool rotation, never unrelated domains', async () => {
  for (const [bad, expected] of [
    ['rotating-blob', 200],
    ['pool-lookalike', 403],
  ]) {
    const s = scenario(bad);
    const response = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(response.status, expected);
    assert.equal(s.activations, expected === 200 ? 1 : 0);
    assert.equal(s.uploads, expected === 200 ? 1 : 0);
  }
});

test('fenced provider stages report only fixed substage and sanitized HTTP status', async () => {
  for (const [bad, providerStage, providerHttpStatus, versions, activations] of [
    ['store-reload', 'STORE_RELOAD', undefined, 0, 0],
    ['wrong-target', 'ACTIVE_TARGET_PREFLIGHT', undefined, 0, 0],
    ['asset-session-http', 'ASSET_SESSION', 403, 0, 0],
    ['asset-bucket-http', 'ASSET_BUCKET', 429, 0, 0],
    ['version-http', 'VERSION_UPLOAD', 400, 1, 0],
    ['stale-fence', 'ASSET_SESSION', undefined, 0, 0],
    ['activation-http', 'ACTIVATION', 403, 1, 1],
    ['wrong-marker', 'DEPLOYMENT_READBACK', undefined, 1, 1],
    ['wrong-asset', 'PUBLIC_ASSET_READBACK', undefined, 1, 1],
  ]) {
    const s = scenario(bad);
    const res = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(res.status, 409, bad);
    assert.deepEqual(
      await res.json(),
      {
        status: 'RECOVERY_REQUIRED',
        stage: 'PROVIDER_PUBLISH',
        providerStage,
        ...(providerHttpStatus === undefined ? {} : { providerHttpStatus }),
      },
      bad,
    );
    assert.equal(s.state.phase, 'RECOVERY_REQUIRED', bad);
    assert.equal(s.uploads, versions, bad);
    assert.equal(s.activations, activations, bad);
  }
});

test('post-activation read-only polling accepts propagation only after all exact evidence matches', async () => {
  const s = scenario('propagation');
  const response = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
  assert.equal(response.status, 200, JSON.stringify(s.state));
  assert.equal(s.activations, 1);
  assert.equal(s.uploads, 1);
  assert.ok(s.readbacks.deploymentReads > 1);
  assert.ok(s.readbacks.markerReads > 1);
  assert.ok(s.readbacks.proofReads > 1);
  assert.equal(s.state.phase, 'DEPLOYED');
  const wrong = scenario('wrong-asset');
  const failed = await handleTrustedPublisher(
    await request(),
    wrong.config,
    wrong.registry,
    wrong.fetcher,
  );
  assert.equal(failed.status, 409);
  assert.equal(wrong.activations, 1);
  assert.equal(wrong.uploads, 1);
  assert.equal(wrong.state.phase, 'RECOVERY_REQUIRED');
});

test('verified existing-worker update requires exact prior receipt, approved new source and safe status, then completes once', async () => {
  const first = scenario();
  const firstResponse = await handleTrustedPublisher(
    await request(),
    first.config,
    first.registry,
    first.fetcher,
  );
  assert.equal(firstResponse.status, 200);
  const previous = (await firstResponse.json()).receipt;
  const next = scenario('', previous);
  const read = await handleTrustedPublisher(
    await request(next.overrides, {}, '/release/status'),
    next.config,
    next.registry,
    next.fetcher,
  );
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), {
    status: 'READY_FOR_UPDATE',
    sha: next.overrides.sourceSha,
    previousSha: previous.sha,
    previousDeploymentId: previous.deploymentId,
    buildRunId: 7,
    artifactId: 42,
    artifactDigest: next.overrides.artifactDigest,
  });
  assert.equal(next.uploads, 0);
  const update = await handleTrustedPublisher(
    await request(next.overrides),
    next.config,
    next.registry,
    next.fetcher,
  );
  assert.equal(update.status, 200, JSON.stringify(await update.clone().json()));
  assert.equal((await update.json()).receipt.sha, next.overrides.sourceSha);
  assert.equal(next.uploads, 1);
  assert.equal(next.activations, 1);
  const replay = await handleTrustedPublisher(
    await request(next.overrides),
    next.config,
    next.registry,
    next.fetcher,
  );
  assert.equal(replay.status, 200);
  assert.equal(next.activations, 1);
  assert.equal(
    (await handleTrustedPublisher(await request(), next.config, next.registry, next.fetcher))
      .status,
    403,
  );
  assert.equal(
    (
      await handleTrustedPublisher(
        await request({ ...next.overrides, artifactId: 999 }),
        next.config,
        next.registry,
        next.fetcher,
      )
    ).status,
    409,
  );
  assert.equal(next.activations, 1);
});

test('existing-worker update stops on non-descendant, unverified prior proof, stale acquisition and drift before activation', async () => {
  const first = scenario();
  const previous = (
    await (
      await handleTrustedPublisher(await request(), first.config, first.registry, first.fetcher)
    ).json()
  ).receipt;
  for (const bad of [
    'non-descendant',
    'prior-proof-drift',
    'stale-generation',
    'fenced-drift',
    'activation-drift',
    'workflow-blob',
    'failed-build',
  ]) {
    const next = scenario(bad, previous);
    const update = await handleTrustedPublisher(
      await request(next.overrides),
      next.config,
      next.registry,
      next.fetcher,
    );
    assert.ok(
      [403, 409].includes(update.status),
      bad + JSON.stringify(await update.clone().json()),
    );
    assert.equal(next.activations, 0, bad);
    assert.equal(next.uploads, bad === 'activation-drift' ? 1 : 0, bad);
  }
});

test('registered secret uses strict same-name inheritance from verified active latest, no secret values and no drift activation', async () => {
  for (const bad of [
    'secret-success',
    'secret-missing',
    'secret-value-field',
    'secret-latest-drift',
    'secret-upload-missing',
  ]) {
    const s = scenario(bad);
    const response = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(
      response.status,
      bad === 'secret-success' ? 200 : 409,
      bad + JSON.stringify(await response.clone().json()),
    );
    assert.equal(s.activations, bad === 'secret-success' ? 1 : 0, bad);
    assert.equal(s.uploads, ['secret-success', 'secret-upload-missing'].includes(bad) ? 1 : 0, bad);
  }
});

function distinctRegistration(index) {
  const gameId = `other-game-${index}`;
  return {
    ...registration,
    gameId,
    repoId: 1000 + index,
    target: {
      ...registration.target,
      workerName: `pro${gameId}`,
      routePattern: `${gameId}.progamestore.online/*`,
      routeId: index.toString(16).padStart(32, '0'),
    },
  };
}

test('legacy registration remains exact and numbered shards preserve deterministic order', () => {
  const base = JSON.stringify([registration, distinctRegistration(1)]);
  const config = {
    TRUSTED_PUBLISHER_REGISTRATIONS_3: JSON.stringify([distinctRegistration(3)]),
    TRUSTED_PUBLISHER_REGISTRATIONS: base,
    TRUSTED_PUBLISHER_REGISTRATIONS_2: JSON.stringify([distinctRegistration(2)]),
  };
  assert.deepEqual(loadRegistrations({ TRUSTED_PUBLISHER_REGISTRATIONS: base }), [
    registration,
    distinctRegistration(1),
  ]);
  assert.deepEqual(loadRegistrations(config), [
    registration,
    distinctRegistration(1),
    distinctRegistration(2),
    distinctRegistration(3),
  ]);
  assert.deepEqual(loadRegistrations({}), []);
  const max = {};
  for (const [i, name] of registrationBindings.entries())
    max[name] = JSON.stringify([distinctRegistration(i + 10)]);
  assert.equal(loadRegistrations(max).length, 16);
});

test('registration shards fail closed on missing base/gaps, unknown names, malformed, empty or wrong shape', () => {
  const base = JSON.stringify([registration]),
    other = JSON.stringify([distinctRegistration(1)]);
  for (const config of [
    { TRUSTED_PUBLISHER_REGISTRATIONS_2: other },
    { TRUSTED_PUBLISHER_REGISTRATIONS: base, TRUSTED_PUBLISHER_REGISTRATIONS_3: other },
    { TRUSTED_PUBLISHER_REGISTRATIONS: base, TRUSTED_PUBLISHER_REGISTRATIONS_17: other },
    { TRUSTED_PUBLISHER_REGISTRATIONS: base, TRUSTED_PUBLISHER_REGISTRATIONS_02: other },
    { TRUSTED_PUBLISHER_REGISTRATIONS: base, TRUSTED_PUBLISHER_REGISTRATIONS_2: '' },
    { TRUSTED_PUBLISHER_REGISTRATIONS: base, TRUSTED_PUBLISHER_REGISTRATIONS_2: '{' },
    { TRUSTED_PUBLISHER_REGISTRATIONS: base, TRUSTED_PUBLISHER_REGISTRATIONS_2: '[]' },
    {
      TRUSTED_PUBLISHER_REGISTRATIONS: base,
      TRUSTED_PUBLISHER_REGISTRATIONS_2: JSON.stringify(registration),
    },
    { TRUSTED_PUBLISHER_REGISTRATIONS: base, TRUSTED_PUBLISHER_REGISTRATIONS_2: 42 },
  ])
    assert.equal(loadRegistrations(config), null);
});

test('each binding accepts exactly 5120 UTF-8 bytes and rejects every oversized shard', () => {
  const base = JSON.stringify([registration]),
    next = JSON.stringify([{ ...distinctRegistration(1), buildJobName: '测'.repeat(100) }]);
  const edge = next + ' '.repeat(5120 - Buffer.byteLength(next));
  assert.equal(Buffer.byteLength(edge), 5120);
  assert.equal(
    loadRegistrations({
      TRUSTED_PUBLISHER_REGISTRATIONS: base,
      TRUSTED_PUBLISHER_REGISTRATIONS_2: edge,
    }).length,
    2,
  );
  assert.ok(edge.length < 5120);
  assert.equal(
    loadRegistrations({
      TRUSTED_PUBLISHER_REGISTRATIONS: base,
      TRUSTED_PUBLISHER_REGISTRATIONS_2: `${edge} `,
    }),
    null,
  );
  assert.equal(
    loadRegistrations({
      TRUSTED_PUBLISHER_REGISTRATIONS: base + ' '.repeat(5121 - Buffer.byteLength(base)),
    }),
    null,
  );
});

test('duplicate game/repo/worker/route ID and local DO namespace fail across shards', () => {
  const base = JSON.stringify([registration]),
    other = distinctRegistration(1);
  for (const duplicate of [
    registration,
    { ...other, repoId: registration.repoId },
    { ...other, target: { ...other.target, workerName: registration.target.workerName } },
    { ...other, target: { ...other.target, routeId: registration.target.routeId } },
    { ...other, target: { ...other.target, routePattern: registration.target.routePattern } },
  ])
    assert.equal(
      loadRegistrations({
        TRUSTED_PUBLISHER_REGISTRATIONS: base,
        TRUSTED_PUBLISHER_REGISTRATIONS_2: JSON.stringify([duplicate]),
      }),
      null,
    );
  const namespaceId = 'a'.repeat(32);
  function local(r) {
    return {
      ...r,
      target: {
        ...r.target,
        bindings: ['ASSETS', 'ROOM'],
        bindingResources: [
          ...r.target.bindingResources,
          {
            name: 'ROOM',
            type: 'durable_object_namespace',
            class_name: 'RoomDO',
            script_name: r.target.workerName,
            namespace_id: namespaceId,
          },
        ],
      },
    };
  }
  assert.equal(
    loadRegistrations({
      TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([local(registration)]),
      TRUSTED_PUBLISHER_REGISTRATIONS_2: JSON.stringify([local(other)]),
    }),
    null,
  );
});

test('real trusted release entrypoint resolves second shard and malformed later shard performs no writes', async () => {
  const s = scenario();
  const config = {
    ...s.config,
    TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([distinctRegistration(1)]),
    TRUSTED_PUBLISHER_REGISTRATIONS_2: s.config.TRUSTED_PUBLISHER_REGISTRATIONS,
  };
  const result = await handleTrustedPublisher(await request(), config, s.registry, s.fetcher);
  assert.equal(result.status, 200);
  assert.equal(s.activations, 1);
  const denied = scenario();
  const response = await handleTrustedPublisher(
    await request(),
    { ...config, TRUSTED_PUBLISHER_REGISTRATIONS_3: '{' },
    denied.registry,
    denied.fetcher,
  );
  assert.equal(response.status, 403);
  assert.equal(denied.calls, 0);
  assert.equal(denied.activations, 0);
});

test('restored predecessor can release the reviewed main or verified later descendant but not a fork', async () => {
  const first = scenario();
  const firstResult = await handleTrustedPublisher(
    await request(),
    first.config,
    first.registry,
    first.fetcher,
  );
  const prior = (await firstResult.json()).receipt;
  for (const [bad, floor, expected] of [
    ['', 'e'.repeat(40), true],
    ['', 'f'.repeat(40), true],
    ['recovery-floor-fork', 'f'.repeat(40), false],
    ['', null, false],
  ]) {
    const next = scenario(bad, prior, floor);
    const read = await handleTrustedPublisher(
      await request(next.overrides, {}, '/release/status'),
      next.config,
      next.registry,
      next.fetcher,
    );
    assert.equal(read.status, expected ? 200 : 409, bad);
    assert.equal(next.uploads, 0);
    const release = await handleTrustedPublisher(
      await request(next.overrides),
      next.config,
      next.registry,
      next.fetcher,
    );
    assert.equal(
      release.status,
      expected ? 200 : 409,
      bad + JSON.stringify(await release.clone().json()),
    );
    assert.equal(next.uploads, expected ? 1 : 0);
    assert.equal(next.activations, expected ? 1 : 0);
  }
});

test('explicit game recovery maintenance denies the matching game but unrelated registered game publishes', async () => {
  const other = distinctRegistration(1);
  for (const scope of [registration.gameId, '', 'INVALID!']) {
    const s = scenario();
    s.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = scope;
    s.config.TRUSTED_PUBLISHER_RECOVERY = JSON.stringify({
      gameId: registration.gameId,
      stale: true,
    });
    for (const path of ['/release/status', '/release']) {
      const response = await handleTrustedPublisher(
        await request({}, {}, path),
        s.config,
        s.registry,
        s.fetcher,
      );
      assert.equal(response.status, 503, scope);
      assert.deepEqual(await response.json(), {
        error: 'Trusted publisher is disabled',
        reason: 'GAME_RECOVERY_MAINTENANCE',
      });
    }
    assert.equal(s.calls, 0);
    assert.equal(s.storedObjects, 0);
    assert.equal(s.activations, 0);
  }
  const unrelated = scenario();
  unrelated.config.TRUSTED_PUBLISHER_REGISTRATIONS_2 = JSON.stringify([other]);
  unrelated.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = other.gameId;
  unrelated.config.TRUSTED_PUBLISHER_RECOVERY = JSON.stringify({
    gameId: other.gameId,
    stale: true,
  });
  const response = await handleTrustedPublisher(
    await request(),
    unrelated.config,
    unrelated.registry,
    unrelated.fetcher,
  );
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  assert.equal(unrelated.uploads, 1);
  assert.equal(unrelated.activations, 1);
  const emergency = scenario();
  emergency.config.TRUSTED_PUBLISHER_ENABLED = 'false';
  emergency.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = other.gameId;
  assert.equal(
    (
      await handleTrustedPublisher(
        await request(),
        emergency.config,
        emergency.registry,
        emergency.fetcher,
      )
    ).status,
    503,
  );
  assert.equal(emergency.calls, 0);
});

test('maintenance racing asset session, version upload or checkpoint never crosses into next provider write', async () => {
  for (const [bad, sessions, uploads, pending] of [
    ['maintenance-after-asset-session', 1, 0, false],
    ['maintenance-after-version', 1, 1, false],
    ['maintenance-after-checkpoint', 1, 1, true],
  ]) {
    const s = scenario(bad);
    const response = await handleTrustedPublisher(await request(), s.config, s.registry, s.fetcher);
    assert.equal(response.status, 409, bad + JSON.stringify(await response.clone().json()));
    assert.equal(s.state.phase, 'RECOVERY_REQUIRED', bad);
    assert.equal(s.assetWrites.sessions, sessions, bad);
    assert.equal(s.assetWrites.buckets, 0, bad);
    assert.equal(s.uploads, uploads, bad);
    assert.equal(Boolean(s.state.pendingEvidence), pending, bad);
    assert.equal(s.activations, 0, bad);
  }
});
