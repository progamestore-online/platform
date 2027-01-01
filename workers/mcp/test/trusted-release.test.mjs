import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const {
  trustedRelease,
  CloudflareWorkerProvider,
  verifyOidcToken,
  DurableReceiptStore,
  inspectVersionHash,
  unavailableTrustedPublisher,
} = await import('../src/trusted-release.ts');
const releaseKey = await generateKeyPair('RS256', { extractable: true });
const releaseJwk = {
  ...(await exportJWK(releaseKey.publicKey)),
  kid: 'release-test',
  alg: 'RS256',
  use: 'sig',
};
globalThis.fetch = async (url) => {
  assert.equal(String(url), 'https://token.actions.githubusercontent.com/.well-known/jwks');
  return Response.json({ keys: [releaseJwk] });
};

test('OIDC verification requires a valid signature and registered claims', async () => {
  const issuer = 'https://token.actions.githubusercontent.com';
  const key = releaseKey;
  const wrongKey = await generateKeyPair('RS256');
  const jwk = {
    ...(await exportJWK(key.publicKey)),
    kid: 'release-test',
    alg: 'RS256',
    use: 'sig',
  };
  const workflowSha = 'a'.repeat(40);
  const opts = {
    audience: 'test-audience',
    repository: 'progamestore-online/game',
    repositoryId: '123',
    ref: 'refs/heads/main',
    jobWorkflowSha: workflowSha,
    expectedSha: 'b'.repeat(40),
    jobWorkflowRef: `progamestore-online/platform/.github/workflows/deploy.yml@${workflowSha}`,
  };
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: issuer,
    aud: opts.audience,
    iat: now,
    nbf: now - 1,
    exp: now + 300,
    sub: `repo:${opts.repository}:ref:${opts.ref}`,
    repository: opts.repository,
    repository_id: opts.repositoryId,
    ref: opts.ref,
    job_workflow_ref: opts.jobWorkflowRef,
    job_workflow_sha: workflowSha,
    event_name: 'push',
    sha: opts.expectedSha,
  };
  const sign = (payload, privateKey = key.privateKey) =>
    new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: 'release-test' }).sign(privateKey);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `${issuer}/.well-known/jwks`);
    return Response.json({ keys: [jwk] });
  };
  try {
    assert.deepEqual(await verifyOidcToken(await sign(claims), opts), claims);
    await assert.rejects(verifyOidcToken(await sign(claims, wrongKey.privateKey), opts));
    for (const change of [
      { aud: 'wrong' },
      { aud: [opts.audience] },
      { repository: 'progamestore-online/other' },
      { repository_id: '124' },
      { ref: 'refs/heads/other' },
      { sha: 'c'.repeat(40) },
      { job_workflow_ref: opts.jobWorkflowRef.replace('deploy.yml', 'other.yml') },
      { exp: now - 1 },
      { nbf: now + 300 },
    ])
      await assert.rejects(verifyOidcToken(await sign({ ...claims, ...change }), opts));
    const { exp, ...withoutExp } = claims;
    assert.ok(exp);
    await assert.rejects(verifyOidcToken(await sign(withoutExp), opts));
    await assert.rejects(verifyOidcToken(await sign(claims), { ...opts, jobWorkflowSha: '' }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
const cfTarget = {
  accountId: 'c1089bfcc43c1c6c2aa89e584e86f0bc',
  workerName: 'promy-game',
  zoneId: 'zone',
  routePattern: 'my-game.progamestore.online/*',
  bindings: [],
};
const withPreflight = (upload) => async (url, init) => {
  if (String(url).endsWith('/settings'))
    return Response.json({ success: true, result: { bindings: [] } });
  if (String(url).endsWith('/workers/routes'))
    return Response.json({
      success: true,
      result: [{ pattern: cfTarget.routePattern, script: cfTarget.workerName }],
    });
  return upload(url, init);
};
const fileName = Buffer.from('index.js'),
  fileContent = Buffer.from('export default {}');
const localHeader = Buffer.alloc(30);
localHeader.writeUInt32LE(0x04034b50);
localHeader.writeUInt32LE(fileContent.length, 18);
localHeader.writeUInt32LE(fileContent.length, 22);
localHeader.writeUInt16LE(fileName.length, 26);
const centralHeader = Buffer.alloc(46);
centralHeader.writeUInt32LE(0x02014b50);
centralHeader.writeUInt32LE(fileContent.length, 20);
centralHeader.writeUInt32LE(fileContent.length, 24);
centralHeader.writeUInt16LE(fileName.length, 28);
const localEntry = Buffer.concat([localHeader, fileName, fileContent]),
  centralEntry = Buffer.concat([centralHeader, fileName]);
const endRecord = Buffer.alloc(22);
endRecord.writeUInt32LE(0x06054b50);
endRecord.writeUInt16LE(1, 8);
endRecord.writeUInt16LE(1, 10);
endRecord.writeUInt32LE(centralEntry.length, 12);
endRecord.writeUInt32LE(localEntry.length, 16);
const testZip = Buffer.concat([localEntry, centralEntry, endRecord]);
const testDigest = createHash('sha256').update(testZip).digest('hex');

test('version ETag comparison uses distinct IDs and fails closed without issuing a receipt', async () => {
  const versionId = '11111111-1111-4111-8111-111111111111';
  const deploymentId = '22222222-2222-4222-8222-222222222222';
  const bundle = Buffer.from('export default {}');
  const hash = createHash('sha256').update(bundle).digest('hex');
  const response =
    (etag, id = versionId) =>
    async () =>
      Response.json({ success: true, result: { id, resources: { script: { etag } } } });
  const actual = await inspectVersionHash(
    cfTarget,
    versionId,
    deploymentId,
    bundle,
    'fake-token',
    response(hash),
  );
  assert.deepEqual(actual, { ok: true, versionId, deploymentId, localSha256: hash });
  assert.deepEqual(
    await inspectVersionHash(
      cfTarget,
      versionId,
      deploymentId,
      bundle,
      'fake-token',
      response('wrong'),
    ),
    { ok: false },
  );
  assert.deepEqual(
    await inspectVersionHash(
      cfTarget,
      versionId,
      deploymentId,
      bundle,
      'fake-token',
      response(hash, deploymentId),
    ),
    { ok: false },
  );
  assert.deepEqual(
    await inspectVersionHash(cfTarget, versionId, versionId, bundle, 'fake-token', response(hash)),
    { ok: false },
  );
  assert.deepEqual(
    await inspectVersionHash(cfTarget, versionId, deploymentId, bundle, 'fake-token', async () => {
      throw Error('offline');
    }),
    { ok: false },
  );
});

test('Cloudflare provider rejects a different account', async () => {
  assert.equal(
    (
      await new CloudflareWorkerProvider('token', cfTarget).verifyTarget({
        ...cfTarget,
        accountId: 'other',
      })
    ).ok,
    false,
  );
});
test('Cloudflare provider rejects a different worker', async () => {
  assert.equal(
    (
      await new CloudflareWorkerProvider('token', cfTarget).verifyTarget({
        ...cfTarget,
        workerName: 'other',
      })
    ).ok,
    false,
  );
});
test('Cloudflare provider rejects a prefix-matching but unregistered worker', async () => {
  assert.equal(
    (
      await new CloudflareWorkerProvider('token', cfTarget).verifyTarget({
        ...cfTarget,
        workerName: 'promy-game-other',
      })
    ).ok,
    false,
  );
});
test('Cloudflare provider rejects a different zone', async () => {
  assert.equal(
    (
      await new CloudflareWorkerProvider('token', cfTarget).verifyTarget({
        ...cfTarget,
        zoneId: 'other',
      })
    ).ok,
    false,
  );
});
test('Cloudflare provider accepts the exact registered target', async () => {
  assert.equal(
    (await new CloudflareWorkerProvider('token', cfTarget).verifyTarget({ ...cfTarget })).ok,
    true,
  );
});
test('Cloudflare preflight rejects mismatched bindings or route before upload', async () => {
  for (const mismatch of ['bindings', 'route']) {
    let uploads = 0;
    const provider = new CloudflareWorkerProvider('token', cfTarget, async (url, init) => {
      if (String(url).endsWith('/settings'))
        return Response.json({
          success: true,
          result: { bindings: mismatch === 'bindings' ? [{ name: 'OTHER' }] : [] },
        });
      if (String(url).endsWith('/workers/routes'))
        return Response.json({
          success: true,
          result: [{ pattern: cfTarget.routePattern, script: 'other' }],
        });
      uploads++;
      return new Response();
    });
    assert.equal((await provider.deploy(cfTarget, testZip, testDigest)).success, false);
    assert.equal(uploads, 0);
  }
});
test('Cloudflare deployment remains disabled after successful preflight', async () => {
  let writes = 0;
  const provider = new CloudflareWorkerProvider(
    'token',
    cfTarget,
    withPreflight(async () => {
      writes++;
      throw new Error('unexpected write');
    }),
  );
  const result = await provider.deploy(cfTarget, testZip, testDigest);
  assert.equal(result.success, false);
  assert.equal(result.error, 'Cloudflare deployment disabled');
  assert.equal(writes, 0);
});

test('a matching binding name cannot authorize a different resource or an upload', async () => {
  const target = {
    ...cfTarget,
    bindings: ['ROOM'],
    bindingResources: [{ name: 'ROOM', type: 'kv_namespace', namespace_id: 'registered-resource' }],
  };
  let writes = 0;
  const provider = new CloudflareWorkerProvider('token', target, async (url, init) => {
    if (init?.method && init.method !== 'GET') writes++;
    if (String(url).endsWith('/settings'))
      return Response.json({
        success: true,
        result: {
          bindings: [{ name: 'ROOM', type: 'kv_namespace', namespace_id: 'wrong-resource' }],
        },
      });
    if (String(url).endsWith('/workers/routes'))
      return Response.json({
        success: true,
        result: [{ pattern: target.routePattern, script: target.workerName }],
      });
    throw new Error('unexpected request');
  });
  const result = await provider.deploy(target, testZip, testDigest);
  assert.equal(result.success, false);
  assert.equal(result.error, 'Cloudflare target verification failed');
  assert.equal(writes, 0);
});

test('registered exact resource identity is required and verified by preflight', async () => {
  const binding = { name: 'CACHE', type: 'kv_namespace', namespace_id: 'registered-id' };
  const target = { ...cfTarget, bindings: ['CACHE'], bindingResources: [binding] };
  const provider = new CloudflareWorkerProvider('token', target, async (url) => {
    if (String(url).endsWith('/settings'))
      return Response.json({ success: true, result: { bindings: [binding] } });
    return Response.json({
      success: true,
      result: [{ pattern: target.routePattern, script: target.workerName }],
    });
  });
  assert.equal((await provider.verifyTarget(target)).ok, true);
  assert.equal(await provider.verifyDeployedTarget(), true);
  assert.equal(
    (await provider.deploy(target, testZip, testDigest)).error,
    'Binding preservation unavailable',
  );
  assert.equal((await provider.verifyTarget({ ...target, bindingResources: [] })).ok, false);
});

test('invalid archive returns a failure at the provider boundary', async () => {
  const provider = new CloudflareWorkerProvider(
    'token',
    cfTarget,
    withPreflight(async () => {
      throw new Error('unexpected write');
    }),
  );
  const result = await provider.deploy(cfTarget, new Uint8Array([1, 2]), '0'.repeat(64));
  assert.equal(result.success, false);
  assert.equal(result.error, 'Invalid artifact archive');
});
test('Cloudflare provider rejects a digest mismatch before upload', async () => {
  let calls = 0;
  const provider = new CloudflareWorkerProvider(
    'token',
    cfTarget,
    withPreflight(async () => {
      calls++;
      return new Response();
    }),
  );
  assert.equal((await provider.deploy(cfTarget, testZip, '0'.repeat(64))).success, false);
  assert.equal(calls, 0);
});
const sha = 'a'.repeat(40);
const workflowSha = 'b'.repeat(40);
const oidcPolicy = {
  audience: 'test-audience',
  repository: 'progamestore-online/my-game',
  repositoryId: '123',
  ref: 'refs/heads/main',
  jobWorkflowSha: workflowSha,
  jobWorkflowRef: `progamestore-online/platform/.github/workflows/deploy.yml@${workflowSha}`,
};
async function releaseToken(audience = oidcPolicy.audience) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: 'https://token.actions.githubusercontent.com',
    aud: audience,
    iat: now,
    nbf: now - 1,
    exp: now + 300,
    sub: `repo:${oidcPolicy.repository}:ref:${oidcPolicy.ref}`,
    repository: oidcPolicy.repository,
    repository_id: oidcPolicy.repositoryId,
    ref: oidcPolicy.ref,
    event_name: 'push',
    sha,
    job_workflow_ref: oidcPolicy.jobWorkflowRef,
    job_workflow_sha: workflowSha,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'release-test' })
    .sign(releaseKey.privateKey);
}
const request = {
  gameId: 'my-game',
  ownerId: 'owner',
  sha,
  workerName: 'promy-game',
  route: 'my-game.progamestore.online/*',
  binding: 'ROOM',
  oidcToken: await releaseToken(),
};
const receiptEntries = new Map();
const receiptStore = new DurableReceiptStore({
  put: async (key, value) => {
    receiptEntries.set(key, value);
  },
  get: async (key) => receiptEntries.get(key) ?? null,
});
function setup() {
  const state = {
    gameId: 'my-game',
    ownerId: 'owner',
    repo: 'progamestore-online/my-game',
    repoId: 123,
    template: 'template-realtime',
    phase: 'CREATED',
    artifactSha: null,
    receipt: null,
    error: null,
  };
  let calls = 0;
  const store = {
    getRelease: async (id) => (id === state.gameId ? structuredClone(state) : null),
    beginRelease: async (_id, _owner, value) => {
      state.phase = 'DEPLOYING';
      state.artifactSha = value;
      return {
        status: 'ACQUIRED',
        attemptId: '11111111-1111-4111-8111-111111111111',
        leaseExpiresAt: 9999999999,
      };
    },
    finishRelease: async (_id, _sha, _attempt, receipt) => {
      state.phase = 'DEPLOYED';
      state.receipt = receipt;
    },
    failRelease: async () => {
      state.phase = 'CREATED';
      state.error = 'Trusted deployment failed';
    },
  };
  const provider = {
    validateArtifact: async (_target, value) => ({ sha: value }),
    deploy: async (_target, value) => {
      calls++;
      assert.equal(state.phase, 'DEPLOYING');
      return {
        sha: value,
        scriptHash: 'c'.repeat(64),
        deploymentId: 'deploy-1',
        versionId: 'version-1',
        routeId: 'route-1',
        deployedAt: '2025-01-01T00:00:00.000Z',
      };
    },
    verifyLive: async (_target, _sha, evidence) => {
      assert.deepEqual(evidence, {
        deploymentId: 'deploy-1',
        versionId: 'version-1',
        routeId: 'route-1',
      });
      return true;
    },
  };
  return {
    store,
    provider,
    get state() {
      return state;
    },
    get calls() {
      return calls;
    },
  };
}
test('validates target and artifact before deploying; replay returns receipt', async () => {
  const x = setup();
  for (const changes of [
    { gameId: 'other' },
    { ownerId: 'other' },
    { workerName: 'proother' },
    { route: 'other.progamestore.online/*' },
    { binding: 'GAME' },
  ])
    await assert.rejects(
      trustedRelease(x.store, x.provider, oidcPolicy, { ...request, ...changes }, receiptStore),
      /not allowed/,
    );
  await assert.rejects(
    trustedRelease(
      x.store,
      { ...x.provider, validateArtifact: async () => ({ sha: 'b'.repeat(40) }) },
      oidcPolicy,
      request,
      receiptStore,
    ),
    /SHA mismatch/,
  );
  const receipt = await trustedRelease(x.store, x.provider, oidcPolicy, request, receiptStore);
  assert.equal(receipt.sha, sha);
  assert.equal(x.state.phase, 'DEPLOYED');
  assert.deepEqual(
    await trustedRelease(x.store, x.provider, oidcPolicy, request, receiptStore),
    receipt,
  );
  assert.equal(x.calls, 1);
});
test('concurrent same-SHA releases activate the mock provider once', async () => {
  const x = setup();
  let acquired = false;
  let releaseProvider;
  const gate = new Promise((resolve) => {
    releaseProvider = resolve;
  });
  const store = {
    ...x.store,
    beginRelease: async () => {
      if (acquired)
        return { status: 'IN_FLIGHT', attemptId: 'attempt', leaseExpiresAt: 9999999999 };
      acquired = true;
      x.state.phase = 'DEPLOYING';
      return { status: 'ACQUIRED', attemptId: 'attempt', leaseExpiresAt: 9999999999 };
    },
  };
  const provider = {
    ...x.provider,
    deploy: async (...args) => {
      await gate;
      return x.provider.deploy(...args);
    },
  };
  const first = trustedRelease(store, provider, oidcPolicy, request, receiptStore);
  const second = trustedRelease(store, provider, oidcPolicy, request, receiptStore);
  const status = await Promise.race([first, second]);
  assert.equal(status.status, 'IN_FLIGHT');
  releaseProvider();
  await Promise.all([first, second]);
  assert.equal(x.calls, 1);
});

