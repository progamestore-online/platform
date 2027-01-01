import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.')&&s.endsWith('.js')&&c.parentURL?.includes('/src/')?n(s.slice(0,-3)+'.ts',c):n(s,c)}`)}`,
);
const { StaticRegistryLedger } = await import('../src/static-registry-ledger.ts');
const { dispatchStaticRelease } = await import('../src/static-release-dispatch.ts');
const { createStaticFenceAdapter } = await import('../src/static-registry-fence.ts');
const { stageAndActivateStaticPublication: activate } = await import(
  '../src/static-publication.ts'
);
const { staticHostFetch } = await import('../src/static-host.ts');
const { staticPointerKey, staticRevisionBase } = await import('../src/static-host-contract.ts');
const {
  staticBuildSteps,
  staticPackageSteps,
  staticPackageJobName,
  staticBuildWorkflowPath,
  staticReleaseWorkflowPath,
  staticReleaseAudience,
} = await import('../src/static-artifact-admission.ts');
const hash = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const gameId = 'synthetic-static',
  ownerId = 'synthetic-owner',
  repoId = 123,
  repository = `progamestore-online/${gameId}`;
const sourceSha = 'a'.repeat(40),
  releasingSha = 'b'.repeat(40),
  artifactDigest = `sha256:${'f'.repeat(64)}`;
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
const key = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...(await exportJWK(key.publicKey)), kid: 'static-dispatch-test', alg: 'RS256' };
const issuer = 'https://token.actions.githubusercontent.com';
globalThis.fetch = async (url) => {
  assert.equal(String(url), `${issuer}/.well-known/jwks`);
  return Response.json({ keys: [jwk] });
};
async function signed(overrides = {}) {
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
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
    .sign(key.privateKey);
}
function fixture(enabled = true) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE games(id TEXT PRIMARY KEY,owner_id TEXT,repo TEXT,state TEXT);
    CREATE TABLE creations(creation_id TEXT PRIMARY KEY,game_id TEXT UNIQUE,template TEXT,owner_id TEXT,state TEXT,reserve_step TEXT,repo_step TEXT,scaffold_step TEXT,owner_step TEXT,repo_id INTEGER);
    CREATE TABLE trusted_releases(game_id TEXT PRIMARY KEY);
    CREATE TABLE legacy_game_adoptions(game_id TEXT PRIMARY KEY);
  `);
  db.prepare("INSERT INTO games VALUES(?,?,?,'ready')").run(gameId, ownerId, repository);
  db.prepare(
    "INSERT INTO creations VALUES('creation',?,'template-static',?,'complete','done','done','done','done',?)",
  ).run(gameId, ownerId, repoId);
  const state = { enabled, reg: structuredClone(registration), stateful: false, breakCAS: false };
  const store = {
    sql: {
      exec(query, ...args) {
        if (state.breakCAS && query.includes("SET revision=revision+1,phase='DEPLOYED'"))
          return { toArray: () => [] };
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
  const ledger = new StaticRegistryLedger(store, {
    enabled: () => state.enabled,
    registration: () => state.reg,
    statefulConflict: () => state.stateful,
  });
  return { db, state, ledger, close: () => db.close() };
}
function identity(sha = sourceSha, previous = null, index = 0) {
  return {
    registration: structuredClone(registration),
    request: {
      gameId,
      sourceSha: sha,
      buildRunId: 7 + index * 10,
      artifactId: 42 + index,
      artifactDigest,
    },
    releasingRunId: 8 + index * 10,
    releasingSha,
    previous,
  };
}
function memoryBucket() {
  const objects = new Map();
  let count = 0;
  const service = {
    async put(key, input, opts) {
      assert.equal(hash(input), opts.sha256);
      const existing = objects.get(key);
      if (opts.onlyIf.etagDoesNotMatch === '*' && existing) return null;
      if (opts.onlyIf.etagMatches && existing?.etag !== opts.onlyIf.etagMatches) return null;
      const raw = Uint8Array.from(new Uint8Array(input));
      const r = {
        key,
        size: raw.byteLength,
        etag: `synthetic-${++count}`,
        raw,
        checksums: { sha256: Uint8Array.from(Buffer.from(hash(raw), 'hex')).buffer },
      };
      objects.set(key, r);
      return r;
    },
    async get(key) {
      const r = objects.get(key);
      return r
        ? {
            ...r,
            body: new Response(r.raw).body,
            arrayBuffer: async () => Uint8Array.from(r.raw).buffer,
          }
        : null;
    },
  };
  return { objects, service };
}
function previous(bucket) {
  const object = bucket.objects.get(staticPointerKey(gameId));
  return object
    ? { etag: object.etag, sha256: hash(object.raw), pointer: JSON.parse(Buffer.from(object.raw)) }
    : null;
}
async function observe(bucket) {
  const p = previous(bucket);
  assert.ok(p);
  const get = async (path) => {
    const r = await staticHostFetch(new Request(`https://${gameId}.progamestore.online${path}`), {
      STATIC_HOST_ENABLED: 'true',
      STATIC_GAMES: bucket.service,
    });
    assert.equal(r.status, 200);
    return new Uint8Array(await r.arrayBuffer());
  };
  const source = Buffer.from(await get('/pgs-build-id.txt'))
    .toString()
    .trim();
  assert.match(source, /^[a-f0-9]{40}$/, JSON.stringify(source));
  return {
    gameId,
    ownerId,
    repoId,
    repository,
    sourceSha: source,
    manifestSha256: p.pointer.active.manifestSha256,
    proofSha256: hash(await get('/pgs-release-proof.json')),
    pointerSha256: p.sha256,
    pointerEtag: p.etag,
    indexSha256: hash(await get('/')),
    generationIndexSha256: hash(await get(`${staticRevisionBase(source)}index.html`)),
  };
}
function prepared(i) {
  const sha = i.request.sourceSha;
  const files = new Map(
    Object.entries({
      'index.html': `<!doctype html><script src="${staticRevisionBase(sha)}app.js"></script>`,
      'app.js': 'console.log("synthetic")',
      'pgs-build-id.txt': `${sha}\n`,
      'pgs-release-proof.json': '{}',
    }).map(([p, v]) => [p, Uint8Array.from(Buffer.from(v))]),
  );
  return {
    identity: i,
    admission: {
      manifest: {
        schema: 1,
        hostingMode: 'static-r2',
        gameId,
        ownerId,
        repoId,
        sourceSha: sha,
        artifactDigest: i.request.artifactDigest,
        navigation: 'spa',
        assets: [...files].map(([path, v]) => ({ path, size: v.byteLength, sha256: hash(v) })),
      },
      repository,
      runId: i.request.buildRunId,
      artifactId: i.request.artifactId,
      proofSha256: hash(files.get('pgs-release-proof.json')),
      previous: i.previous,
    },
    assets: {
      async readVerifiedAsset(e) {
        return Uint8Array.from(files.get(e.path));
      },
    },
  };
}
async function release(f, b, i, already) {
  const claim = already ?? (await f.ledger.claimVerified(i));
  assert.equal(claim.status, 'ACQUIRED');
  const p = prepared(i);
  const adapter = createStaticFenceAdapter(gameId, claim.record.attemptId, {
    registry: f.ledger,
    assertCurrentSource: async () => {},
    observeLive: () => observe(b),
  });
  await adapter.assertReleaseFence(i);
  const result = await activate(p.admission, {
    bucket: b.service,
    assets: p.assets,
    assertCurrentAdmission: adapter.bindPublication(p),
  });
  assert.equal(result.status, 'verified');
  const receipt = await adapter.commitVerifiedReceipt(p, result);
  return { receipt, record: claim.record };
}

