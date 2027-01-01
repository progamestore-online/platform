import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { stageAndActivateStaticPublication: publish } = await import('../src/static-publication.ts');
const { staticHostFetch } = await import('../src/static-host.ts');
const { staticAssetKey, staticManifestKey, staticPointerKey, staticRevisionBase } = await import(
  '../src/static-host-contract.ts'
);
const hash = (content) => createHash('sha256').update(Buffer.from(content)).digest('hex');
const gameId = 'static-synthetic';
const pointerKey = staticPointerKey(gameId);
const source = (character) => character.repeat(40);
const ownerId = 'test-owner';
const repoId = 123456;
const origin = `https://${gameId}.progamestore.online`;

function fakeBucket() {
  const objects = new Map();
  const calls = [];
  let etag = 0;
  const hooks = {};
  function force(key, input, digest = hash(input)) {
    const raw = Buffer.from(input);
    const value = {
      key,
      size: raw.length,
      etag: `revision-${++etag}`,
      raw,
      checksums: { sha256: Uint8Array.from(Buffer.from(digest, 'hex')).buffer },
    };
    objects.set(key, value);
    return value;
  }
  function read(key) {
    const value = objects.get(key);
    return value
      ? {
          ...value,
          body: new Response(Uint8Array.from(value.raw)).body,
          arrayBuffer: async () => Uint8Array.from(value.raw).buffer,
        }
      : null;
  }
  const bucket = {
    async get(key) {
      calls.push(['get', key]);
      await hooks.beforeGet?.(key);
      return read(key);
    },
    async head(key) {
      return read(key);
    },
    async put(key, content, opts) {
      calls.push(['put', key, opts]);
      assert.equal(hash(content), opts.sha256, 'provider really checks bytes');
      assert.ok(opts.onlyIf, 'no unconditional writes');
      await hooks.beforePut?.(key, content, opts);
      const current = objects.get(key);
      if (opts.onlyIf.etagDoesNotMatch === '*' && current) return null;
      if (opts.onlyIf.etagMatches && opts.onlyIf.etagMatches !== current?.etag) return null;
      const result = force(key, content, opts.sha256);
      await hooks.afterPut?.(key, result);
      return result;
    },
    delete() {
      assert.fail('never delete');
    },
    list() {
      assert.fail('never enumerate games');
    },
  };
  function prior() {
    const item = objects.get(pointerKey);
    if (!item) return null;
    return { etag: item.etag, sha256: hash(item.raw), pointer: JSON.parse(item.raw) };
  }
  return { bucket, objects, hooks, calls, prior, force };
}

function candidate(sha, previous = null, overrides = {}) {
  const files = new Map(
    Object.entries({
      'index.html': `<!doctype html><script src="${staticRevisionBase(sha)}app.js"></script><h1>${sha}</h1>`,
      'app.js': `console.log('${sha}');`,
      'pgs-build-id.txt': `${sha}\n`,
      'pgs-release-proof.json': JSON.stringify({ source_sha: sha }),
    }).map(([path, data]) => [path, Uint8Array.from(Buffer.from(data))]),
  );
  const assets = [...files].map(([path, content]) => ({
    path,
    size: content.byteLength,
    sha256: hash(content),
  }));
  const admission = {
    repository: `progamestore-online/${gameId}`,
    runId: 123,
    artifactId: 456,
    proofSha256: hash(files.get('pgs-release-proof.json')),
    previous,
    manifest: {
      schema: 1,
      hostingMode: 'static-r2',
      gameId,
      ownerId,
      repoId,
      sourceSha: sha,
      artifactDigest: `sha256:${'f'.repeat(64)}`,
      navigation: 'spa',
      assets,
      ...overrides,
    },
  };
  const seen = [];
  const accessor = {
    async readVerifiedAsset(entry) {
      assert.ok(Object.isFrozen(entry));
      seen.push(entry.path);
      return files.get(entry.path);
    },
  };
  return { admission, files, accessor, seen };
}

function context(f, c, check = async () => {}) {
  return { bucket: f.bucket, assets: c.accessor, assertCurrentAdmission: check };
}

async function first(f, sha = source('a')) {
  const c = candidate(sha);
  const result = await publish(c.admission, context(f, c));
  assert.equal(result.status, 'verified');
  return { c, result };
}