test('an unresolved expired lease does not activate before reconciliation', async () => {
  const x = setup();
  const store = {
    ...x.store,
    beginRelease: async () => ({
      status: 'RECOVERY_REQUIRED',
      attemptId: 'old-attempt',
      sha,
    }),
  };
  const result = await trustedRelease(store, x.provider, oidcPolicy, request, receiptStore);
  assert.equal(result.status, 'RECOVERY_REQUIRED');
  assert.equal(x.calls, 0);
});

test('records a safe failure and keeps an uncertain attempt locked', async () => {
  const x = setup();
  await assert.rejects(
    trustedRelease(
      x.store,
      {
        ...x.provider,
        deploy: async () => {
          throw Error('provider details');
        },
      },
      oidcPolicy,
      request,
      receiptStore,
    ),
    /provider details/,
  );
  assert.equal(x.state.phase, 'DEPLOYING');
});

test('OIDC gate stores a verified receipt and rejects a wrong audience before provider calls', async () => {
  const valid = setup();
  const receipt = await trustedRelease(
    valid.store,
    valid.provider,
    oidcPolicy,
    request,
    receiptStore,
  );
  assert.deepEqual(valid.state.receipt, receipt);
  assert.strictEqual(valid.state.receipt.sha, sha);
  assert.strictEqual(valid.state.receipt.source, 'automatic');
  assert.ok(valid.state.receipt.deployedAt);
  assert.ok(valid.state.receipt.deploymentId);
  const invalid = setup();
  let providerCalls = 0;
  const provider = {
    ...invalid.provider,
    validateArtifact: async () => {
      providerCalls++;
      throw Error('unexpected');
    },
  };
  await assert.rejects(
    trustedRelease(
      invalid.store,
      provider,
      oidcPolicy,
      { ...request, oidcToken: await releaseToken('wrong-audience') },
      receiptStore,
    ),
  );
  assert.equal(providerCalls, 0);
  assert.equal(invalid.calls, 0);
});

