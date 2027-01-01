import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const {
  prepareStaticPublication: prepare,
  staticBuildSteps,
  staticPackageJobName,
  staticPackageSteps,
  staticBuildWorkflowPath,
  staticReleaseAudience,
  staticReleaseWorkflowPath,
} = await import('../src/static-artifact-admission.ts');
const { stageAndActivateStaticPublication: activate } = await import(
  '../src/static-publication.ts'
);
const { staticHostFetch } = await import('../src/static-host.ts');
const { staticRevisionBase } = await import('../src/static-host-contract.ts');
const key = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...(await exportJWK(key.publicKey)), kid: 'synthetic-static', alg: 'RS256' };
const issuer = 'https://token.actions.githubusercontent.com';
globalThis.fetch = async (url) => {
  assert.equal(String(url), `${issuer}/.well-known/jwks`);
  return Response.json({ keys: [jwk] });
};
const sourceSha = 'a'.repeat(40),
  releaseSha = 'b'.repeat(40);
const registration = {
  profile: 'pgs-static-v1',
  gameId: 'synthetic-static',
  ownerId: 'synthetic-owner',
  repoId: 123,
  repoOwnerId: 456,
  oidcSubjectMode: 'immutable',
  jobWorkflowSha: 'c'.repeat(40),
  releaseWorkflowBlobSha: 'd'.repeat(40),
  buildWorkflowBlobSha: 'e'.repeat(40),
  buildJobName: 'Build static game',
  navigation: 'spa',
};
const repo = `progamestore-online/${registration.gameId}`;
const base = `https://api.github.com/repos/${repo}`;
const download = 'https://productionresultssa1.blob.core.windows.net/synthetic.zip';
const rawDownload = 'https://productionresultssa1.blob.core.windows.net/raw-synthetic.zip';
const rawArtifactId = 43;
const digest = (content) => createHash('sha256').update(Buffer.from(content)).digest('hex');
const sha256 = (content) => `sha256:${digest(content)}`;
const markerPath = 'assets/pgs-build-id.txt';
const proofPath = 'assets/pgs-release-proof.json';
const indexPath = 'assets/index.html';
const runId = 7,
  releaseRunId = 8,
  artifactId = 42;