test('disabled no schema/access; only reviewed newly static owned complete game registers, no existing stateful/legacy/public owner adopted', async () => {
  const disabled = fixture(false);
  try {
    assert.equal(disabled.ledger.readRegistration(gameId), null);
    assert.equal(await disabled.ledger.registerReviewedGame(registration), false);
    assert.equal(
      disabled.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'static_publish_%'").all()
        .length,
      0,
    );
  } finally {
    disabled.close();
  }
  for (const mutate of [
    (f) => f.db.exec("UPDATE creations SET template='template-realtime'"),
    (f) => f.db.exec("UPDATE creations SET scaffold_step='pending'"),
    (f) => f.db.exec('UPDATE creations SET repo_id=999'),
    (f) => f.db.exec("UPDATE games SET owner_id='other'"),
    (f) => f.db.exec("UPDATE games SET state='published'"),
    (f) => f.db.prepare('INSERT INTO trusted_releases VALUES(?)').run(gameId),
    (f) => f.db.prepare('INSERT INTO legacy_game_adoptions VALUES(?)').run(gameId),
    (f) => {
      f.state.stateful = true;
    },
    (f) => {
      f.state.reg = { ...registration, jobWorkflowSha: '0'.repeat(40) };
    },
  ]) {
    const f = fixture();
    try {
      mutate(f);
      assert.equal(await f.ledger.registerReviewedGame(registration), false);
      assert.equal(f.ledger.readRegistration(gameId), null);
    } finally {
      f.close();
    }
  }
  const f = fixture();
  try {
    assert.equal(await f.ledger.registerReviewedGame(registration), true);
    assert.equal(await f.ledger.registerReviewedGame(registration), true);
    assert.deepEqual(f.ledger.status(gameId), { status: 'CREATED' });
    assert.deepEqual(f.ledger.readRegistration(gameId), registration);
    assert.equal(f.db.prepare('SELECT state FROM games').get().state, 'ready');
  } finally {
    f.close();
  }
});