test('trustedRelease rejects after deploy if finishRelease throws', async () => {
  const x = setup();
  receiptEntries.clear();
  const store = {
    ...x.store,
    finishRelease: async () => {
      throw Error('receipt storage failed');
    },
  };
  await assert.rejects(
    trustedRelease(store, x.provider, oidcPolicy, request, receiptStore),
    /receipt storage failed/,
  );
  assert.equal(x.calls, 1);
  assert.equal(x.state.phase, 'DEPLOYING');
  assert.equal(receiptEntries.has('receipt:deploy-1'), false);
});

test('writes a durable success receipt', async () => {
  receiptEntries.clear();
  const x = setup();
  await trustedRelease(x.store, x.provider, oidcPolicy, request, receiptStore);
  const record = JSON.parse(receiptEntries.get('receipt:deploy-1'));
  assert.deepEqual(record, {
    deploymentId: 'deploy-1',
    workerName: request.workerName,
    scriptHash: 'c'.repeat(64),
    routeId: 'route-1',
    timestamp: '2025-01-01T00:00:00.000Z',
    status: 'success',
  });
});
test('writes a durable failure receipt and rethrows deployment error', async () => {
  receiptEntries.clear();
  const x = setup();
  const failure = new Error('provider failure');
  await assert.rejects(
    trustedRelease(
      x.store,
      {
        ...x.provider,
        deploy: async () => {
          throw failure;
        },
      },
      oidcPolicy,
      request,
      receiptStore,
    ),
    (e) => e === failure,
  );
  assert.equal(receiptEntries.size, 1);
  const [key, value] = [...receiptEntries][0];
  const record = JSON.parse(value);
  assert.equal(key, 'receipt-attempt:' + record.attemptId);
  assert.match(record.attemptId, /^[0-9a-f-]{36}$/);
  assert.equal(record.deploymentId, undefined);
  assert.equal(record.status, 'failure');
  assert.equal(record.errorMessage, 'Trusted deployment failed');
});

