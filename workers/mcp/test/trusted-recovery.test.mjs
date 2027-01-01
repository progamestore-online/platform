import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';
import { exportPKCS8, generateKeyPair } from 'jose';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { inspectTrustedRecovery, confirmTrustedRecovery } = await import(
  '../src/trusted-recovery.ts'
);
const { VerifiedArtifactStore } = await import('../src/artifact-store.ts');
const { R2ArtifactStoreBackend } = await import('../src/r2-artifact-store.ts');
const { extractArtifact } = await import('../src/trusted-artifact.ts');
const { parseArtifactManifest } = await import('../src/artifact-manifest.ts');
const key = await exportPKCS8((await generateKeyPair('RS256', { extractable: true })).privateKey);
const gameId = 'jade-arena',
  owner = 'owner',
  repo = 'progamestore-online/jade-arena',
  failedSha = 'a'.repeat(40),
  priorSha = 'b'.repeat(40),
  pin = 'c'.repeat(40),
  failedPin = 'd'.repeat(40),
  blob = 'e'.repeat(40),
  attemptId = '11111111-1111-4111-8111-111111111111',
  versionId = '22222222-2222-4222-8222-222222222222',
  deploymentId = '33333333-3333-4333-8333-333333333333',
  routeId = '4'.repeat(32),
  namespace = '5'.repeat(32),
  proof = 'old PWA manifest';
const hash = (v) => createHash('sha256').update(v).digest('hex');
const jadeRegistration = {
  gameId,
  repoId: 123,
  repoOwnerId: 456,
  oidcSubjectMode: 'immutable',
  audience: 'pgs-trusted-release',
  jobWorkflowSha: pin,
  jobWorkflowRef: `progamestore-online/platform/.github/workflows/pgs-trusted-release.yml@${pin}`,
  releaseWorkflowPath: '.github/workflows/jade-release.yml',
  buildWorkflowPath: '.github/workflows/jade-build.yml',
  buildWorkflowBlobSha: blob,
  buildJobName: 'Build and test',
  buildRequiredSteps: ['Build', 'Test', 'Upload'],
  artifactName: 'pgs-jade-arena-release',
  proofPath: 'manifest.json',
  target: {
    workerName: 'projade-arena',
    accountId: '6'.repeat(32),
    zoneId: '7'.repeat(32),
    routeId,
    routePattern: 'jade-arena.progamestore.online/*',
    bindings: ['ASSETS', 'ROOM'],
    bindingResources: [
      { name: 'ASSETS', type: 'assets' },
      {
        name: 'ROOM',
        type: 'durable_object_namespace',
        class_name: 'RoomDO',
        script_name: 'projade-arena',
        namespace_id: namespace,
      },
    ],
    mainModule: 'worker.js',
    compatibilityDate: '2026-05-01',
    compatibilityFlags: [],
    assetConfig: {
      html_handling: 'auto-trailing-slash',
      not_found_handling: 'single-page-application',
      run_worker_first: false,
    },
  },
};
function zip(entries) {
  const bodies = [],
    central = [];
  let offset = 0;
  for (const [name, v] of entries) {
    const n = Buffer.from(name),
      data = Buffer.from(v),
      lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    const body = Buffer.concat([lh, n, data]);
    bodies.push(body);
    central.push(Buffer.concat([ch, n]));
    offset += body.length;
  }
  const dir = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...bodies, dir, end]));
}
const archive = zip([
  ['modules/worker.js', 'export default {}'],
  ['assets/manifest.json', 'new manifest'],
  ['assets/pgs-build-id.txt', failedSha + '\n'],
]);
const artifactDigest = `sha256:${hash(archive)}`;
const records = await parseArtifactManifest(
  await extractArtifact(archive.buffer, {}, 12 * 1024 * 1024),
);
const now = Date.now(),
  observedAt = new Date(now - 1000).toISOString(),
  updatedAt = new Date(now - 2000).toISOString(),
  finishedAt = new Date(now - 10000).toISOString();
