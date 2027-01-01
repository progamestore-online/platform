import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { deployStatus } = await import('../src/tools/release.ts');
const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const registry = {
  listGames: async () => [
    {
      id: 'owned',
      name: 'Owned',
      repo: 'progamestore-online/owned',
      ownerId: 'u',
      state: 'ready',
      createdAt: null,
    },
  ],
};

test('reports absent, running, failed, successful and stale releases with live build', async () => {
  const original = globalThis.fetch;
  let run = null;
  let build = sha;
  let down = false;
  globalThis.fetch = async (url) => {
    if (url.includes('/git/ref/')) return Response.json({ object: { sha } });
    if (url.includes('/workflows/')) return Response.json({ workflow_runs: run ? [run] : [] });
    if (String(url).includes('/jobs?'))
      return Response.json({
        jobs: [
          {
            check_run_url: 'https://api.github.com/check-runs/5',
            steps: [{ name: 'Build', conclusion: 'failure' }],
          },
        ],
      });
    if (String(url).includes('/actions/jobs/7/logs'))
      return new Response(null, {
        status: 302,
        headers: { location: 'https://fake.actions.githubusercontent.com/log' },
      });
    if (String(url).includes('fake.actions.githubusercontent.com'))
      return new Response('2026-01-01 ##[error]password=secret');
    if (url.includes('/annotations?')) return Response.json([{ message: 'password=secret' }]);
    throw Error(url);
  };
  const address = async (url) =>
    down
      ? new Response(null, { status: 503 })
      : new Response(url.includes('pgs-build-id') ? build : 'ok');
  try {
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).run, null);
    run = {
      id: 1,
      head_sha: sha,
      status: 'in_progress',
      conclusion: null,
      html_url: 'https://example.com/run',
    };
    assert.equal(
      (await deployStatus(registry, 'owned', 'token', address)).run.status,
      'in_progress',
    );
    run = { ...run, status: 'completed', conclusion: 'failure' };
    const failed = await deployStatus(registry, 'owned', 'token', address);
    assert.deepEqual(failed.failure, { step: 'Build', message: '[redacted]' });
    assert.ok(!JSON.stringify(failed).includes('secret'));
    run = { ...run, conclusion: 'success' };
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).live, 'yes');
    build = old;
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).live, 'no');
    down = true;
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).live, 'no');
    run = { ...run, head_sha: old };
    const stale = await deployStatus(registry, 'owned', 'token', address);
    assert.notEqual(stale.mainSha, stale.run.head_sha);
    assert.equal(
      (
        await deployStatus(registry, 'owned', 'token', async () => {
          throw Error('offline');
        })
      ).live,
      'unknown',
    );
    globalThis.fetch = async () => {
      throw Error('offline');
    };
    assert.equal((await deployStatus(registry, 'owned', 'token', address)).run, 'unknown');
  } finally {
    globalThis.fetch = original;
  }
});