test('publisher is disabled by default and remains unavailable without trusted registration', async () => {
  for (const flag of [undefined, 'false', 'true']) {
    const response = unavailableTrustedPublisher(flag);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, flag === 'true' ? /not configured/ : /disabled/);
  }
});

test('active deployment verification requires exact Cloudflare evidence and public marker', async () => {
  const versionId = '11111111-1111-4111-8111-111111111111';
  const deploymentId = '22222222-2222-4222-8222-222222222222';
  const routeId = '33333333333333333333333333333333';
  const target = { ...cfTarget, zoneId: '44444444444444444444444444444444', routeId };
  const expected = { versionId, deploymentId, routeId, sha: 'a'.repeat(40) };
  for (const bad of [null, 'route', 'version', 'deployment', 'percentage', 'marker', 'offline']) {
    const fetcher = async (url, init) => {
      const path = String(url);
      if (path.startsWith('https://my-game.progamestore.online/')) {
        assert.equal(init.headers.Authorization, undefined);
        if (bad === 'offline') throw new Error('offline');
        return new Response(bad === 'marker' ? 'wrong' : `${expected.sha}\n`);
      }
      assert.equal(init.headers.Authorization, 'Bearer token');
      if (path.endsWith('/settings'))
        return Response.json({ success: true, result: { bindings: [] } });
      if (path.endsWith('/workers/routes'))
        return Response.json({
          success: true,
          result: [{ id: routeId, pattern: target.routePattern, script: target.workerName }],
        });
      if (path.endsWith(`/workers/routes/${routeId}`))
        return Response.json({
          success: true,
          result: {
            id: routeId,
            pattern: target.routePattern,
            script: bad === 'route' ? 'other' : target.workerName,
          },
        });
      if (path.endsWith(`/versions/${versionId}`))
        return Response.json({
          success: true,
          result: { id: bad === 'version' ? deploymentId : versionId },
        });
      if (path.endsWith('/deployments'))
        return Response.json({
          success: true,
          result: {
            deployments: [
              {
                id: bad === 'deployment' ? versionId : deploymentId,
                strategy: 'percentage',
                versions: [{ version_id: versionId, percentage: bad === 'percentage' ? 50 : 100 }],
              },
            ],
          },
        });
      throw new Error('unexpected request');
    };
    const provider = new CloudflareWorkerProvider('token', target, fetcher);
    assert.equal(await provider.verifyCurrentDeployment(expected), bad === null, String(bad));
  }
  const provider = new CloudflareWorkerProvider('token', target, async () => {
    throw new Error('unexpected');
  });
  assert.equal(await provider.verifyCurrentDeployment({ ...expected, routeId: 'wrong' }), false);
  assert.equal(
    await provider.verifyCurrentDeployment({ ...expected, deploymentId: versionId }),
    false,
  );
});