function fetched(f, path) {
  return staticHostFetch(new Request(origin + path), {
    STATIC_HOST_ENABLED: 'true',
    STATIC_GAMES: f.bucket,
  });
}

test('first create: verified immutable per-file writes then pointer CAS and stable host', async () => {
  const f = fakeBucket();
  const c = candidate(source('a'));
  const result = await publish(
    c.admission,
    context(f, c, async (admission) => {
      assert.ok(Object.isFrozen(admission));
      assert.ok(Object.isFrozen(admission.manifest));
      assert.ok(Object.isFrozen(admission.manifest.assets[0]));
    }),
  );
  assert.equal(result.status, 'verified');
  assert.equal(result.evidence.sourceSha, c.admission.manifest.sourceSha);
  assert.equal(result.evidence.pointerSha256, f.prior().sha256);
  assert.equal(result.evidence.pointerEtag, f.prior().etag);
  assert.equal(result.evidence.proofSha256, c.admission.proofSha256);
  assert.equal(result.evidence.runId, c.admission.runId);
  assert.deepEqual(
    c.seen,
    c.admission.manifest.assets.map((x) => x.path),
  );
  const writes = f.calls.filter((x) => x[0] === 'put');
  assert.equal(writes.at(-1)[1], pointerKey);
  assert.ok(writes.every((x) => x[2].onlyIf.etagDoesNotMatch === '*'));
  assert.equal((await fetched(f, '/')).status, 200);
  assert.match(await (await fetched(f, '/')).text(), new RegExp(c.admission.manifest.sourceSha));
  assert.equal((await fetched(f, '/app.js')).status, 404);
  assert.equal(
    (await fetched(f, `${staticRevisionBase(c.admission.manifest.sourceSha)}app.js`)).status,
    200,
  );
});

test('new releases retain only four actually activated predecessors; no rollback or duplicate', async () => {
  const f = fakeBucket();
  await first(f);
  for (const ch of ['b', 'c', 'd', 'e', 'f']) {
    const previous = f.prior();
    const c = candidate(source(ch), previous);
    assert.equal((await publish(c.admission, context(f, c))).status, 'verified');
    assert.deepEqual(
      f.calls.filter((x) => x[0] === 'put' && x[1] === pointerKey).at(-1)[2].onlyIf,
      { etagMatches: previous.etag },
    );
  }
  assert.deepEqual(
    f.prior().pointer.retained.map((r) => r.sha),
    ['e', 'd', 'c', 'b'].map(source),
  );
  assert.equal((await fetched(f, `${staticRevisionBase(source('a'))}app.js`)).status, 404);
  assert.equal((await fetched(f, `${staticRevisionBase(source('b'))}app.js`)).status, 200);
  for (const ch of ['f', 'e']) {
    const c = candidate(source(ch), f.prior());
    await assert.rejects(publish(c.admission, context(f, c)), /rollback|duplicate/);
  }
});

test('stale pointer/etag and different game owner or repository fail closed', async () => {
  const f = fakeBucket();
  await first(f);
  const previous = f.prior();
  const next = candidate(source('b'), previous);
  assert.equal((await publish(next.admission, context(f, next))).status, 'verified');
  const stale = candidate(source('c'), previous);
  const writes = f.calls.filter((x) => x[0] === 'put').length;
  assert.equal((await publish(stale.admission, context(f, stale))).status, 'conflict');
  assert.equal(f.calls.filter((x) => x[0] === 'put').length, writes);
  for (const override of [{ ownerId: 'other-owner' }, { repoId: 999 }]) {
    const c = candidate(source('c'), f.prior(), override);
    await assert.rejects(publish(c.admission, context(f, c)), /owner\/repository/);
  }
  const c = candidate(source('c'), f.prior());
  c.admission.repository = 'progamestore-online/other-game';
  await assert.rejects(publish(c.admission, context(f, c)), /repository/);
});

test('stale admission before any write, during stage, before CAS, and after CAS cannot yield evidence', async () => {
  for (const stop of [1, 3, 6, 7, 8, 9]) {
    const f = fakeBucket();
    const c = candidate(source('a'));
    let checks = 0;
    const p = publish(
      c.admission,
      context(f, c, async () => {
        if (++checks === stop) throw Error('stale admission');
      }),
    );
    if (stop <= 8) {
      await assert.rejects(p, /stale admission/);
      assert.equal(f.prior(), null);
    } else {
      const result = await p;
      assert.equal(result.status, 'activation-uncertain');
      assert.ok(f.prior());
    }
  }
});