async function signed(overrides = {}, signingKey = key.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: staticReleaseAudience,
    sub: 'repo:progamestore-online@456/synthetic-static@123:ref:refs/heads/main',
    iat: now,
    nbf: now - 1,
    exp: now + 300,
    repository: repo,
    repository_id: '123',
    repository_owner: 'progamestore-online',
    repository_owner_id: '456',
    ref: 'refs/heads/main',
    event_name: 'workflow_run',
    workflow_ref: `${repo}/${staticReleaseWorkflowPath}@refs/heads/main`,
    workflow_sha: releaseSha,
    sha: releaseSha,
    job_workflow_ref: `progamestore-online/platform/.github/workflows/pgs-static-publisher.yml@${registration.jobWorkflowSha}`,
    job_workflow_sha: registration.jobWorkflowSha,
    run_id: String(releaseRunId),
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .sign(signingKey);
}
function zip(entries, { deflate = false, descriptor = false, orphan = false } = {}) {
  const body = [],
    dir = [];
  let offset = 0;
  for (const [path, value] of entries) {
    const name = Buffer.from(path),
      raw = Buffer.from(value),
      content = deflate ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30),
      central = Buffer.alloc(46),
      extra = descriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(descriptor ? 8 : 0, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    if (!descriptor) {
      local.writeUInt32LE(content.length, 18);
      local.writeUInt32LE(raw.length, 22);
    }
    local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(descriptor ? 8 : 0, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    if (descriptor) {
      extra.writeUInt32LE(0x08074b50);
      extra.writeUInt32LE(content.length, 8);
      extra.writeUInt32LE(raw.length, 12);
    }
    body.push(local, name, content, extra);
    dir.push(central, name);
    offset += local.length + name.length + content.length + extra.length;
  }
  if (orphan) {
    const extra = Buffer.from('unindexed local bytes');
    body.push(extra);
    offset += extra.length;
  }
  const directory = Buffer.concat(dir),
    tail = Buffer.alloc(22);
  tail.writeUInt32LE(0x06054b50);
  tail.writeUInt16LE(entries.length, 8);
  tail.writeUInt16LE(entries.length, 10);
  tail.writeUInt32LE(directory.length, 12);
  tail.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, directory, tail]);
}
function files(changes = {}, proofChanges = {}) {
  const content = {
    [indexPath]: `<!doctype html><script src="${staticRevisionBase(sourceSha)}app.js"></script><h1>STATIC test</h1>`,
    'assets/app.js': 'console.log("synthetic")',
    'assets/assets/pixel.png': Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
    [markerPath]: `${sourceSha}\n`,
    ...changes,
  };
  const proof = {
    profile: 'pgs-static-v1',
    source_sha: sourceSha,
    revision_base: staticRevisionBase(sourceSha),
    raw_artifact_id: rawArtifactId,
    raw_artifact_digest: sha256(
      zip(
        Object.entries(content)
          .filter(([p]) => p !== markerPath)
          .map(([p, v]) => [p.slice(7), v]),
      ),
    ),
    sha256: Object.fromEntries(Object.entries(content).map(([p, v]) => [p, digest(v)])),
    ...proofChanges,
  };
  return [...Object.entries(content), [proofPath, JSON.stringify(proof)]];
}
function fixture(archive = zip(files()), overrides = {}) {
  const rawArchive =
    overrides.rawArchive ??
    zip(
      files()
        .filter(([p]) => p !== markerPath && p !== proofPath)
        .map(([p, v]) => [p.slice(7), v]),
    );
  const calls = [],
    guardCalls = [];
  const request = {
    gameId: registration.gameId,
    sourceSha,
    buildRunId: runId,
    artifactId,
    artifactDigest: sha256(archive),
  };
  const meta = {
    id: artifactId,
    name: `pgs-${registration.gameId}-static`,
    expired: false,
    size_in_bytes: archive.length,
    digest: request.artifactDigest,
    workflow_run: {
      id: runId,
      repository_id: registration.repoId,
      head_repository_id: registration.repoId,
      head_branch: 'main',
      head_sha: sourceSha,
    },
  };
  const rawMeta = {
    ...meta,
    id: rawArtifactId,
    name: `pgs-${registration.gameId}-raw-static`,
    size_in_bytes: rawArchive.length,
    digest: sha256(rawArchive),
    ...overrides.rawMeta,
  };
  const repository = {
    id: registration.repoId,
    full_name: repo,
    default_branch: 'main',
    owner: { id: registration.repoOwnerId, login: 'progamestore-online' },
  };
  const buildRun = {
    id: runId,
    path: staticBuildWorkflowPath,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    head_sha: sourceSha,
    head_branch: 'main',
    repository: { id: 123 },
    head_repository: { id: 123 },
  };
  const releaseRun = {
    id: releaseRunId,
    path: staticReleaseWorkflowPath,
    event: 'workflow_run',
    status: 'in_progress',
    head_sha: releaseSha,
    head_branch: 'main',
    repository: { id: 123 },
    head_repository: { id: 123 },
  };
  const buildFile = {
    type: 'file',
    path: staticBuildWorkflowPath,
    sha: registration.buildWorkflowBlobSha,
  };
  const releaseFile = {
    type: 'file',
    path: staticReleaseWorkflowPath,
    sha: registration.releaseWorkflowBlobSha,
  };
  const jobs = {
    total_count: 2,
    jobs: [
      {
        name: registration.buildJobName,
        run_id: runId,
        head_sha: sourceSha,
        status: 'completed',
        conclusion: 'success',
        steps: staticBuildSteps.map((name) => ({
          name,
          status: 'completed',
          conclusion: 'success',
        })),
      },
      {
        name: staticPackageJobName,
        run_id: runId,
        head_sha: sourceSha,
        status: 'completed',
        conclusion: 'success',
        steps: staticPackageSteps.map((name) => ({
          name,
          status: 'completed',
          conclusion: 'success',
        })),
      },
    ],
  };
  const currentGame = {
    profile: registration.profile,
    gameId: registration.gameId,
    ownerId: registration.ownerId,
    repoId: registration.repoId,
    repository: repo,
  };
  let mainReads = 0;
  const githubFetch = async (url, options) => {
    const u = String(url);
    calls.push(u);
    if (u === rawDownload) {
      assert.equal(options.headers, undefined);
      return new Response(overrides.rawBody ?? rawArchive);
    }
    if (u === download) {
      assert.equal(options.headers, undefined, 'App token never sent to blob storage');
      return new Response(overrides.archiveBody ?? archive);
    }
    assert.equal(options.headers.Authorization, 'Bearer fixture-read-token');
    assert.ok(u.startsWith(base));
    const path = u.slice(base.length);
    if (path === '') return Response.json({ ...repository, ...overrides.repo });
    if (path === '/commits/main') {
      mainReads++;
      return Response.json({ sha: overrides.main?.(mainReads) ?? sourceSha });
    }
    if (path === `/actions/runs/${runId}`)
      return Response.json({ ...buildRun, ...overrides.buildRun });
    if (path === `/actions/runs/${releaseRunId}`)
      return Response.json({ ...releaseRun, ...overrides.releaseRun });
    if (path === `/contents/${staticBuildWorkflowPath}?ref=${sourceSha}`)
      return Response.json({ ...buildFile, ...overrides.buildFile });
    if (path === `/contents/${staticReleaseWorkflowPath}?ref=${releaseSha}`)
      return Response.json({ ...releaseFile, ...overrides.releaseFile });
    if (path === `/actions/runs/${runId}/jobs?per_page=100`)
      return Response.json(overrides.jobs ?? jobs);
    if (path === `/actions/runs/${runId}/artifacts?per_page=100`)
      return Response.json({
        total_count: 2,
        artifacts: [{ ...meta, ...overrides.meta }, rawMeta],
      });
    if (path === `/actions/artifacts/${rawArtifactId}/zip`)
      return new Response(null, { status: 302, headers: { location: rawDownload } });
    if (path === `/actions/artifacts/${artifactId}/zip`)
      return new Response(null, { status: 302, headers: { location: download } });
    throw Error(`Unexpected source read: ${path}`);
  };
  const context = {
    registration: { ...registration, ...overrides.registration },
    githubReadToken: 'fixture-read-token',
    githubFetch,
    readCurrentGame: async () => ({ ...currentGame, ...overrides.currentGame }),
    assertReleaseFence: async (identity) => {
      guardCalls.push(identity);
      assert.ok(Object.isFrozen(identity));
      await overrides.guard?.(identity, guardCalls.length);
    },
    previous: overrides.previous ?? null,
  };
  return { request, context, calls, guardCalls };
}
function memoryBucket() {
  const objects = new Map();
  let etag = 0;
  const bucket = {
    async put(key, input, options) {
      assert.equal(options.sha256, digest(input));
      const current = objects.get(key);
      if (options.onlyIf.etagDoesNotMatch === '*' && current) return null;
      if (options.onlyIf.etagMatches && current?.etag !== options.onlyIf.etagMatches) return null;
      const raw = Uint8Array.from(new Uint8Array(input));
      const item = {
        key,
        size: raw.byteLength,
        etag: `synthetic-${++etag}`,
        raw,
        checksums: { sha256: Uint8Array.from(Buffer.from(digest(raw), 'hex')).buffer },
      };
      objects.set(key, item);
      return item;
    },
    async get(key) {
      const item = objects.get(key);
      return item
        ? {
            ...item,
            body: new Response(item.raw).body,
            arrayBuffer: async () => Uint8Array.from(item.raw).buffer,
          }
        : null;
    },
  };
  return bucket;
}

