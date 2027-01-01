import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.')&&s.endsWith('.js')&&c.parentURL?.includes('/src/')?n(s.slice(0,-3)+'.ts',c):n(s,c)}`)}`,
);
const { createStaticFenceAdapter } = await import('../src/static-registry-fence.ts');
const { stageAndActivateStaticPublication: activate } = await import(
  '../src/static-publication.ts'
);
const { staticPointerKey, staticRevisionBase } = await import('../src/static-host-contract.ts');
const gameId = 'synthetic-static',
  ownerId = 'owner',
  repoId = 123,
  repository = `progamestore-online/${gameId}`;
const attemptId = '11111111-1111-4111-8111-111111111111',
  sourceSha = 'a'.repeat(40),
  releasingSha = 'b'.repeat(40);
const hash = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const digest = (o) => hash(JSON.stringify(o));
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
function fixture(sha = sourceSha, previous = null, prevReceipt = null, history = []) {
  const files = new Map(
    Object.entries({
      'index.html': `<html><script src="${staticRevisionBase(sha)}app.js"></script></html>`,
      'app.js': 'console.log("synthetic");',
      'pgs-build-id.txt': `${sha}\n`,
      'pgs-release-proof.json': '{}',
    }).map(([p, v]) => [p, Uint8Array.from(Buffer.from(v))]),
  );
  const assets = [...files].map(([path, v]) => ({ path, size: v.byteLength, sha256: hash(v) }));
  const request = {
    gameId,
    sourceSha: sha,
    buildRunId: 7,
    artifactId: 42,
    artifactDigest: `sha256:${'f'.repeat(64)}`,
  };
  const identity = {
    registration: structuredClone(registration),
    request,
    releasingRunId: 8,
    releasingSha,
    previous,
  };
  const admission = {
    manifest: {
      schema: 1,
      hostingMode: 'static-r2',
      gameId,
      ownerId,
      repoId,
      sourceSha: sha,
      artifactDigest: request.artifactDigest,
      navigation: 'spa',
      assets,
    },
    repository,
    runId: 7,
    artifactId: 42,
    proofSha256: hash(files.get('pgs-release-proof.json')),
    previous,
  };
  const prepared = {
    admission,
    identity,
    assets: {
      async readVerifiedAsset(e) {
        return Uint8Array.from(files.get(e.path));
      },
    },
  };
  const record = {
    revision: 1,
    profile: 'pgs-static-v1',
    gameId,
    ownerId,
    repoId,
    repository,
    registrationSha256: digest(registration),
    attemptId,
    phase: 'DEPLOYING',
    leaseExpiresAt: Date.now() + 60_000,
    sourceSha: sha,
    runId: 7,
    artifactId: 42,
    artifactDigest: request.artifactDigest,
    releasingRunId: 8,
    releasingSha,
    previous,
    priorReceipt: prevReceipt,
  };
  const current = {
    record,
    history: new Set(history),
    receipt: null,
    commits: 0,
    sourceChecks: 0,
    liveReads: 0,
  };
  const reg = {
    async read() {
      return structuredClone(current.record);
    },
    async hasActivated(_id, sha) {
      return current.history.has(sha);
    },
    async hasAnyActivation() {
      return current.history.size > 0;
    },
    async commitReceipt(expected, receipt) {
      current.commits++;
      if (
        JSON.stringify(expected) !== JSON.stringify(current.record) ||
        current.history.has(receipt.sourceSha) ||
        current.record.leaseExpiresAt <= Date.now()
      )
        return false;
      current.history.add(receipt.sourceSha);
      current.receipt = structuredClone(receipt);
      current.record = {
        ...current.record,
        revision: current.record.revision + 1,
        phase: 'DEPLOYED',
      };
      return true;
    },
  };
  const context = {
    registry: reg,
    assertCurrentSource: async () => {
      current.sourceChecks++;
    },
    observeLive: async () => {
      current.liveReads++;
      return current.live;
    },
  };
  const adapter = createStaticFenceAdapter(gameId, attemptId, context);
  return { prepared, current, context, adapter, reg, files };
}
function bucket() {
  const objects = new Map();
  let etag = 0;
  return {
    objects,
    service: {
      async put(key, input, opts) {
        assert.equal(hash(input), opts.sha256);
        const current = objects.get(key);
        if (opts.onlyIf.etagDoesNotMatch === '*' && current) return null;
        if (opts.onlyIf.etagMatches && current?.etag !== opts.onlyIf.etagMatches) return null;
        const raw = Uint8Array.from(new Uint8Array(input));
        const item = {
          key,
          size: raw.byteLength,
          etag: `test-${++etag}`,
          raw,
          checksums: { sha256: Uint8Array.from(Buffer.from(hash(raw), 'hex')).buffer },
        };
        objects.set(key, item);
        return item;
      },
      async get(key) {
        const item = objects.get(key);
        return item ? { ...item, arrayBuffer: async () => Uint8Array.from(item.raw).buffer } : null;
      },
    },
  };
}
async function publication(f, b = bucket()) {
  await f.adapter.assertReleaseFence(f.prepared.identity);
  const result = await activate(f.prepared.admission, {
    bucket: b.service,
    assets: f.prepared.assets,
    assertCurrentAdmission: f.adapter.bindPublication(f.prepared),
  });
  assert.equal(result.status, 'verified');
  const e = result.evidence;
  f.current.live = {
    gameId: e.gameId,
    ownerId: e.ownerId,
    repoId: e.repoId,
    repository: e.repository,
    sourceSha: e.sourceSha,
    proofSha256: e.proofSha256,
    indexSha256: hash(f.files.get('index.html')),
    generationIndexSha256: hash(f.files.get('index.html')),
    manifestSha256: e.manifestSha256,
    pointerSha256: e.pointerSha256,
    pointerEtag: e.pointerEtag,
  };
  return { result, b };
}
test('same independently registered identity/fence binds phase3 and phase2, commits exact receipt only after live and CAS', async () => {
  const f = fixture();
  assert.deepEqual(await f.adapter.readCurrentGame(), {
    profile: 'pgs-static-v1',
    gameId,
    ownerId,
    repoId,
    repository,
  });
  const { result, b } = await publication(f);
  assert.equal(f.current.receipt, null);
  const receipt = await f.adapter.commitVerifiedReceipt(f.prepared, result);
  assert.equal(receipt.schema, 1);
  assert.equal(receipt.hostingMode, 'static-r2');
  assert.equal(receipt.source, 'automatic');
  assert.equal(receipt.pointerEtag, result.evidence.pointerEtag);
  assert.equal(receipt.sourceSha, sourceSha);
  assert.equal(f.current.liveReads, 1);
  assert.equal(f.current.commits, 1);
  assert.ok(f.current.history.has(sourceSha));
  assert.deepEqual(f.current.receipt, receipt);
  await assert.rejects(f.adapter.commitVerifiedReceipt(f.prepared, result));
  // Next revision derives exact previous receipt/pointer; no stateful receipt.
  const obj = b.objects.get(staticPointerKey(gameId));
  const prev = { etag: obj.etag, sha256: hash(obj.raw), pointer: JSON.parse(Buffer.from(obj.raw)) };
  const next = fixture('9'.repeat(40), prev, receipt, [sourceSha]);
  const update = await publication(next, b);
  const nextReceipt = await next.adapter.commitVerifiedReceipt(next.prepared, update.result);
  assert.equal(nextReceipt.sourceSha, '9'.repeat(40));
  assert.equal(
    JSON.parse(Buffer.from(b.objects.get(staticPointerKey(gameId)).raw)).retained[0].sha,
    sourceSha,
  );
});