test('asset missing, wrong length/digest, missing provider checksum or corrupted provider bytes block activation', async () => {
  for (const mode of [
    'missing',
    'wrong-length',
    'wrong-digest',
    'no-checksum',
    'corrupt',
    'missing-read',
  ]) {
    const f = fakeBucket();
    const c = candidate(source('a'));
    if (mode === 'missing') c.files.delete('index.html');
    if (mode === 'wrong-length') c.files.set('index.html', new Uint8Array(1));
    if (mode === 'wrong-digest')
      c.files.set('index.html', new Uint8Array(c.files.get('index.html').length));
    f.hooks.afterPut = (key, item) => {
      if (!key.endsWith('/index.html')) return;
      if (mode === 'no-checksum') item.checksums = {};
      if (mode === 'corrupt') item.raw[0] ^= 255;
      if (mode === 'missing-read') f.objects.delete(key);
    };
    await assert.rejects(
      publish(c.admission, context(f, c)),
      /static asset|static object|static bytes/i,
    );
    assert.equal(f.prior(), null);
  }
});

test('malformed pointer and corrupt previous manifest cannot be treated as absent or retained', async () => {
  for (const mode of [
    'bad-json',
    'wrong-owner',
    'missing-manifest',
    'corrupt-manifest',
    'wrong-source',
  ]) {
    const f = fakeBucket();
    await first(f);
    const previous = f.prior();
    const key = staticManifestKey(gameId, source('a'));
    if (mode === 'bad-json') f.force(pointerKey, '{');
    if (mode === 'wrong-owner')
      f.force(pointerKey, JSON.stringify({ ...previous.pointer, ownerId: 'untrusted' }));
    if (mode === 'missing-manifest') f.objects.delete(key);
    if (mode === 'corrupt-manifest') f.objects.get(key).raw[0] ^= 255;
    if (mode === 'wrong-source') {
      const old = JSON.parse(f.objects.get(key).raw);
      const changed = JSON.stringify({ ...old, sourceSha: source('z') });
      // z isn't hex: malformed previous manifest even if pointer digest matches.
      f.force(key, changed);
      previous.pointer.active.manifestSha256 = hash(changed);
      f.force(pointerKey, JSON.stringify(previous.pointer));
    }
    const c = candidate(
      source('b'),
      mode === 'bad-json' || mode === 'wrong-owner' ? previous : f.prior(),
    );
    await assert.rejects(publish(c.admission, context(f, c)));
    assert.notEqual(mode === 'bad-json' ? null : f.prior().pointer.active.sha, source('b'));
  }
});

test('immutable replay after failed stage never overwrites; mismatched cached content fails', async () => {
  const f = fakeBucket();
  const c = candidate(source('a'));
  let block = true;
  f.hooks.beforePut = (key) => {
    if (block && key === staticManifestKey(gameId, source('a'))) throw Error('unavailable');
  };
  await assert.rejects(publish(c.admission, context(f, c)), /missing/);
  assert.equal(f.prior(), null);
  assert.equal((await fetched(f, '/')).status, 404);
  const firstAsset = f.objects.get(staticAssetKey(gameId, source('a'), 'index.html'));
  block = false;
  assert.equal((await publish(c.admission, context(f, c))).status, 'verified');
  assert.equal(f.objects.get(firstAsset.key).etag, firstAsset.etag);
  const prior = f.prior();
  assert.equal((await publish(c.admission, context(f, c))).status, 'verified');
  assert.equal(f.prior().etag, prior.etag);
  const changed = candidate(source('b'), prior);
  f.force(staticAssetKey(gameId, source('b'), 'index.html'), 'unexpected');
  await assert.rejects(publish(changed.admission, context(f, changed)), /mismatch/);
  assert.equal(f.prior().etag, prior.etag);
});