test('signed reviewed STATIC artifact with stored or deflated entries feeds exact per-file phase2 accessor and stable host', async () => {
  for (const options of [{}, { deflate: true }, { deflate: true, descriptor: true }]) {
    const f = fixture(zip(files(), options));
    const p = await prepare(await signed(), f.request, f.context);
    assert.equal(p.admission.manifest.sourceSha, sourceSha);
    assert.equal(p.admission.artifactId, artifactId);
    assert.equal(p.admission.runId, runId);
    assert.equal(p.identity.releasingSha, releaseSha);
    assert.equal(p.identity.releasingRunId, releaseRunId);
    assert.equal(f.guardCalls.length, 2);
    assert.ok(Object.isFrozen(p.admission.manifest.assets));
    const js = p.admission.manifest.assets.find((x) => x.path === 'app.js');
    const returned = await p.assets.readVerifiedAsset(js);
    returned[0] ^= 255;
    assert.equal(digest(await p.assets.readVerifiedAsset(js)), js.sha256);
    await assert.rejects(
      p.assets.readVerifiedAsset({ ...js, sha256: '0'.repeat(64) }),
      /descriptor/,
    );
    await assert.rejects(
      p.assets.readVerifiedAsset({ ...js, path: 'modules/worker.js' }),
      /descriptor/,
    );
    const bucket = memoryBucket();
    const result = await activate(p.admission, {
      bucket,
      assets: p.assets,
      assertCurrentAdmission: async () => {
        assert.equal(p.identity.registration.profile, 'pgs-static-v1');
      },
    });
    assert.equal(result.status, 'verified');
    assert.equal(result.evidence.artifactDigest, f.request.artifactDigest);
    const response = await staticHostFetch(
      new Request('https://synthetic-static.progamestore.online/'),
      { STATIC_HOST_ENABLED: 'true', STATIC_GAMES: bucket },
    );
    assert.equal(response.status, 200);
    assert.match(await response.text(), /STATIC test/);
  }
});