test('actual SQLite lease CAS, immutable receipt and full pruned history, no catalogue/stateful writes', async () => {
  const f = fixture(),
    b = memoryBucket();
  try {
    await f.ledger.registerReviewedGame(registration);
    const first = identity(),
      claim = await f.ledger.claimVerified(first);
    assert.equal(claim.status, 'ACQUIRED');
    assert.equal((await f.ledger.claimVerified(first)).status, 'IN_FLIGHT');
    assert.equal((await f.ledger.claimVerified(identity('1'.repeat(40)))).status, 'CONFLICT');
    const { receipt } = await release(f, b, first, claim);
    assert.equal(f.ledger.status(gameId).status, 'DEPLOYED_CANDIDATE');
    assert.equal(await f.ledger.hasActivated(gameId, sourceSha), true);
    assert.equal((await f.ledger.claimVerified(first)).status, 'COMPLETED_CANDIDATE');
    assert.equal(
      (await f.ledger.claimVerified({ ...first, request: { ...first.request, artifactId: 999 } }))
        .status,
      'CONFLICT',
    );
    for (let n = 1; n <= 5; n++)
      await release(f, b, identity(String(n).repeat(40), previous(b), n));
    assert.equal(previous(b).pointer.retained.length, 4);
    assert.ok(!previous(b).pointer.retained.some((v) => v.sha === sourceSha));
    assert.equal(
      (await f.ledger.claimVerified(identity(sourceSha, previous(b), 6))).status,
      'CONFLICT',
    );
    const rows = f.db.prepare('SELECT source_sha,receipt_json FROM static_publish_history').all();
    assert.equal(rows.length, 6);
    assert.equal(
      rows.find((r) => r.source_sha === sourceSha).receipt_json,
      JSON.stringify(receipt),
    );
    assert.equal(f.db.prepare('SELECT state FROM games').get().state, 'ready');
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM trusted_releases').get().n, 0);
  } finally {
    f.close();
  }
});

test('owner/policy drift, expired/uncertain attempt and SQLite receipt CAS failure preserve fence and rollback history', async () => {
  for (const mode of ['owner', 'policy', 'expired', 'recovery', 'cas']) {
    const f = fixture(),
      b = memoryBucket();
    try {
      await f.ledger.registerReviewedGame(registration);
      const i = identity(),
        claim = await f.ledger.claimVerified(i);
      assert.equal(claim.status, 'ACQUIRED');
      if (mode === 'owner') {
        f.db.exec("UPDATE games SET owner_id='other'");
        assert.equal(await f.ledger.read(gameId), null);
      }
      if (mode === 'policy') {
        f.state.reg = { ...registration, jobWorkflowSha: '0'.repeat(40) };
        assert.equal(await f.ledger.read(gameId), null);
      }
      if (mode === 'expired') {
        const record = { ...claim.record, leaseExpiresAt: Date.now() - 1 };
        f.db
          .prepare('UPDATE static_publish_attempts SET record_json=?')
          .run(JSON.stringify(record));
        assert.equal(f.ledger.status(gameId).status, 'RECOVERY_REQUIRED');
        assert.equal((await f.ledger.claimVerified(i)).status, 'RECOVERY_REQUIRED');
      }
      if (mode === 'recovery') {
        assert.equal(f.ledger.markRecoveryRequired(claim.record), true);
        assert.equal(f.ledger.markRecoveryRequired(claim.record), false);
        assert.equal((await f.ledger.claimVerified(i)).status, 'RECOVERY_REQUIRED');
      }
      if (mode === 'cas') {
        f.state.breakCAS = true;
        await assert.rejects(release(f, b, i, claim), /transaction rolled back/);
        assert.equal(f.ledger.status(gameId).status, 'IN_FLIGHT');
      }
      assert.equal(f.db.prepare('SELECT COUNT(*) n FROM static_publish_history').get().n, 0);
    } finally {
      f.close();
    }
  }
});