test('reject stale lease, owner/repo/registration/source or changed record across async checks before accepting admission', async () => {
  for (const mutate of [
    (f) => {
      f.current.record.leaseExpiresAt = Date.now() - 1;
    },
    (f) => {
      f.current.record.ownerId = 'other';
    },
    (f) => {
      f.current.record.repoId = 999;
    },
    (f) => {
      f.current.record.registrationSha256 = '0'.repeat(64);
    },
    (f) => {
      f.current.record.sourceSha = '9'.repeat(40);
    },
    (f) => {
      f.current.record.artifactId = 99;
    },
    (f) => {
      f.current.record.releasingRunId = 99;
    },
    (f) => {
      f.context.assertCurrentSource = async () => {
        throw Error('source drift');
      };
    },
    (f) => {
      f.context.assertCurrentSource = async () => {
        f.current.record.revision++;
      };
    },
    (f) => {
      f.current.record.profile = 'stateful';
    },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.adapter.assertReleaseFence(f.prepared.identity));
    assert.equal(f.current.commits, 0);
  }
});

test('reject missing/changed prior receipt, pruned history, duplicate and unknown history before publication', async () => {
  for (const history of [[sourceSha], ['9'.repeat(40)]]) {
    const f = fixture(sourceSha, null, null, history);
    await assert.rejects(f.adapter.assertReleaseFence(f.prepared.identity));
  }
  const f = fixture();
  const { result, b } = await publication(f);
  const receipt = await f.adapter.commitVerifiedReceipt(f.prepared, result);
  const item = b.objects.get(staticPointerKey(gameId));
  const prior = {
    etag: item.etag,
    sha256: hash(item.raw),
    pointer: JSON.parse(Buffer.from(item.raw)),
  };
  for (const [prev, r, h] of [
    [prior, null, [sourceSha]],
    [prior, { ...receipt, pointerEtag: 'changed' }, [sourceSha]],
    [prior, receipt, []],
    [prior, receipt, [sourceSha, '9'.repeat(40)]],
  ]) {
    const next = fixture('9'.repeat(40), prev, r, h);
    await assert.rejects(next.adapter.assertReleaseFence(next.prepared.identity));
  }
});