test('reject signed identity, stateful audience/reusable workflow, wrong repository owner and invalid signatures before GitHub reads', async () => {
  const wrongKey = await generateKeyPair('RS256');
  const tokens = [
    await signed({ aud: 'https://mcp.progamestore.online/release' }),
    await signed({
      job_workflow_ref: `progamestore-online/platform/.github/workflows/publisher.yml@${registration.jobWorkflowSha}`,
    }),
    await signed({ repository_owner_id: '999' }),
    await signed({ run_id: String(runId) }),
    await signed({}, wrongKey.privateKey),
    await signed({ event_name: 'push' }),
  ];
  for (const token of tokens) {
    const f = fixture();
    await assert.rejects(prepare(token, f.request, f.context), /signed workflow/);
    assert.equal(f.calls.length, 0);
  }
});

test('only operator-reviewed explicit static registration, owner and current source are admitted', async () => {
  for (const overrides of [
    { registration: { profile: 'pgs-worker-v1' } },
    { registration: { gameId: 'influenca' } },
    { registration: { workerName: 'worker' } },
    { currentGame: { profile: 'pgs-worker-v1' } },
    { currentGame: { ownerId: 'other' } },
    { currentGame: { repoId: 999 } },
    { repo: { owner: { id: 999, login: 'progamestore-online' } } },
    { main: () => releaseSha },
    {
      guard: () => {
        throw Error('stale trusted fence');
      },
    },
    {
      guard: (_i, n) => {
        if (n === 2) throw Error('changed trusted fence');
      },
    },
    { main: (n) => (n === 3 ? releaseSha : sourceSha) },
  ]) {
    const f = fixture(undefined, overrides);
    await assert.rejects(prepare(await signed(), f.request, f.context));
  }
});

test('release run metadata, exact release and build workflow pins and successful required jobs/steps mandatory', async () => {
  for (const overrides of [
    { releaseRun: { head_sha: sourceSha } },
    { releaseRun: { status: 'completed' } },
    { releaseRun: { path: staticBuildWorkflowPath } },
    { releaseFile: { sha: '0'.repeat(40) } },
    { buildFile: { sha: '0'.repeat(40) } },
    {
      jobs: {
        total_count: 1,
        jobs: [
          {
            name: registration.buildJobName,
            run_id: runId,
            head_sha: sourceSha,
            status: 'completed',
            conclusion: 'success',
            steps: [{ name: 'Build', status: 'completed', conclusion: 'success' }],
          },
        ],
      },
    },
    { buildRun: { status: 'in_progress' } },
    { buildRun: { path: staticReleaseWorkflowPath } },
  ]) {
    const f = fixture(undefined, overrides);
    await assert.rejects(prepare(await signed(), f.request, f.context));
  }
});