function dispatchFixture(f, b, i = identity()) {
  const calls = [];
  const state = {
    origin: true,
    run: true,
    wrongMain: false,
    wrongBuild: false,
    wrongRelease: false,
    wrongArtifact: false,
    wrongPrior: false,
    runs: 0,
  };
  const route = `https://api.github.com/repos/${repository}`,
    r = i.request;
  const githubFetch = async (url, opts) => {
    const u = String(url);
    calls.push(u);
    assert.equal(opts.headers.Authorization, 'Bearer synthetic-read-token');
    assert.ok(u.startsWith(route));
    const path = u.slice(route.length);
    if (path === '')
      return Response.json({
        id: repoId,
        full_name: repository,
        default_branch: 'main',
        owner: { id: 456, login: 'progamestore-online' },
      });
    if (path === '/commits/main')
      return Response.json({ sha: state.wrongMain ? releasingSha : r.sourceSha });
    if (path === `/actions/runs/${i.releasingRunId}`)
      return Response.json({
        id: i.releasingRunId,
        path: staticReleaseWorkflowPath,
        event: 'workflow_run',
        status: state.wrongRelease ? 'completed' : 'in_progress',
        head_sha: releasingSha,
        head_branch: 'main',
        repository: { id: repoId },
        head_repository: { id: repoId },
      });
    if (path === `/actions/runs/${r.buildRunId}`)
      return Response.json({
        id: r.buildRunId,
        path: staticBuildWorkflowPath,
        event: 'push',
        status: 'completed',
        conclusion: state.wrongBuild ? 'failure' : 'success',
        head_sha: r.sourceSha,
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
    if (path === `/contents/${staticBuildWorkflowPath}?ref=${r.sourceSha}`)
      return Response.json({
        type: 'file',
        path: staticBuildWorkflowPath,
        sha: registration.buildWorkflowBlobSha,
      });
    if (path === `/actions/runs/${r.buildRunId}/jobs?per_page=100`)
      return Response.json({
        total_count: 2,
        jobs: [
          [registration.buildJobName, staticBuildSteps],
          [staticPackageJobName, staticPackageSteps],
        ].map(([name, steps]) => ({
          name,
          run_id: r.buildRunId,
          head_sha: r.sourceSha,
          status: 'completed',
          conclusion: 'success',
          steps: steps.map((name) => ({ name, status: 'completed', conclusion: 'success' })),
        })),
      });
    if (path === `/actions/runs/${r.buildRunId}/artifacts?per_page=100`)
      return Response.json({
        total_count: 1,
        artifacts: [
          {
            id: state.wrongArtifact ? 999 : r.artifactId,
            name: `pgs-${gameId}-static`,
            expired: false,
            size_in_bytes: 100,
            digest: r.artifactDigest,
            workflow_run: {
              id: r.buildRunId,
              repository_id: repoId,
              head_repository_id: repoId,
              head_branch: 'main',
              head_sha: r.sourceSha,
            },
          },
        ],
      });
    if (path.startsWith('/compare/')) {
      const old = path.slice(9).split('...')[0];
      return Response.json({
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        base_commit: { sha: old },
        merge_base_commit: { sha: old },
      });
    }
    throw Error('Unexpected authenticated read');
  };
  const ctx = {
    registry: f.ledger,
    githubReadToken: async () => 'synthetic-read-token',
    githubFetch,
    assertEligibleOrigin: async () => {
      if (!state.origin) throw Error('origin collision');
    },
    observePrior: async (_reg, receipt) =>
      receipt
        ? {
            previous: previous(b),
            live: state.wrongPrior ? { sourceSha: 'bad' } : await observe(b),
          }
        : { previous: previous(b), live: null },
    runAcquired: async (request) => {
      state.runs++;
      assert.ok(Object.isFrozen(request.identity));
      if (state.run)
        await release(f, b, request.identity, { status: 'ACQUIRED', record: request.record });
    },
  };
  return { ctx, state, calls, i };
}
function req(path, token, body = identity().request, opts = {}) {
  return new Request(`https://mcp.progamestore.online${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    ...opts,
  });
}
const enabledEnv = { STATIC_PUBLISHER_ENABLED: 'true' };
const noFallback = () => {
  throw Error('unexpected fallback');
};

test('disabled exact static and all non-static routes delegate original request unchanged without touching services', async () => {
  const f = fixture(),
    b = memoryBucket();
  try {
    const d = dispatchFixture(f, b);
    let seen = 0;
    for (const [path, env] of [
      ['/static-release', {}],
      ['/static-release/status', {}],
      ['/release', enabledEnv],
      ['/release/status', enabledEnv],
      ['/mcp', enabledEnv],
      ['/v1/published-games', enabledEnv],
      ['/oauth/authorize', enabledEnv],
      ['/static-release/other', enabledEnv],
    ]) {
      const request = req(path, 'invalid');
      const result = await dispatchStaticRelease(request, env, d.ctx, (r) => {
        assert.equal(r, request);
        seen++;
        return new Response('legacy', { status: 418 });
      });
      assert.equal(result.status, 418);
    }
    assert.equal(seen, 8);
    assert.deepEqual(d.calls, []);
    assert.equal(
      (
        await dispatchStaticRelease(
          req('/static-release', 'invalid'),
          { ...enabledEnv, MCP_READ_ONLY: '1' },
          d.ctx,
          noFallback,
        )
      ).status,
      503,
    );
    assert.equal(
      (
        await dispatchStaticRelease(
          req('/static-release', 'invalid'),
          enabledEnv,
          undefined,
          noFallback,
        )
      ).status,
      503,
    );
  } finally {
    f.close();
  }
});

test('actual signed dispatch status is read only; exact static release flows through SQLite fence, private synthetic R2 and live receipt', async () => {
  const f = fixture(),
    b = memoryBucket();
  try {
    await f.ledger.registerReviewedGame(registration);
    const d = dispatchFixture(f, b),
      token = await signed();
    let result = await dispatchStaticRelease(
      req('/static-release/status', token),
      enabledEnv,
      d.ctx,
      noFallback,
    );
    assert.equal(result.status, 200);
    assert.equal((await result.json()).status, 'CREATED');
    assert.equal(f.ledger.status(gameId).status, 'CREATED');
    assert.equal(d.state.runs, 0);
    result = await dispatchStaticRelease(
      req('/static-release', token),
      enabledEnv,
      d.ctx,
      noFallback,
    );
    assert.equal(result.status, 200);
    const receipt = (await result.json()).receipt;
    assert.equal(receipt.sourceSha, sourceSha);
    assert.equal(receipt.hostingMode, 'static-r2');
    assert.equal(f.ledger.status(gameId).status, 'DEPLOYED_CANDIDATE');
    assert.equal(d.state.runs, 1);
    result = await dispatchStaticRelease(
      req('/static-release/status', token),
      enabledEnv,
      d.ctx,
      noFallback,
    );
    assert.equal((await result.json()).status, 'COMPLETED');
    assert.equal(d.state.runs, 1);
    d.state.wrongPrior = true;
    result = await dispatchStaticRelease(
      req('/static-release/status', token),
      enabledEnv,
      d.ctx,
      noFallback,
    );
    assert.notEqual(result.status, 200);
  } finally {
    f.close();
  }
});

test('wrong bearer, media/body, signed identity, current main, release/build/artifact metadata or origin all fail before claim', async () => {
  const f = fixture(),
    b = memoryBucket();
  try {
    await f.ledger.registerReviewedGame(registration);
    const d = dispatchFixture(f, b),
      token = await signed();
    for (const request of [
      req('/static-release', 'garbage'),
      req('/static-release', await signed({ aud: 'https://mcp.progamestore.online/release' })),
      req('/static-release', token, identity().request, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'xapplication/json' },
      }),
      req('/static-release', token, identity().request, { body: 'x'.repeat(9000) }),
      req('/static-release?other=x', token),
      new Request('https://other.invalid/static-release', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(identity().request),
      }),
    ]) {
      assert.notEqual(
        (await dispatchStaticRelease(request, enabledEnv, d.ctx, noFallback)).status,
        200,
      );
    }
    for (const flag of ['wrongMain', 'wrongBuild', 'wrongRelease', 'wrongArtifact', 'origin']) {
      d.state[flag] = flag !== 'origin';
      assert.notEqual(
        (await dispatchStaticRelease(req('/static-release', token), enabledEnv, d.ctx, noFallback))
          .status,
        200,
      );
      d.state[flag] = flag === 'origin';
    }
    assert.equal(f.ledger.status(gameId).status, 'CREATED');
    assert.equal(d.state.runs, 0);
    assert.equal(b.objects.size, 0);
  } finally {
    f.close();
  }
});

test('runner return without durable/live exact receipt is recovery required and no blind retry', async () => {
  const f = fixture(),
    b = memoryBucket();
  try {
    await f.ledger.registerReviewedGame(registration);
    const d = dispatchFixture(f, b),
      token = await signed();
    d.state.run = false;
    let result = await dispatchStaticRelease(
      req('/static-release', token),
      enabledEnv,
      d.ctx,
      noFallback,
    );
    assert.equal(result.status, 409);
    assert.equal((await result.json()).status, 'RECOVERY_REQUIRED');
    assert.equal(f.ledger.status(gameId).status, 'RECOVERY_REQUIRED');
    assert.equal(d.state.runs, 1);
    result = await dispatchStaticRelease(
      req('/static-release', token),
      enabledEnv,
      d.ctx,
      noFallback,
    );
    assert.equal(result.status, 409);
    assert.equal(d.state.runs, 1);
    assert.equal(await f.ledger.hasAnyActivation(gameId), false);
  } finally {
    f.close();
  }
});

test('signed static update requires independently verified predecessor and current descendant; status never acquires', async () => {
  const f = fixture(),
    b = memoryBucket();
  try {
    await f.ledger.registerReviewedGame(registration);
    const first = identity(),
      d = dispatchFixture(f, b, first),
      token = await signed();
    assert.equal(
      (
        await dispatchStaticRelease(
          req('/static-release', token, first.request),
          enabledEnv,
          d.ctx,
          noFallback,
        )
      ).status,
      200,
    );
    const next = identity('9'.repeat(40), previous(b), 1),
      updated = dispatchFixture(f, b, next);
    const nextToken = await signed({ run_id: String(next.releasingRunId) });
    const status = await dispatchStaticRelease(
      req('/static-release/status', nextToken, next.request),
      enabledEnv,
      updated.ctx,
      noFallback,
    );
    assert.equal(status.status, 200);
    assert.equal((await status.json()).status, 'READY_FOR_UPDATE');
    assert.equal(f.ledger.status(gameId).receipt.sourceSha, sourceSha);
    assert.equal(updated.state.runs, 0);
    const result = await dispatchStaticRelease(
      req('/static-release', nextToken, next.request),
      enabledEnv,
      updated.ctx,
      noFallback,
    );
    assert.equal(result.status, 200);
    assert.equal((await result.json()).receipt.sourceSha, next.request.sourceSha);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM static_publish_history').get().n, 2);
  } finally {
    f.close();
  }
});

test('externally published owner row before first static receipt is not eligible and disabled policy invalidates an active fence', async () => {
  const f = fixture();
  try {
    await f.ledger.registerReviewedGame(registration);
    f.db.exec("UPDATE games SET state='published'");
    assert.equal(f.ledger.readRegistration(gameId), null);
    assert.equal((await f.ledger.claimVerified(identity())).status, 'CONFLICT');
    f.db.exec("UPDATE games SET state='ready'");
    const claim = await f.ledger.claimVerified(identity());
    assert.equal(claim.status, 'ACQUIRED');
    f.state.enabled = false;
    assert.equal(await f.ledger.read(gameId), null);
    assert.equal(f.ledger.status(gameId).status, 'NOT_REGISTERED');
    assert.equal(f.ledger.markRecoveryRequired(claim.record), false);
  } finally {
    f.close();
  }
});