test('concurrent pointer CAS loser cannot activate or leak staged generation', async () => {
  const f = fakeBucket();
  await first(f);
  const prior = f.prior();
  const a = candidate(source('b'), prior);
  const b = candidate(source('c'), prior);
  let entered = false;
  f.hooks.beforePut = async (key) => {
    if (key === pointerKey && !entered) {
      entered = true;
      assert.equal((await publish(b.admission, context(f, b))).status, 'verified');
    }
  };
  assert.equal((await publish(a.admission, context(f, a))).status, 'conflict');
  assert.equal(f.prior().pointer.active.sha, source('c'));
  assert.equal((await fetched(f, `${staticRevisionBase(source('b'))}app.js`)).status, 404);
});

test('lost activation response reconciles only exact readback; failed or superseded read is uncertain', async () => {
  for (const mode of ['lost-response', 'before-write', 'read-unavailable', 'superseded']) {
    const f = fakeBucket();
    const c = candidate(source('a'));
    if (mode === 'before-write')
      f.hooks.beforePut = (key) => {
        if (key === pointerKey) throw Error('timeout');
      };
    f.hooks.afterPut = (key) => {
      if (key !== pointerKey) return;
      if (mode === 'lost-response') throw Error('timeout after write');
      if (mode === 'read-unavailable')
        f.hooks.beforeGet = (k) => {
          if (k === pointerKey) throw Error('timeout');
        };
      if (mode === 'superseded')
        f.force(pointerKey, JSON.stringify({ ...f.prior().pointer, ownerId: 'changed' }));
    };
    const result = await publish(c.admission, context(f, c));
    assert.equal(result.status, mode === 'lost-response' ? 'verified' : 'activation-uncertain');
    if (mode === 'read-unavailable') {
      delete f.hooks.beforeGet;
      delete f.hooks.afterPut;
      assert.equal((await publish(c.admission, context(f, c))).status, 'verified');
    }
  }
});

test('exact required source marker, proof checksum, path allowlist and reserved names are validated before writes', async () => {
  for (const mode of ['marker', 'proof', 'path', 'reserved', 'unknown-field']) {
    const f = fakeBucket();
    const c = candidate(source('a'));
    if (mode === 'marker')
      c.admission.manifest.assets.find((x) => x.path === 'pgs-build-id.txt').sha256 = '0'.repeat(
        64,
      );
    if (mode === 'proof') c.admission.proofSha256 = '0'.repeat(64);
    if (mode === 'path') c.admission.manifest.assets[0].path = '../index.html';
    if (mode === 'reserved') {
      c.admission.manifest.gameId = 'influenca';
      c.admission.repository = 'progamestore-online/influenca';
    }
    if (mode === 'unknown-field') c.admission.manifest.workerModules = [];
    await assert.rejects(publish(c.admission, context(f, c)));
    assert.equal(f.calls.length, 0);
  }
});

test('simultaneous first create uses If-None-Match and cannot overwrite the winner', async () => {
  const f = fakeBucket();
  const a = candidate(source('a'));
  const b = candidate(source('b'));
  let entered = false;
  f.hooks.beforePut = async (key, _content, opts) => {
    if (key === pointerKey) assert.deepEqual(opts.onlyIf, { etagDoesNotMatch: '*' });
    if (key === pointerKey && !entered) {
      entered = true;
      assert.equal((await publish(b.admission, context(f, b))).status, 'verified');
    }
  };
  assert.equal((await publish(a.admission, context(f, a))).status, 'conflict');
  assert.equal(f.prior().pointer.active.sha, source('b'));
  assert.deepEqual(f.prior().pointer.retained, []);
  assert.equal((await fetched(f, `${staticRevisionBase(source('a'))}app.js`)).status, 404);
});

test('trusted admission must reject old pruned revision and changed source before any writes', async () => {
  const f = fakeBucket();
  await first(f);
  for (const ch of ['b', 'c', 'd', 'e', 'f']) {
    const c = candidate(source(ch), f.prior());
    assert.equal((await publish(c.admission, context(f, c))).status, 'verified');
  }
  const c = candidate(source('a'), f.prior());
  const count = f.calls.length;
  await assert.rejects(
    publish(
      c.admission,
      context(f, c, async (admission) => {
        assert.equal(admission.manifest.sourceSha, source('a'));
        throw Error('trusted history rejects prior activated source');
      }),
    ),
    /trusted history/,
  );
  assert.equal(f.calls.length, count);
  assert.equal(f.prior().pointer.active.sha, source('f'));
});