test('artifact identity, exact digest, run provenance and archive digest mandatory', async () => {
  for (const overrides of [
    { meta: { name: 'pgs-synthetic-static-release' } },
    { meta: { id: 999 } },
    { meta: { digest: `sha256:${'0'.repeat(64)}` } },
    { meta: { workflow_run: { id: 999 } } },
    { archiveBody: Buffer.from('mismatch') },
  ]) {
    const f = fixture(undefined, overrides);
    await assert.rejects(prepare(await signed(), f.request, f.context), /artifact rejected/);
  }
});

test('reject all Worker modules rather than filtering and reject unknown paths/media, duplicate and orphan entries', async () => {
  for (const entries of [
    files({ 'modules/worker.js': 'export default {};' }),
    files({ 'modules/worker.wasm': Uint8Array.from([0, 97, 115, 109]) }),
    files({ 'worker.js': 'not an asset' }),
    files({ 'assets/api/index.html': 'bad' }),
    files({ 'assets/_pgs/a.js': 'bad' }),
    files({ 'assets/a.constructor': 'bad' }),
    files({ 'assets/../x.js': 'bad' }),
    files({ 'assets/a.mp3': Uint8Array.from([1, 2, 3]) }),
    [...files(), ['assets/app.js', 'duplicate']],
  ]) {
    const f = fixture(zip(entries));
    await assert.rejects(
      prepare(await signed(), f.request, f.context),
      /static-only artifact archive/,
    );
  }
  const f = fixture(zip(files(), { orphan: true }));
  await assert.rejects(
    prepare(await signed(), f.request, f.context),
    /static-only artifact archive/,
  );
});

test('proof covers exact inventory and bytes, current full marker, static profile and generation index', async () => {
  for (const entries of [
    files({}, { source_sha: releaseSha }),
    files({}, { revision_base: '/' }),
    files({}, { profile: 'pgs-worker-v1' }),
    files({}, { sha256: {} }),
    files({ [markerPath]: sourceSha.slice(0, 7) }),
    files({ [indexPath]: '<script src="/app.js"></script>' }),
    files().map(([path, val]) => [path, path === 'assets/app.js' ? 'changed after proof' : val]),
    files().filter(([path]) => path !== proofPath),
    files().filter(([path]) => path !== indexPath),
  ]) {
    const f = fixture(zip(entries));
    await assert.rejects(prepare(await signed(), f.request, f.context));
  }
});

test('reject invalid previous pointer identity and rollback source before artifact access', async () => {
  const previous = {
    etag: 'previous',
    sha256: '1'.repeat(64),
    pointer: {
      schema: 1,
      hostingMode: 'static-r2',
      gameId: registration.gameId,
      ownerId: registration.ownerId,
      repoId: registration.repoId,
      active: { sha: releaseSha, manifestSha256: '2'.repeat(64) },
      retained: [],
    },
  };
  for (const prior of [
    { ...previous, pointer: { ...previous.pointer, ownerId: 'other' } },
    { ...previous, pointer: { ...previous.pointer, repoId: 999 } },
    {
      ...previous,
      pointer: { ...previous.pointer, active: { sha: sourceSha, manifestSha256: '2'.repeat(64) } },
    },
  ]) {
    const f = fixture(undefined, { previous: prior });
    await assert.rejects(prepare(await signed(), f.request, f.context), /prior identity/);
    assert.equal(f.calls.length, 0);
  }
});