const basePolicy = {
  gameId,
  failedSha,
  failedJobWorkflowSha: failedPin,
  releaseRunId: 8,
  buildRunId: 7,
  artifactId: 42,
  artifactDigest,
  baseline: { sourceSha: priorSha, versionId, deploymentId, routeId, proofSha256: hash(proof) },
  gateAttestation: { gameId, releaseRunId: 8, value: 'false', observedAt, updatedAt },
};
const reviewedMain = 'f'.repeat(40);
async function scenario(bad = '', generalized = false, repeat = false) {
  const gameId = generalized ? 'canvas-club' : 'jade-arena',
    repo = `progamestore-online/${gameId}`;
  const registration = structuredClone(jadeRegistration);
  registration.gameId = gameId;
  registration.target.routePattern = `${gameId}.progamestore.online/*`;
  const olderVersion = '44444444-4444-4444-8444-444444444444',
    olderDeployment = '55555555-5555-4555-8555-555555555555';
  const start = new Date(now - 20000).toISOString(),
    createdOn = new Date(now - 30000).toISOString(),
    olderCreated = new Date(now - 40000).toISOString();
  const objects = new Map();
  let r2Writes = 0,
    abandonCalls = 0,
    fetchCalls = 0;
  const bucket = {
    async put(k, v) {
      r2Writes++;
      objects.set(k, v);
      return { key: k };
    },
    async get(k) {
      const v = objects.get(k);
      if (bad === 'missing-staged' || !v) return null;
      return { size: Buffer.byteLength(v), json: async () => JSON.parse(v) };
    },
  };
  await new VerifiedArtifactStore(new R2ArtifactStoreBackend(bucket)).save(
    attemptId,
    archive,
    records.assets.map((f) => ({
      path: f.path,
      size: f.bytes.length,
      sha256: f.sha256,
      contentType: f.contentType,
    })),
  );
  r2Writes = 0;
  const confPolicy = structuredClone(basePolicy);
  if (generalized) {
    confPolicy.gameId = gameId;
    confPolicy.gateAttestation.gameId = gameId;
    if (!repeat) confPolicy.baseline.proofSha256 = null;
    confPolicy.baseline.versions = [
      { id: versionId, createdOn },
      { id: olderVersion, createdOn: olderCreated },
    ];
    confPolicy.baseline.deployments = [
      { id: deploymentId, createdOn },
      { id: olderDeployment, createdOn: olderCreated },
    ];
    if (bad === 'missing-history') delete confPolicy.baseline.versions;
  }
  const priorReceipt = {
    sha: priorSha,
    deploymentId,
    deployedAt: createdOn,
    source: 'automatic',
    evidence: {
      versionId,
      routeId,
      artifactId: 34,
      runId: 30,
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      proofPath: registration.proofPath,
      proofSha256: hash(proof),
    },
  };
  if (repeat) {
    confPolicy.repeat = {
      currentMainSha: reviewedMain,
      reviewedAt: new Date(now - (bad === 'repeat-expired' ? 400000 : 2000)).toISOString(),
      expiresAt: new Date(now + (bad === 'repeat-expired' ? -150000 : 240000)).toISOString(),
    };
  }
  if (bad === 'stale')
    confPolicy.gateAttestation.observedAt = new Date(now - 6 * 60_000).toISOString();
  if (bad === 'missing') delete confPolicy.gateAttestation;
  if (bad === 'wrong-attestation-run') confPolicy.gateAttestation.releaseRunId = 9;
  const config = {
    TRUSTED_PUBLISHER_ENABLED: bad === 'enabled' ? 'true' : 'false',
    TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([registration]),
    TRUSTED_PUBLISHER_RECOVERY: JSON.stringify(confPolicy),
    TRUSTED_PUBLISHER_CF_TOKEN: 'fake-cf',
    TRUSTED_PUBLISHER_ARTIFACTS: bucket,
    GITHUB_APP_ID: '123',
    GITHUB_APP_INSTALLATION_ID: '456',
    GITHUB_APP_PRIVATE_KEY: key,
  };
  const state = {
    gameId,
    repo,
    repoId: 123,
    ownerId: owner,
    phase: 'RECOVERY_REQUIRED',
    error: 'Provider reconciliation required',
    artifactSha: failedSha,
    attemptId,
    leaseExpiresAt: null,
    receipt: null,
    hasPriorReceipt: repeat || bad === 'prior-receipt',
    ...(repeat ? { recoveryPredecessor: bad === 'repeat-missing' ? null : priorReceipt } : {}),
    pendingEvidence: bad === 'pending' ? { versionId } : null,
  };
  if (repeat && bad === 'repeat-tamper') priorReceipt.evidence.proofSha256 = '2'.repeat(64);
  let registryReads = 0;
  const registry = {
    async getRelease() {
      registryReads++;
      const result = structuredClone(state);
      if (repeat && bad === 'repeat-receipt-drift' && registryReads > 1)
        result.recoveryPredecessor.evidence.artifactId++;
      return result;
    },
    async abandonUnpublishedRelease(e, d) {
      abandonCalls++;
      assert.equal(e.attemptId, attemptId);
      assert.equal(e.failedSha, failedSha);
      assert.match(d, /^sha256:[a-f0-9]{64}$/);
      if (bad === 'cas') throw Error('CAS changed');
      state.phase = repeat ? 'DEPLOYED' : 'CREATED';
    },
  };
  const fetcher = async (url, init = {}) => {
    fetchCalls++;
    const u = new URL(url),
      p = u.pathname;
    const method = init.method ?? 'GET';
    if (u.hostname === 'api.github.com') {
      if (p === '/app/installations/456')
        return Response.json({
          id: 456,
          account: { login: 'progamestore-online', type: 'Organization' },
        });
      if (p === '/app/installations/456/access_tokens') {
        assert.equal(method, 'POST');
        const request = JSON.parse(init.body);
        assert.deepEqual(request.permissions, {
          contents: 'read',
          actions: 'read',
          metadata: 'read',
        });
        return Response.json({
          token: 'fake-app',
          expires_at: new Date(now + 3600000).toISOString(),
          repositories: [{ full_name: repo }],
          permissions: request.permissions,
        });
      }
      assert.equal(method, 'GET');
      assert.equal(init.headers.Authorization, 'Bearer fake-app');
      const run = {
        head_sha: failedSha,
        head_branch: 'main',
        repository: { id: 123 },
        head_repository: { id: 123 },
        status: 'completed',
      };
      if (p.endsWith('/actions/runs/8'))
        return Response.json({
          ...run,
          id: 8,
          path: registration.releaseWorkflowPath,
          event: 'workflow_run',
          conclusion: bad === 'not-terminal' ? 'success' : 'failure',
          updated_at: finishedAt,
          run_started_at: start,
          referenced_workflows: [
            {
              path: `progamestore-online/platform/.github/workflows/pgs-trusted-release.yml@${failedPin}`,
              sha: failedPin,
            },
          ],
        });
      if (p.endsWith('/commits/main'))
        return Response.json({
          sha: bad === 'new-main' ? priorSha : repeat ? reviewedMain : failedSha,
        });
      if (repeat && p.includes('/compare/')) {
        const base = p.split('/compare/')[1].split('...')[0];
        return Response.json({
          status: bad === 'repeat-fork' ? 'diverged' : 'ahead',
          ahead_by: 1,
          behind_by: bad === 'repeat-fork' ? 1 : 0,
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
        });
      }
      if (p.endsWith('/actions/runs/7'))
        return Response.json({
          ...run,
          id: 7,
          path: registration.buildWorkflowPath,
          event: 'push',
          conclusion: 'success',
        });
      if (p.includes('/contents/'))
        return Response.json({ type: 'file', path: registration.buildWorkflowPath, sha: blob });
      if (p.endsWith('/actions/runs/7/jobs'))
        return Response.json({
          total_count: 1,
          jobs: [
            {
              name: registration.buildJobName,
              run_id: 7,
              head_sha: failedSha,
              status: 'completed',
              conclusion: 'success',
              steps: registration.buildRequiredSteps.map((name) => ({
                name,
                status: 'completed',
                conclusion: 'success',
              })),
            },
          ],
        });
      if (p.endsWith('/actions/runs/7/artifacts'))
        return Response.json({
          total_count: 1,
          artifacts: [
            {
              name: registration.artifactName,
              id: 42,
              expired: false,
              digest: artifactDigest,
              size_in_bytes: archive.length,
              workflow_run: {
                id: 7,
                repository_id: 123,
                head_repository_id: 123,
                head_branch: 'main',
                head_sha: failedSha,
              },
            },
          ],
        });
      if (p.endsWith('/actions/variables/PGS_TRUSTED_PILOT_ENABLED')) {
        if (bad === 'gate-true' || bad === 'app-false')
          return Response.json({
            name: 'PGS_TRUSTED_PILOT_ENABLED',
            value: bad === 'gate-true' ? 'true' : 'false',
            updated_at: updatedAt,
          });
        return Response.json(
          {
            message:
              bad === 'gate-rate'
                ? 'API rate limit exceeded'
                : 'Resource not accessible by integration',
          },
          { status: 403 },
        );
      }
    }
    assert.equal(method, 'GET');
    if (u.hostname === `${gameId}.progamestore.online`) {
      assert.equal(init.headers.Authorization, undefined);
      if (p === '/pgs-build-id.txt') return new Response(bad === 'marker' ? failedSha : priorSha);
      if (p === '/manifest.json')
        return generalized && !repeat && bad !== 'proof'
          ? new Response(null, { status: 404 })
          : new Response(bad === 'proof' ? 'different' : proof);
    }
    if (u.hostname === 'api.cloudflare.com') {
      const route = {
          id: routeId,
          pattern: registration.target.routePattern,
          script: registration.target.workerName,
        },
        deploy = {
          id: deploymentId,
          created_on: createdOn,
          strategy: 'percentage',
          versions: [{ version_id: versionId, percentage: 100 }],
        };
      assert.equal(init.headers.Authorization, 'Bearer fake-cf');
      if (p.endsWith('/workers/routes')) return Response.json({ success: true, result: [route] });
      if (p.endsWith('/workers/routes/' + routeId))
        return Response.json({ success: true, result: route });
      if (p.endsWith('/deployments')) {
        let list = u.searchParams.get('page') === '2' ? [] : [deploy];
        if (generalized && list.length)
          list.push({
            ...deploy,
            id: olderDeployment,
            created_on: bad === 'history-time-drift' ? start : olderCreated,
          });
        if (bad === 'more-deployments' && u.searchParams.get('page') === '1')
          list = [deploy, { ...deploy, id: attemptId }];
        return Response.json({ success: true, result: { deployments: list } });
      }
      if (p.endsWith('/versions/' + versionId))
        return Response.json({
          success: true,
          result: {
            id: versionId,
            resources: {
              bindings: [
                { name: 'ASSETS', type: 'assets' },
                {
                  name: 'ROOM',
                  type: 'durable_object_namespace',
                  class_name: 'RoomDO',
                  namespace_id: bad === 'do' ? '9'.repeat(32) : namespace,
                },
              ],
            },
          },
        });
      if (p.endsWith('/versions'))
        return Response.json({
          success: true,
          result: {
            items:
              u.searchParams.get('page') === '2'
                ? bad === 'extra-version'
                  ? [{ id: attemptId }]
                  : []
                : generalized
                  ? [
                      { id: versionId, metadata: { created_on: createdOn } },
                      {
                        id: bad === 'history-id-drift' ? attemptId : olderVersion,
                        metadata: { created_on: olderCreated },
                      },
                    ]
                  : [{ id: versionId }],
          },
          ...(bad === 'pagination'
            ? { result_info: { page: 1, total_count: 2, total_pages: 2 } }
            : {}),
        });
    }
    throw Error('Unexpected fake request');
  };
  return {
    config,
    registry,
    fetcher,
    state,
    get abandonCalls() {
      return abandonCalls;
    },
    get r2Writes() {
      return r2Writes;
    },
    get fetchCalls() {
      return fetchCalls;
    },
  };
}
test('read-only exact recovery status verifies baseline, terminal run and fresh gate without mutating', async () => {
  const s = await scenario();
  const result = await inspectTrustedRecovery(s.config, s.registry, owner, gameId, s.fetcher, now);
  assert.equal(result.status, 'READY_FOR_CONFIRMATION', JSON.stringify(result));
  assert.equal(result.evidence.gate.source, 'operator-attested');
  assert.match(result.confirmationDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(s.abandonCalls, 0);
  assert.equal(s.r2Writes, 0);
  const again = await inspectTrustedRecovery(s.config, s.registry, owner, gameId, s.fetcher, now);
  assert.equal(again.confirmationDigest, result.confirmationDigest);
});
test('recovery blocks disabled guard, pending evidence, bad terminal run, gate and baseline/history/R2 mismatches', async () => {
  for (const [bad, blocker] of [
    ['enabled', 'PUBLISHER_NOT_DISABLED'],
    ['pending', 'NOT_UNPUBLISHED_FAILED_ATTEMPT'],
    ['not-terminal', 'FAILED_RUN_UNVERIFIED'],
    ['new-main', 'FAILED_RUN_UNVERIFIED'],
    ['gate-true', 'GATE_UNVERIFIED'],
    ['gate-rate', 'GATE_UNVERIFIED'],
    ['stale', 'GATE_UNVERIFIED'],
    ['missing', 'GATE_UNVERIFIED'],
    ['wrong-attestation-run', 'GATE_UNVERIFIED'],
    ['marker', 'BASELINE_UNVERIFIED'],
    ['proof', 'BASELINE_UNVERIFIED'],
    ['do', 'BASELINE_UNVERIFIED'],
    ['more-deployments', 'HISTORY_UNVERIFIED'],
    ['extra-version', 'HISTORY_UNVERIFIED'],
    ['pagination', 'HISTORY_UNVERIFIED'],
    ['missing-staged', 'STAGED_ARTIFACT_UNVERIFIED'],
  ]) {
    const s = await scenario(bad);
    const result = await inspectTrustedRecovery(
      s.config,
      s.registry,
      owner,
      gameId,
      s.fetcher,
      now,
    );
    assert.equal(result.status, 'BLOCKED', bad);
    assert.deepEqual(result.blockers, [blocker], bad);
    assert.equal(s.abandonCalls, 0);
    assert.equal(s.r2Writes, 0);
  }
});
test('recovery status verifies actual App gate false or refuses nonowner and unregistered game', async () => {
  const s = await scenario('app-false');
  const result = await inspectTrustedRecovery(s.config, s.registry, owner, gameId, s.fetcher, now);
  assert.equal(result.status, 'READY_FOR_CONFIRMATION');
  assert.equal(result.evidence.gate.source, 'app');
  const before = s.fetchCalls;
  await assert.rejects(
    inspectTrustedRecovery(s.config, s.registry, 'other', gameId, s.fetcher, now),
    /ownership/,
  );
  await assert.rejects(
    inspectTrustedRecovery(s.config, s.registry, owner, 'other-game', s.fetcher, now),
    /not configured/,
  );
  assert.equal(s.fetchCalls, before);
});
test('confirmation recomputes exact evidence, refuses stale/forged challenge and only then invokes one registry CAS', async () => {
  const s = await scenario();
  const result = await inspectTrustedRecovery(s.config, s.registry, owner, gameId, s.fetcher, now);
  await assert.rejects(
    confirmTrustedRecovery(
      s.config,
      s.registry,
      owner,
      gameId,
      result.confirmationDigest,
      false,
      s.fetcher,
      now,
    ),
    /confirmation/,
  );
  await assert.rejects(
    confirmTrustedRecovery(
      s.config,
      s.registry,
      owner,
      gameId,
      `sha256:${'0'.repeat(64)}`,
      true,
      s.fetcher,
      now,
    ),
    /changed/,
  );
  assert.equal(s.abandonCalls, 0);
  const confirmed = await confirmTrustedRecovery(
    s.config,
    s.registry,
    owner,
    gameId,
    result.confirmationDigest,
    true,
    s.fetcher,
    now,
  );
  assert.equal(confirmed.status, 'ABANDONED_UNPUBLISHED_ATTEMPT');
  assert.equal(s.abandonCalls, 1);
  assert.equal(s.r2Writes, 0);
  await assert.rejects(
    confirmTrustedRecovery(
      s.config,
      s.registry,
      owner,
      gameId,
      result.confirmationDigest,
      true,
      s.fetcher,
      now,
    ),
    /changed/,
  );
  assert.equal(s.abandonCalls, 1);
});

test('exact owner-configured Canvas historic recovery verifies full pinned histories and true absent proof', async () => {
  const s = await scenario('', true);
  const result = await inspectTrustedRecovery(
    s.config,
    s.registry,
    owner,
    'canvas-club',
    s.fetcher,
    now,
  );
  assert.equal(result.status, 'READY_FOR_CONFIRMATION', JSON.stringify(result));
  assert.equal(result.evidence.baseline.proofSha256, null);
  assert.equal(result.evidence.baseline.versions.length, 2);
  assert.equal(s.abandonCalls, 0);
  await confirmTrustedRecovery(
    s.config,
    s.registry,
    owner,
    'canvas-club',
    result.confirmationDigest,
    true,
    s.fetcher,
    now,
  );
  assert.equal(s.abandonCalls, 1);
  for (const bad of [
    'history-time-drift',
    'history-id-drift',
    'more-deployments',
    'extra-version',
    'pagination',
    'proof',
    'prior-receipt',
  ]) {
    const q = await scenario(bad, true);
    const status = await inspectTrustedRecovery(
      q.config,
      q.registry,
      owner,
      'canvas-club',
      q.fetcher,
      now,
    );
    assert.equal(status.status, 'BLOCKED', bad);
    assert.equal(q.abandonCalls, 0, bad);
  }
  const missing = await scenario('missing-history', true);
  await assert.rejects(
    inspectTrustedRecovery(
      missing.config,
      missing.registry,
      owner,
      'canvas-club',
      missing.fetcher,
      now,
    ),
  );
  await assert.rejects(
    inspectTrustedRecovery(s.config, s.registry, owner, 'jade-arena', s.fetcher, now),
  );
});

test('recovery inspects exact reviewed second-shard target but never partially reads malformed later shard', async () => {
  const s = await scenario();
  const registration = JSON.parse(s.config.TRUSTED_PUBLISHER_REGISTRATIONS)[0];
  const other = {
    ...registration,
    gameId: 'other-game',
    repoId: 999,
    target: {
      ...registration.target,
      workerName: 'proother',
      routePattern: 'other-game.progamestore.online/*',
      routeId: '9'.repeat(32),
      bindings: ['ASSETS'],
      bindingResources: [{ name: 'ASSETS', type: 'assets' }],
    },
  };
  s.config.TRUSTED_PUBLISHER_REGISTRATIONS_2 = s.config.TRUSTED_PUBLISHER_REGISTRATIONS;
  s.config.TRUSTED_PUBLISHER_REGISTRATIONS = JSON.stringify([other]);
  assert.equal(
    (await inspectTrustedRecovery(s.config, s.registry, owner, gameId, s.fetcher, now)).status,
    'READY_FOR_CONFIRMATION',
  );
  s.config.TRUSTED_PUBLISHER_REGISTRATIONS_3 = '{';
  await assert.rejects(
    inspectTrustedRecovery(s.config, s.registry, owner, gameId, s.fetcher, now),
    /Game recovery is not configured/,
  );
  assert.equal(s.abandonCalls, 0);
  assert.equal(s.r2Writes, 0);
});

test('repeat recovery requires exact previous receipt, reviewed newer main, ancestry and explicit confirmation', async () => {
  const s = await scenario('', true, true);
  const result = await inspectTrustedRecovery(
    s.config,
    s.registry,
    owner,
    'canvas-club',
    s.fetcher,
    now,
  );
  assert.equal(result.status, 'READY_FOR_CONFIRMATION', JSON.stringify(result));
  assert.equal(result.evidence.repeat.currentMainSha, reviewedMain);
  assert.deepEqual(result.evidence.repeat.priorReceipt, s.state.recoveryPredecessor);
  assert.equal(s.abandonCalls, 0);
  await confirmTrustedRecovery(
    s.config,
    s.registry,
    owner,
    'canvas-club',
    result.confirmationDigest,
    true,
    s.fetcher,
    now,
  );
  assert.equal(s.abandonCalls, 1);
  assert.equal(s.r2Writes, 0);
});
test('repeat recovery fails closed on prior receipt drift, expired review, unrelated main and unverified terminal baseline', async () => {
  for (const [bad, blocker] of [
    ['repeat-missing', 'REPEAT_RECEIPT_UNVERIFIED'],
    ['repeat-tamper', 'REPEAT_RECEIPT_UNVERIFIED'],
    ['repeat-expired', 'REPEAT_RECEIPT_UNVERIFIED'],
    ['repeat-receipt-drift', 'REPEAT_RECEIPT_UNVERIFIED'],
    ['repeat-fork', 'FAILED_RUN_UNVERIFIED'],
    ['new-main', 'FAILED_RUN_UNVERIFIED'],
    ['not-terminal', 'FAILED_RUN_UNVERIFIED'],
    ['pending', 'NOT_UNPUBLISHED_FAILED_ATTEMPT'],
    ['history-id-drift', 'HISTORY_UNVERIFIED'],
    ['missing-staged', 'STAGED_ARTIFACT_UNVERIFIED'],
  ]) {
    const s = await scenario(bad, true, true);
    const result = await inspectTrustedRecovery(
      s.config,
      s.registry,
      owner,
      'canvas-club',
      s.fetcher,
      now,
    );
    assert.equal(result.status, 'BLOCKED', bad);
    assert.deepEqual(result.blockers, [blocker], bad);
    assert.equal(s.abandonCalls, 0);
    assert.equal(s.r2Writes, 0);
  }
});

test('exact per-game hold permits owner recovery while unrelated publisher stays enabled', async () => {
  const s = await scenario();
  s.config.TRUSTED_PUBLISHER_ENABLED = 'true';
  s.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = gameId;
  const read = await inspectTrustedRecovery(s.config, s.registry, owner, gameId, s.fetcher, now);
  assert.equal(read.status, 'READY_FOR_CONFIRMATION');
  assert.equal(read.evidence.maintenanceGameId, gameId);
  assert.equal(s.r2Writes, 0);
  // An old unscoped challenge may never authorize a scoped CAS or vice versa.
  delete s.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID;
  await assert.rejects(
    confirmTrustedRecovery(
      s.config,
      s.registry,
      owner,
      gameId,
      read.confirmationDigest,
      true,
      s.fetcher,
      now,
    ),
    /isolated publisher/,
  );
  s.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = 'canvas-club';
  await assert.rejects(
    confirmTrustedRecovery(
      s.config,
      s.registry,
      owner,
      gameId,
      read.confirmationDigest,
      true,
      s.fetcher,
      now,
    ),
  );
  s.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = gameId;
  await confirmTrustedRecovery(
    s.config,
    s.registry,
    owner,
    gameId,
    read.confirmationDigest,
    true,
    s.fetcher,
    now,
  );
  assert.equal(s.abandonCalls, 1);
  assert.equal(s.r2Writes, 0);
});

test('scoped hold retains terminal fence, pending checkpoint, exact owner evidence and freshness checks', async () => {
  for (const [bad, blocker] of [
    ['stale', 'GATE_UNVERIFIED'],
    ['pending', 'NOT_UNPUBLISHED_FAILED_ATTEMPT'],
    ['new-main', 'FAILED_RUN_UNVERIFIED'],
    ['missing-staged', 'STAGED_ARTIFACT_UNVERIFIED'],
  ]) {
    const s = await scenario(bad);
    s.config.TRUSTED_PUBLISHER_ENABLED = 'true';
    s.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = gameId;
    const read = await inspectTrustedRecovery(s.config, s.registry, owner, gameId, s.fetcher, now);
    assert.equal(read.status, 'BLOCKED', bad);
    assert.deepEqual(read.blockers, [blocker]);
    assert.equal(s.abandonCalls, 0);
  }
  const mismatch = await scenario();
  mismatch.config.TRUSTED_PUBLISHER_ENABLED = 'true';
  for (const scope of ['', 'INVALID!', 'canvas-club']) {
    mismatch.config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID = scope;
    const read = await inspectTrustedRecovery(
      mismatch.config,
      mismatch.registry,
      owner,
      gameId,
      mismatch.fetcher,
      now,
    );
    assert.equal(read.status, 'BLOCKED');
    assert.deepEqual(read.blockers, ['PUBLISHER_NOT_DISABLED']);
  }
});