test('phase2 candidate must equal verified phase3 admission and registry identity before any write', async () => {
  for (const mutate of [
    (f) => {
      f.prepared.admission.manifest.ownerId = 'other';
    },
    (f) => {
      f.prepared.admission.artifactId = 99;
    },
    (f) => {
      f.prepared.admission.manifest.artifactDigest = `sha256:${'0'.repeat(64)}`;
    },
    (f) => {
      f.prepared.admission.proofSha256 = '0'.repeat(64);
    },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.adapter.bindPublication(f.prepared)(f.prepared.admission));
  }
  const f = fixture(),
    bound = f.adapter.bindPublication(f.prepared);
  await assert.rejects(bound({ ...f.prepared.admission, artifactId: 99 }), /drift/);
});

test('no receipt on uncertain activation, mismatched evidence/live source/proof/index/private pointer or lost CAS', async () => {
  for (const mode of [
    'uncertain',
    'conflict',
    'evidence',
    'live-source',
    'live-proof',
    'live-index',
    'live-generation',
    'live-pointer',
    'stale-after-read',
    'cas',
  ]) {
    const f = fixture();
    const { result } = await publication(f);
    let reported = result;
    if (mode === 'uncertain') reported = { status: 'activation-uncertain' };
    if (mode === 'conflict') reported = { status: 'conflict' };
    if (mode === 'evidence')
      reported = { ...result, evidence: { ...result.evidence, pointerSha256: '0'.repeat(64) } };
    if (mode === 'live-source') f.current.live.sourceSha = '9'.repeat(40);
    if (mode === 'live-proof') f.current.live.proofSha256 = '0'.repeat(64);
    if (mode === 'live-index') f.current.live.indexSha256 = '0'.repeat(64);
    if (mode === 'live-generation') f.current.live.generationIndexSha256 = '0'.repeat(64);
    if (mode === 'live-pointer') f.current.live.pointerEtag = 'other';
    if (mode === 'stale-after-read')
      f.context.observeLive = async () => {
        f.current.record.revision++;
        return f.current.live;
      };
    if (mode === 'cas') f.reg.commitReceipt = async () => false;
    await assert.rejects(f.adapter.commitVerifiedReceipt(f.prepared, reported));
    assert.equal(f.current.receipt, null);
    assert.equal(f.current.history.size, 0);
  }
});