test('reject over-limit archive, file, expansion, proof and inconsistent local/central descriptors', async () => {
  const largeFile = zip(files({ 'assets/large.png': new Uint8Array(5 * 1024 * 1024 + 1) }), {
    deflate: true,
  });
  const tooExpanded = zip(
    files({
      'assets/a.png': new Uint8Array(4 * 1024 * 1024),
      'assets/b.png': new Uint8Array(4 * 1024 * 1024),
      'assets/c.png': new Uint8Array(4 * 1024 * 1024),
    }),
    { deflate: true },
  );
  const tooLargeProof = zip(
    files().map(([p, v]) => [p, p === proofPath ? ' '.repeat(256 * 1024 + 1) : v]),
    { deflate: true },
  );
  const archiveTooLarge = zip(files({ 'assets/big.png': new Uint8Array(4 * 1024 * 1024) }));
  const localMismatch = zip(files());
  localMismatch.writeUInt32LE(1, 22);
  const descriptorMismatch = zip(files(), { deflate: true, descriptor: true });
  const firstDescriptor = descriptorMismatch.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]));
  assert.ok(firstDescriptor > 0);
  descriptorMismatch.writeUInt32LE(1, firstDescriptor + 12);
  for (const archive of [
    largeFile,
    tooExpanded,
    tooLargeProof,
    archiveTooLarge,
    localMismatch,
    descriptorMismatch,
  ]) {
    const f = fixture(archive);
    await assert.rejects(prepare(await signed(), f.request, f.context));
  }
});

test('isolated packaging job must independently succeed; single combined build job is not admitted', async () => {
  for (const jobs of [
    {
      total_count: 1,
      jobs: [
        {
          name: registration.buildJobName,
          run_id: runId,
          head_sha: sourceSha,
          status: 'completed',
          conclusion: 'success',
          steps: [...staticBuildSteps, ...staticPackageSteps].map((name) => ({
            name,
            status: 'completed',
            conclusion: 'success',
          })),
        },
      ],
    },
    {
      total_count: 2,
      jobs: [
        {
          name: registration.buildJobName,
          run_id: runId,
          head_sha: sourceSha,
          status: 'completed',
          conclusion: 'success',
          steps: staticBuildSteps.map((name) => ({
            name,
            status: 'completed',
            conclusion: 'success',
          })),
        },
        {
          name: staticPackageJobName,
          run_id: runId,
          head_sha: sourceSha,
          status: 'completed',
          conclusion: 'success',
          steps: staticPackageSteps.map((name) => ({
            name,
            status: 'completed',
            conclusion: name === 'Package static assets' ? 'failure' : 'success',
          })),
        },
      ],
    },
  ]) {
    const f = fixture(undefined, { jobs });
    await assert.rejects(prepare(await signed(), f.request, f.context), /isolated packaging steps/);
  }
});

test('raw predecessor id/digest/run and exact raw-to-final inventory/bytes independently verified', async () => {
  for (const overrides of [
    { rawMeta: { id: 999 } },
    { rawMeta: { workflow_run: { id: 999 } } },
    { rawBody: Buffer.from('tampered') },
  ]) {
    const f = fixture(undefined, overrides);
    await assert.rejects(prepare(await signed(), f.request, f.context), /raw artifact rejected/);
  }
  const raw = files()
    .filter(([p]) => p !== markerPath && p !== proofPath)
    .map(([p, v]) => [p.slice(7), v]);
  for (const entries of [
    raw.map(([p, v]) => [p, p === 'app.js' ? 'altered between jobs' : v]),
    [...raw, ['extra.txt', 'extra']],
    [...raw, ['modules/worker.js', 'export default {}']],
  ]) {
    const rawArchive = zip(entries);
    const final = zip(files({}, { raw_artifact_digest: sha256(rawArchive) }));
    const f = fixture(final, { rawArchive });
    await assert.rejects(
      prepare(await signed(), f.request, f.context),
      /raw\/final|static-only artifact archive/,
    );
  }
  const collision = fixture(zip(files({}, { raw_artifact_id: artifactId })));
  await assert.rejects(
    prepare(await signed(), collision.request, collision.context),
    /identity collision/,
  );
});