test('release rejects equal version and deployment IDs before issuing a success receipt', async () => {
  const x = setup();
  receiptEntries.clear();
  await assert.rejects(
    trustedRelease(
      x.store,
      {
        ...x.provider,
        deploy: async (_target, value) => ({
          sha: value,
          scriptHash: 'c'.repeat(64),
          deploymentId: 'same',
          versionId: 'same',
          routeId: 'route-1',
          deployedAt: '2025-01-01T00:00:00.000Z',
        }),
      },
      oidcPolicy,
      request,
      receiptStore,
    ),
    /Deployment verification failed/,
  );
  assert.equal(receiptEntries.has('receipt:same'), false);
});

test('service entrypoint and asset routing must match independently registered values', async () => {
  const target = {
    ...cfTarget,
    bindings: ['COMMUNITY', 'ASSETS'],
    bindingResources: [
      {
        name: 'COMMUNITY',
        type: 'service',
        service: 'progamestore-mcp',
        environment: 'production',
        entrypoint: 'InfluencaCommunity',
      },
      { name: 'ASSETS', type: 'assets' },
    ],
    assetConfig: {
      html_handling: 'auto-trailing-slash',
      not_found_handling: 'single-page-application',
      run_worker_first: true,
    },
  };
  const provider = new CloudflareWorkerProvider('token', target, async () => {
    throw Error('unexpected fetch');
  });
  assert.equal((await provider.verifyTarget(target)).ok, true);
  assert.equal(
    (
      await provider.verifyTarget({
        ...target,
        bindingResources: [
          { ...target.bindingResources[0], entrypoint: 'Other' },
          target.bindingResources[1],
        ],
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await provider.verifyTarget({
        ...target,
        assetConfig: { ...target.assetConfig, run_worker_first: false },
      })
    ).ok,
    false,
  );
});

test('registered metadata contains asset token, routing and exact service entrypoint', async () => {
  const target = {
    ...cfTarget,
    bindings: ['COMMUNITY', 'ASSETS'],
    bindingResources: [
      {
        name: 'COMMUNITY',
        type: 'service',
        service: 'progamestore-mcp',
        environment: 'production',
        entrypoint: 'InfluencaCommunity',
      },
      { name: 'ASSETS', type: 'assets' },
    ],
    mainModule: 'main.js',
    compatibilityDate: '2025-01-01',
    compatibilityFlags: [],
    assetConfig: {
      html_handling: 'auto-trailing-slash',
      not_found_handling: 'single-page-application',
      run_worker_first: ['/api/*', '!/api/docs/*'],
    },
  };
  const provider = new CloudflareWorkerProvider('token', target, async () => {
    throw Error('unexpected fetch');
  });
  const metadata = await provider.createAssetMetadata(target, 'COMPLETION_TOKEN');
  assert.deepEqual(metadata.assets, { jwt: 'COMPLETION_TOKEN', config: target.assetConfig });
  assert.deepEqual(metadata.bindings, target.bindingResources);
  assert.equal(metadata.main_module, 'main.js');
  await assert.rejects(
    provider.createAssetMetadata({ ...target, mainModule: 'other.js' }, 'COMPLETION_TOKEN'),
  );
  await assert.rejects(provider.createAssetMetadata(target, ''));
  const invalid = {
    ...target,
    assetConfig: { ...target.assetConfig, run_worker_first: ['!/private/*'] },
  };
  const invalidProvider = new CloudflareWorkerProvider('token', invalid, async () => {
    throw Error('unexpected fetch');
  });
  await assert.rejects(invalidProvider.createAssetMetadata(invalid, 'COMPLETE'));
});

test('Durable Object active version readback pins local Worker, class and existing namespace', async () => {
  const versionId = '11111111-1111-4111-8111-111111111111';
  const deploymentId = '22222222-2222-4222-8222-222222222222';
  const routeId = '3'.repeat(32);
  const namespaceId = '4'.repeat(32);
  const registered = {
    name: 'ROOM',
    type: 'durable_object_namespace',
    class_name: 'RoomDO',
    script_name: cfTarget.workerName,
    namespace_id: namespaceId,
  };
  const local = {
    name: registered.name,
    type: registered.type,
    class_name: registered.class_name,
    namespace_id: namespaceId,
  };
  const asset = { name: 'ASSETS', type: 'assets' };
  const target = {
    ...cfTarget,
    zoneId: '5'.repeat(32),
    routeId,
    bindings: ['ROOM', 'ASSETS'],
    bindingResources: [registered, asset],
    mainModule: 'worker.js',
    compatibilityDate: '2026-05-01',
    compatibilityFlags: [],
    assetConfig: {
      html_handling: 'auto-trailing-slash',
      not_found_handling: 'single-page-application',
      run_worker_first: false,
    },
  };
  const expected = { versionId, deploymentId, routeId, sha: 'a'.repeat(40) };
  for (const [label, binding, valid] of [
    ['omitted local script', local, true],
    ['explicit local script', registered, true],
    ['other script', { ...local, script_name: 'other-worker' }, false],
    ['wrong namespace', { ...local, namespace_id: '6'.repeat(32) }, false],
    ['wrong class', { ...local, class_name: 'OtherDO' }, false],
    ['missing namespace', { ...local, namespace_id: undefined }, false],
    ['different environment', { ...local, environment: 'other' }, false],
  ]) {
    let writes = 0;
    const provider = new CloudflareWorkerProvider('token', target, async (url, init) => {
      if (init?.method && init.method !== 'GET') writes++;
      const path = String(url);
      if (path.endsWith('/deployments'))
        return Response.json({
          success: true,
          result: {
            deployments: [
              {
                id: deploymentId,
                strategy: 'percentage',
                versions: [{ version_id: versionId, percentage: 100 }],
              },
            ],
          },
        });
      if (path.endsWith(`/versions/${versionId}`))
        return Response.json({
          success: true,
          result: { id: versionId, resources: { bindings: [asset, binding] } },
        });
      const route = { id: routeId, pattern: target.routePattern, script: target.workerName };
      if (path.endsWith('/workers/routes'))
        return Response.json({ success: true, result: [route] });
      if (path.endsWith(`/workers/routes/${routeId}`))
        return Response.json({ success: true, result: route });
      if (path.endsWith('/pgs-build-id.txt')) return new Response(expected.sha);
      throw new Error('Unexpected provider request');
    });
    assert.equal(await provider.verifyDeployedTarget(), valid, label);
    assert.equal(await provider.verifyCurrentDeployment(expected), valid, label);
    assert.equal(writes, 0, label);
    if (valid) {
      const metadata = await provider.createAssetMetadata(target, 'COMPLETE');
      assert.deepEqual(metadata.bindings, [
        { name: 'ROOM', type: 'durable_object_namespace', class_name: 'RoomDO' },
        asset,
      ]);
      assert.equal('migrations' in metadata, false);
    }
  }
  const incomplete = { ...target, bindingResources: [local, asset] };
  const provider = new CloudflareWorkerProvider('token', incomplete, async () => {
    throw Error('unexpected');
  });
  assert.equal((await provider.verifyTarget(incomplete)).ok, false);
});

test('provider invokes the native-style fetch without the provider receiver', async () => {
  const target = { ...cfTarget, routeId: '3'.repeat(32) };
  let calls = 0;
  // workerd's actual native fetch throws Illegal invocation when the caller
  // supplies the provider object as this; Node's ordinary fetch does not.
  const receiverCheckedFetch = async function (url, init) {
    assert.equal(this, undefined, 'must not invoke native fetch as a provider method');
    calls++;
    assert.equal(init.redirect, 'error');
    if (String(url).endsWith('/manifest.json')) {
      assert.equal(init.headers.Authorization, undefined);
      return new Response('{"name":"test"}');
    }
    if (String(url).endsWith('/settings'))
      return Response.json({ success: true, result: { bindings: [] } });
    if (String(url).endsWith('/workers/routes'))
      return Response.json({
        success: true,
        result: [{ id: target.routeId, pattern: target.routePattern, script: target.workerName }],
      });
    throw Error('unexpected provider request');
  };
  const provider = new CloudflareWorkerProvider('token', target, receiverCheckedFetch);
  assert.equal(
    await provider.publicAssetHash('manifest.json'),
    createHash('sha256').update('{"name":"test"}').digest('hex'),
  );
  assert.equal(await provider.verifyDeployedTarget(), true);
  assert.equal(calls, 3);
});