test('publish requires owner and confirmation and only changes state for a current live successful release', async () => {
  const { publishGame } = await import('../src/tools/release.ts');
  const original = globalThis.fetch;
  let head = sha;
  let run = null;
  let address = sha;
  let changes = 0;
  const store = {
    ...registry,
    getRelease: async () => ({
      receipt: { sha, source: 'automatic', deploymentId: 'd1', deployedAt: '2026-01-01T00:00:00Z' },
    }),
    publishGame: async () => {
      changes++;
    },
  };
  globalThis.fetch = async (url) => {
    if (url.includes('/git/ref/')) return Response.json({ object: { sha: head } });
    if (url.includes('/workflows/')) return Response.json({ workflow_runs: run ? [run] : [] });
    throw Error(url);
  };
  const live = async (url) => new Response(url.includes('pgs-build-id') ? address : 'ok');
  const call = (user = 'u', dry = false, confirm = true) =>
    publishGame(store, user, 'owned', dry, confirm, undefined, 'token', live);
  try {
    await assert.rejects(call('u', false, false), /Confirmation/);
    await assert.rejects(call('other'), /ownership/);
    assert.deepEqual((await call()).missing, ['no release run']);
    run = {
      id: 1,
      head_sha: sha,
      status: 'in_progress',
      conclusion: null,
      html_url: 'https://example.com/run',
    };
    assert.ok((await call()).missing.includes('successful release'));
    run = { ...run, status: 'completed', conclusion: 'failure' };
    assert.ok((await call()).missing.includes('successful release'));
    run = { ...run, conclusion: 'success' };
    head = old;
    assert.ok((await call()).missing.includes('newest commit has not been released'));
    head = sha;
    address = old;
    assert.ok((await call()).missing.includes('live address does not serve release'));
    address = sha;
    assert.equal((await call('u', true)).published, false);
    assert.equal(changes, 0);
    const result = await call();
    assert.equal(result.published, true);
    assert.match(result.message, /does not list/);
    assert.equal(changes, 1);
    globalThis.fetch = async () => {
      throw Error('offline');
    };
    assert.ok((await call()).missing.includes('release status unknown'));
    assert.equal(changes, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test('publishing refuses when main changes during verification', async () => {
  const { publishGame } = await import('../src/tools/release.ts');
  const original = globalThis.fetch;
  let reads = 0;
  let writes = 0;
  const store = {
    ...registry,
    getRelease: async () => ({
      receipt: { sha, source: 'automatic', deploymentId: 'd1', deployedAt: '2026-01-01T00:00:00Z' },
    }),
    publishGame: async () => {
      writes++;
    },
  };
  globalThis.fetch = async (url) => {
    if (url.includes('/git/ref/'))
      return Response.json({ object: { sha: ++reads === 1 ? sha : old } });
    if (url.includes('/workflows/'))
      return Response.json({
        workflow_runs: [
          {
            id: 1,
            head_sha: sha,
            status: 'completed',
            conclusion: 'success',
            html_url: 'https://example.com/run',
          },
        ],
      });
    throw Error(url);
  };
  try {
    const result = await publishGame(
      store,
      'u',
      'owned',
      false,
      true,
      undefined,
      'token',
      async (url) => new Response(url.includes('pgs-build-id') ? sha : 'ok'),
    );
    assert.equal(result.published, false);
    assert.equal(writes, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('manual and missing receipts block catalog publication', async () => {
  const { publishGame } = await import('../src/tools/release.ts');
  const original = globalThis.fetch;
  globalThis.fetch = async (url) =>
    url.includes('/git/ref/')
      ? Response.json({ object: { sha } })
      : Response.json({
          workflow_runs: [
            {
              id: 1,
              head_sha: sha,
              status: 'completed',
              conclusion: 'success',
              html_url: 'https://example.com/run',
            },
          ],
        });
  try {
    for (const receipt of [
      null,
      { sha, source: 'manual', deploymentId: 'd', deployedAt: '2026-01-01T00:00:00Z' },
    ]) {
      const store = {
        ...registry,
        getRelease: async () => ({ receipt }),
        publishGame: async () => {
          throw Error('must not publish');
        },
      };
      const result = await publishGame(
        store,
        'u',
        'owned',
        false,
        true,
        undefined,
        'token',
        async (url) => new Response(url.includes('pgs-build-id') ? sha : 'ok'),
      );
      assert.ok(result.missing.includes('verified automatic deployment receipt'));
    }
  } finally {
    globalThis.fetch = original;
  }
});

const pin = 'c'.repeat(40),
  routeId = 'd'.repeat(32);
const registration = {
  gameId: 'owned',
  repoId: 123,
  repoOwnerId: 456,
  oidcSubjectMode: 'immutable',
  audience: 'pgs-trusted-release',
  jobWorkflowRef: `progamestore-online/platform/.github/workflows/pgs-trusted-release.yml@${pin}`,
  jobWorkflowSha: pin,
  releaseWorkflowPath: '.github/workflows/owned-release.yml',
  buildWorkflowPath: '.github/workflows/owned-build.yml',
  buildWorkflowBlobSha: 'e'.repeat(40),
  buildJobName: 'Build',
  buildRequiredSteps: ['Build', 'Test'],
  artifactName: 'pgs-owned-release',
  proofPath: 'pgs-release-proof.json',
  target: {
    accountId: '1'.repeat(32),
    zoneId: '2'.repeat(32),
    routeId,
    workerName: 'proowned',
    routePattern: 'owned.progamestore.online/*',
    bindings: ['ASSETS'],
    bindingResources: [{ name: 'ASSETS', type: 'assets' }],
    mainModule: 'worker.js',
    compatibilityDate: '2026-05-01',
    compatibilityFlags: [],
    assetConfig: {
      html_handling: 'auto-trailing-slash',
      not_found_handling: 'none',
      run_worker_first: false,
    },
  },
};
const trustedConfig = { TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([registration]) };
const genuineReceipt = {
  sha,
  source: 'automatic',
  deploymentId: '11111111-1111-4111-8111-111111111111',
  deployedAt: '2027-01-01T00:00:00Z',
  evidence: {
    versionId: '22222222-2222-4222-8222-222222222222',
    routeId,
    artifactId: 42,
    runId: 7,
    artifactDigest: `sha256:${'f'.repeat(64)}`,
    proofPath: registration.proofPath,
    proofSha256: '1'.repeat(64),
  },
};
function trustedScenario() {
  const state = {
    gameId: 'owned',
    repo: 'progamestore-online/owned',
    repoId: 123,
    ownerId: 'u',
    template: 'template-realtime',
    phase: 'DEPLOYED',
    artifactSha: sha,
    receipt: genuineReceipt,
    error: null,
    attemptId: null,
    pendingEvidence: null,
    leaseExpiresAt: null,
  };
  const verifiedRun = {
    id: 8,
    head_sha: sha,
    head_branch: 'main',
    event: 'workflow_run',
    path: registration.releaseWorkflowPath,
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://github.com/progamestore-online/owned/actions/runs/8',
    repository: { id: 123 },
    head_repository: { id: 123 },
    referenced_workflows: [{ path: registration.jobWorkflowRef, sha: pin }],
  };
  const s = { state, run: verifiedRun, marker: sha, head: sha, legacyReads: 0, writes: 0 };
  s.registry = {
    ...registry,
    getRelease: async () => structuredClone(s.state),
    publishGame: async () => s.writes++,
  };
  s.fetcher = async (url) => new Response(url.includes('pgs-build-id') ? s.marker : 'ok');
  s.github = async (url) => {
    if (url.includes('/git/ref/')) return Response.json({ object: { sha: s.head } });
    if (url.includes('/workflows/deploy.yml')) {
      s.legacyReads++;
      return Response.json({
        workflow_runs: [{ ...verifiedRun, conclusion: 'failure', head_sha: old }],
      });
    }
    if (url.includes('/workflows/owned-release.yml/runs')) {
      const u = new URL(url);
      assert.equal(u.searchParams.get('branch'), 'main');
      assert.equal(u.searchParams.get('event'), 'workflow_run');
      assert.equal(u.searchParams.get('head_sha'), s.head);
      return Response.json({ workflow_runs: s.run ? [s.run] : [], total_count: s.run ? 1 : 0 });
    }
    if (url.includes('/actions/runs/8/jobs'))
      return Response.json({ jobs: [{ steps: [{ name: 'Publisher', conclusion: 'failure' }] }] });
    throw Error(url);
  };
  return s;
}

test('registered trusted current receipt and caller ignore obsolete failed legacy deployment', async () => {
  const original = globalThis.fetch,
    s = trustedScenario();
  globalThis.fetch = s.github;
  try {
    const status = await deployStatus(s.registry, 'owned', 'token', s.fetcher, trustedConfig);
    assert.equal(status.run.id, 8);
    assert.equal(status.live, 'yes');
    assert.equal(status.liveSha, sha);
    assert.equal(status.releasePhase, 'DEPLOYED');
    assert.equal(status.verifiedAutomaticReceipt, true);
    assert.equal(s.legacyReads, 0);
    const { publishGame } = await import('../src/tools/release.ts');
    const result = await publishGame(
      s.registry,
      'u',
      'owned',
      false,
      true,
      undefined,
      'token',
      s.fetcher,
      trustedConfig,
    );
    assert.equal(result.published, true);
    assert.equal(s.writes, 1);
    assert.equal(s.legacyReads, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('registered failure reports actual release and recovery even while old live marker is healthy', async () => {
  const original = globalThis.fetch,
    s = trustedScenario();
  globalThis.fetch = s.github;
  try {
    s.state = {
      ...s.state,
      phase: 'RECOVERY_REQUIRED',
      receipt: null,
      error: 'Provider reconciliation required',
    };
    s.run = { ...s.run, conclusion: 'failure' };
    s.marker = old;
    const status = await deployStatus(s.registry, 'owned', 'token', s.fetcher, trustedConfig);
    assert.equal(status.run.id, 8);
    assert.equal(status.run.conclusion, 'failure');
    assert.equal(status.releasePhase, 'RECOVERY_REQUIRED');
    assert.equal(status.live, 'no');
    assert.equal(status.liveSha, old);
    assert.equal(status.verifiedAutomaticReceipt, false);
    assert.equal(s.legacyReads, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('registered publisher rejects forged caller, stale source, missing/mismatched receipt and non-exact marker; invalid config never falls back', async () => {
  const original = globalThis.fetch;
  const { publishGame } = await import('../src/tools/release.ts');
  try {
    for (const bad of [
      'build',
      'wrong-path',
      'wrong-pin',
      'wrong-repo',
      'stale',
      'missing-receipt',
      'bad-route',
      'wrong-marker',
      'marker-whitespace',
      'no-registration',
      'malformed-config',
      'no-run',
    ]) {
      const s = trustedScenario();
      globalThis.fetch = s.github;
      let cfg = trustedConfig;
      if (bad === 'build') s.run.event = 'push';
      if (bad === 'wrong-path') s.run.path = registration.buildWorkflowPath;
      if (bad === 'wrong-pin')
        s.run.referenced_workflows = [{ path: registration.jobWorkflowRef, sha: old }];
      if (bad === 'wrong-repo') s.run.head_repository = { id: 999 };
      if (bad === 'stale') s.head = old;
      if (bad === 'missing-receipt') s.state.receipt = null;
      if (bad === 'bad-route')
        s.state.receipt = {
          ...genuineReceipt,
          evidence: { ...genuineReceipt.evidence, routeId: '9'.repeat(32) },
        };
      if (bad === 'wrong-marker') s.marker = old;
      if (bad === 'marker-whitespace') s.marker = ` ${sha}\n`;
      if (bad === 'no-registration') cfg = {};
      if (bad === 'malformed-config') cfg = { TRUSTED_PUBLISHER_REGISTRATIONS: '{' };
      if (bad === 'no-run') s.run = null;
      const result = await publishGame(
        s.registry,
        'u',
        'owned',
        false,
        true,
        undefined,
        'token',
        s.fetcher,
        cfg,
      );
      assert.equal(result.published, false, bad);
      assert.equal(s.writes, 0, bad);
      assert.equal(s.legacyReads, 0, bad);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test('registered skipped or failed run still reports the exact public marker but never live yes without verified receipt', async () => {
  const original = globalThis.fetch;
  try {
    for (const conclusion of ['skipped', 'failure']) {
      const s = trustedScenario();
      globalThis.fetch = s.github;
      s.state = {
        ...s.state,
        phase: conclusion === 'skipped' ? 'CREATED' : 'RECOVERY_REQUIRED',
        receipt: null,
      };
      s.run = { ...s.run, conclusion };
      for (const marker of [sha, old]) {
        s.marker = marker;
        const status = await deployStatus(s.registry, 'owned', 'token', s.fetcher, trustedConfig);
        assert.equal(status.mainSha, sha);
        assert.equal(status.run.id, 8);
        assert.equal(status.run.conclusion, conclusion);
        assert.equal(status.liveSha, marker);
        assert.equal(status.live, 'no');
        assert.equal(status.verifiedAutomaticReceipt, false);
      }
    }
  } finally {
    globalThis.fetch = original;
  }
});

test('trusted deploy status recognizes second-shard registration and never falls back on malformed later shard', async () => {
  const original = globalThis.fetch,
    s = trustedScenario();
  const other = {
    ...registration,
    gameId: 'other-game',
    repoId: 999,
    target: {
      ...registration.target,
      workerName: 'proother',
      routePattern: 'other-game.progamestore.online/*',
      routeId: '9'.repeat(32),
    },
  };
  const config = {
    TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([other]),
    TRUSTED_PUBLISHER_REGISTRATIONS_2: trustedConfig.TRUSTED_PUBLISHER_REGISTRATIONS,
  };
  globalThis.fetch = s.github;
  try {
    const status = await deployStatus(s.registry, 'owned', 'token', s.fetcher, config);
    assert.equal(status.live, 'yes');
    assert.equal(status.verifiedAutomaticReceipt, true);
    const blocked = await deployStatus(s.registry, 'owned', 'token', s.fetcher, {
      ...config,
      TRUSTED_PUBLISHER_REGISTRATIONS_3: '{',
    });
    assert.equal(blocked.live, 'unknown');
    assert.equal(s.legacyReads, 0);
  } finally {
    globalThis.fetch = original;
  }
});
