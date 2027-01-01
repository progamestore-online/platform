import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const {
  stageMultipartArtifact,
  verifyStagedMultipart,
  R2BinaryMultipartBackend,
  multipartContentType,
  multipartLimits,
} = await import('../src/multipart-artifact.ts');
const { extractArtifact, extractMultipartShard } = await import('../src/trusted-artifact.ts');
const MiB = 1024 * 1024;
const source = 'a'.repeat(40),
  repoId = 12345,
  runId = 7,
  indexId = 1000;
const attemptId = '12345678-1234-4234-8234-123456789012';
const prefix = `multipart-artifact/${attemptId}`;
const token = 'synthetic-app-read-token';
const policy = {
  repo: 'progamestore-online/large-game',
  repoId,
  workflowPath: '.github/workflows/build.yml',
  buildWorkflowBlobSha: 'b'.repeat(40),
  buildJobName: 'Build and test large game',
  buildRequiredSteps: ['Build', 'Test', 'Package', 'Upload'],
  mainModule: 'modules/worker.js',
  allowGitHubArtifactStoragePool: true,
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const digest = (bytes) => `sha256:${hash(bytes)}`;
function zip(entries, deflate = false) {
  const locals = [],
    dirs = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const file = Buffer.from(name),
      data = Buffer.from(value),
      compressed = deflate ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30),
      central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(file.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(file.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, file, compressed);
    dirs.push(central, file);
    offset += local.length + file.length + compressed.length;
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
const bufferOf = (bytes) => new Uint8Array(bytes).buffer;
function metadata(id, name, bytes, sha = source) {
  return {
    id,
    name,
    size_in_bytes: bytes.length,
    digest: digest(bytes),
    expired: false,
    workflow_run: {
      id: runId,
      repository_id: repoId,
      head_repository_id: repoId,
      head_branch: 'main',
      head_sha: sha,
    },
  };
}
function fixture({ large = false, manyFiles = false, bad = '', sha = source } = {}) {
  // Arbitrary bytes, not music or any third-party assets. Large binary files
  // are generated one shard at a time, then discarded until mocked download.
  const parts = large
      ? 18
      : manyFiles
        ? 5
        : bad === 'aggregate-archive'
          ? 25
          : bad === 'aggregate-expanded'
            ? 12
            : bad === 'aggregate-files'
              ? 13
              : 2,
    groups = Array.from({ length: parts }, (_, i) => [
      {
        path: `assets/test-${String(i + 1).padStart(4, '0')}.bin`,
        make: () => Buffer.alloc(large ? (i === 17 ? MiB : 3 * MiB) : 64, i + 1),
      },
    ]);
  if (manyFiles)
    for (const [i, group] of groups.entries())
      for (let j = 0; j < 459; j++)
        group.push({
          path: `assets/small-${i}-${String(j).padStart(3, '0')}.bin`,
          make: () => Buffer.from([i, j % 256]),
        });
  groups[0].push(
    { path: 'modules/worker.js', make: () => Buffer.from('export default {}') },
    { path: 'assets/pgs-build-id.txt', make: () => Buffer.from(`${sha}\n`) },
    { path: 'assets/opaque-test.mp3', make: () => Buffer.from([0, 1, 2, 3, 4, 5]) },
  ); // nonmusic test bytes
  const proofEntries = Object.fromEntries(
    groups.flatMap((g) => g.map((f) => [f.path, hash(f.make())])),
  );
  if (bad === 'wrong-proof') proofEntries['modules/worker.js'] = 'f'.repeat(64);
  groups.at(-1).push({
    path: 'assets/pgs-release-proof.json',
    make: () => Buffer.from(`${JSON.stringify({ source_sha: sha, sha256: proofEntries })}\n`),
  });
  function partZip(i) {
    return zip(groups[i].map((f) => [f.path, f.make()]));
  }
  const partMeta = [],
    indexParts = [];
  for (const [i, group] of groups.entries()) {
    const name = `pgs-large-game-part-${String(i + 1).padStart(4, '0')}`,
      archive = partZip(i),
      m = metadata(indexId + i + 1, name, archive, sha);
    partMeta.push(m);
    const files = group
      .map((f) => {
        const bytes = f.make();
        return { path: f.path, size: bytes.length, sha256: hash(bytes) };
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    indexParts.push({
      ordinal: i + 1,
      name,
      artifactId: m.id,
      artifactDigest: m.digest,
      archiveBytes: m.size_in_bytes,
      expandedBytes: files.reduce((n, f) => n + f.size, 0),
      files,
    });
  }
  const index = {
    format: 'pgs-multipart-v1',
    repo: policy.repo,
    repoId,
    sourceSha: sha,
    runId,
    parts: indexParts,
  };
  if (bad === 'duplicate-path') index.parts[1].files[0].path = index.parts[0].files[0].path;
  if (bad === 'order') index.parts[1].ordinal = 1;
  if (bad === 'duplicate-id') index.parts[1].artifactId = index.parts[0].artifactId;
  if (bad === 'wrong-file-hash') index.parts[0].files[0].sha256 = 'e'.repeat(64);
  if (bad === 'wrong-part-size') index.parts[0].expandedBytes++;
  if (bad === 'missing-marker')
    index.parts[0].files = index.parts[0].files.filter((f) => f.path !== 'assets/pgs-build-id.txt');
  if (bad === 'wrong-index-source') index.sourceSha = 'f'.repeat(40);
  if (bad === 'aggregate-archive') for (const part of index.parts) part.archiveBytes = 4 * MiB;
  if (bad === 'aggregate-expanded')
    for (const part of index.parts) {
      const extra = [
        { path: `assets/fake-${part.ordinal}-a.bin`, size: 5 * MiB, sha256: 'f'.repeat(64) },
        { path: `assets/fake-${part.ordinal}-b.bin`, size: 5 * MiB, sha256: 'f'.repeat(64) },
        {
          path: `assets/fake-${part.ordinal}-c.bin`,
          size: 2 * MiB - part.expandedBytes,
          sha256: 'f'.repeat(64),
        },
      ];
      part.files.push(...extra);
      part.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      part.expandedBytes = 12 * MiB;
    }
  if (bad === 'aggregate-files')
    for (const part of index.parts) {
      for (let i = part.files.length; i < 500; i++)
        part.files.push({
          path: `assets/fake-${part.ordinal}-${String(i).padStart(3, '0')}.bin`,
          size: 0,
          sha256: 'f'.repeat(64),
        });
      part.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }
  if (bad === 'unsafe-path') index.parts[0].files[0].path = 'assets/../outside.bin';
  const indexZip = zip([['pgs-multipart-index.json', Buffer.from(JSON.stringify(index))]]);
  const indexMeta = metadata(indexId, 'pgs-large-game-index', indexZip, sha);
  const request = {
    sourceSha: sha,
    runId,
    indexArtifactId: indexId,
    indexArtifactDigest: indexMeta.digest,
  };
  let listingCalls = 0,
    activeDownloads = 0,
    peakDownloads = 0;
  const downloads = [];
  const fetcher = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === 'productionresultssa31.blob.core.windows.net') {
      assert.equal(init.headers, undefined);
      assert.equal(init.redirect, 'error');
      const id = Number(u.pathname.split('/').at(-1));
      if (bad === 'missing-later' && id === indexId + 2)
        return new Response('missing', { status: 404 });
      const bytes = id === indexId ? indexZip : partZip(id - indexId - 1);
      if (bad === 'tampered-shard' && id === indexId + 2) bytes[bytes.length - 23] ^= 1;
      activeDownloads++;
      peakDownloads = Math.max(peakDownloads, activeDownloads);
      downloads.push(id);
      // Track active download streams. No two shard downloads may overlap.
      let offset = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (offset === bytes.length) {
            activeDownloads--;
            controller.close();
            return;
          }
          const end = Math.min(bytes.length, offset + 256 * 1024);
          controller.enqueue(new Uint8Array(bytes.subarray(offset, end)));
          offset = end;
        },
        cancel() {
          activeDownloads--;
        },
      });
      return new Response(body);
    }
    assert.equal(u.hostname, 'api.github.com');
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    const path = u.pathname.replace(`/repos/${policy.repo}`, '');
    if (!path) return Response.json({ id: repoId, full_name: policy.repo, default_branch: 'main' });
    if (path === '/commits/main')
      return Response.json({
        sha: bad === 'moved-source' && listingCalls > partMeta.length + 2 ? 'e'.repeat(40) : sha,
      });
    if (path === `/contents/${policy.workflowPath}`)
      return Response.json({
        type: 'file',
        path: policy.workflowPath,
        sha: policy.buildWorkflowBlobSha,
      });
    if (path === `/actions/runs/${runId}/jobs`)
      return Response.json({
        total_count: 1,
        jobs: [
          {
            name: policy.buildJobName,
            run_id: runId,
            head_sha: sha,
            status: 'completed',
            conclusion: 'success',
            steps: policy.buildRequiredSteps.map((name) => ({
              name,
              status: 'completed',
              conclusion: bad === 'skipped-test' && name === 'Test' ? 'skipped' : 'success',
            })),
          },
        ],
      });
    if (path === `/actions/runs/${runId}`)
      return Response.json({
        id: runId,
        path: policy.workflowPath,
        event: 'push',
        status: 'completed',
        conclusion: 'success',
        head_sha: sha,
        head_branch: 'main',
        repository: { id: repoId },
        head_repository: { id: repoId },
      });
    if (path === `/actions/runs/${runId}/artifacts`) {
      listingCalls++;
      const artifacts = structuredClone([indexMeta, ...partMeta]);
      if (bad === 'foreign-run') artifacts[1].workflow_run.id = 99;
      if (bad === 'foreign-repo') artifacts[1].workflow_run.repository_id = 99;
      if (bad === 'foreign-source') artifacts[1].workflow_run.head_sha = 'e'.repeat(40);
      if (bad === 'expired') artifacts[1].expired = true;
      if (bad === 'extra-artifact')
        artifacts.push(metadata(9000, 'unreviewed-extra', Buffer.from('x'), sha));
      if (bad === 'listing-drift' && listingCalls > parts + 2) artifacts.at(-1).size_in_bytes++;
      return Response.json(
        {
          total_count: bad === 'incomplete-list' ? artifacts.length + 1 : artifacts.length,
          artifacts,
        },
        bad === 'paginated'
          ? { headers: { link: '<https://api.github.com/next>; rel="next"' } }
          : undefined,
      );
    }
    const match = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(path);
    if (match) {
      assert.equal(init.redirect, 'manual');
      return new Response(null, {
        status: 302,
        headers: {
          location: `https://${bad === 'redirect' ? 'productionresultssa31.blob.core.windows.net.evil.invalid' : 'productionresultssa31.blob.core.windows.net'}/artifact/${match[1]}`,
        },
      });
    }
    throw new Error('Unexpected mock route');
  };
  return {
    request,
    fetcher,
    index,
    indexZip,
    partZip,
    downloads,
    get peakDownloads() {
      return peakDownloads;
    },
  };
}
function storage({ corruptRead = false } = {}) {
  const objects = new Map();
  let writes = 0,
    reads = 0,
    maxWrite = 0;
  const bucket = {
    async put(key, bytes, opts) {
      assert.ok(bytes instanceof Uint8Array);
      assert.equal(opts.onlyIf.get('If-None-Match'), '*');
      assert.equal(opts.sha256, hash(bytes));
      assert.ok(['application/json', 'application/zip'].includes(opts.httpMetadata.contentType));
      maxWrite = Math.max(maxWrite, bytes.length);
      if (objects.has(key)) return null;
      objects.set(key, new Uint8Array(bytes));
      writes++;
      return { key };
    },
    async get(key) {
      reads++;
      const stored = objects.get(key);
      if (!stored) return null;
      const bytes = new Uint8Array(stored);
      if (corruptRead && key.endsWith('part-0001.zip')) bytes[0] ^= 1;
      return { size: bytes.length, body: new Blob([bytes]).stream() };
    },
  };
  return {
    backend: new R2BinaryMultipartBackend(bucket),
    objects,
    get writes() {
      return writes;
    },
    get reads() {
      return reads;
    },
    get maxWrite() {
      return maxWrite;
    },
  };
}
const completeKey = `${prefix}/complete.json`;
const input = (f, s, overrides = {}) => ({
  attemptId,
  policy,
  request: f.request,
  appReadToken: token,
  fetcher: f.fetcher,
  backend: s.backend,
  ...overrides,
});
test('actual 52 MiB synthetic binary release stages sequential bounded shards, independent R2 checks and complete exact manifest', async () => {
  const f = fixture({ large: true }),
    s = storage();
  const result = await stageMultipartArtifact(input(f, s));
  assert.equal(result.partCount, 18);
  assert.ok(result.totalExpandedBytes > 52 * MiB && result.totalExpandedBytes < 53 * MiB);
  assert.ok(result.totalArchiveBytes > 52 * MiB && result.totalArchiveBytes < 53 * MiB);
  assert.equal(result.fileCount, 22);
  assert.equal(result.sourceSha, source);
  assert.equal(
    result.proofSha256,
    f.index.parts.flatMap((p) => p.files).find((x) => x.path === 'assets/pgs-release-proof.json')
      .sha256,
  );
  assert.ok(s.objects.has(completeKey));
  assert.equal(s.writes, 21); // intent, index, 18 shards, complete
  assert.equal(s.reads, 21);
  assert.ok(s.maxWrite < multipartLimits.partArchive);
  assert.equal(f.peakDownloads, 1);
  assert.deepEqual(f.downloads, [indexId, ...f.index.parts.map((p) => p.artifactId)]);
  assert.deepEqual(await verifyStagedMultipart(input(f, s)), result);
});
test('exact replay never overwrites, independently reloads every part and returns same completion', async () => {
  const f = fixture(),
    s = storage();
  const first = await stageMultipartArtifact(input(f, s));
  const writes = s.writes,
    reads = s.reads;
  assert.deepEqual(await stageMultipartArtifact(input(f, s)), first);
  assert.equal(s.writes, writes);
  assert.ok(s.reads > reads);
  assert.deepEqual(await verifyStagedMultipart(input(f, s)), first);
  const foreign = fixture({ sha: 'd'.repeat(40) });
  await assert.rejects(stageMultipartArtifact(input(foreign, s)), /collision|checksum/);
  assert.equal(s.writes, writes);
  const changedPolicy = { ...policy, buildRequiredSteps: [...policy.buildRequiredSteps, 'Other'] };
  await assert.rejects(verifyStagedMultipart(input(f, s, { policy: changedPolicy })), /checksum/);
});
test('index invalid order, duplicate paths/IDs, unsafe path, size, source or missing required assets never stages', async () => {
  for (const bad of [
    'duplicate-path',
    'order',
    'duplicate-id',
    'wrong-part-size',
    'missing-marker',
    'wrong-index-source',
    'unsafe-path',
    'aggregate-archive',
    'aggregate-expanded',
    'aggregate-files',
  ]) {
    const f = fixture({ bad }),
      s = storage();
    await assert.rejects(stageMultipartArtifact(input(f, s)));
    assert.equal(s.writes, 0, bad);
    assert.equal(s.objects.has(completeKey), false, bad);
  }
});
test('foreign/expired/extra/paginated/incomplete run metadata, unreviewed build step or redirect fail closed', async () => {
  for (const bad of [
    'foreign-run',
    'foreign-repo',
    'foreign-source',
    'expired',
    'extra-artifact',
    'incomplete-list',
    'paginated',
    'skipped-test',
    'redirect',
  ]) {
    const f = fixture({ bad }),
      s = storage();
    await assert.rejects(stageMultipartArtifact(input(f, s)));
    assert.equal(s.writes, 0, bad);
  }
});
test('actual part digest/file hash/full proof/later missing part/list drift/source drift cannot complete', async () => {
  for (const bad of [
    'tampered-shard',
    'wrong-file-hash',
    'wrong-proof',
    'missing-later',
    'listing-drift',
    'moved-source',
  ]) {
    const f = fixture({ bad }),
      s = storage();
    await assert.rejects(stageMultipartArtifact(input(f, s)));
    assert.equal(s.objects.has(completeKey), false, bad);
    await assert.rejects(verifyStagedMultipart(input(f, s)), /incomplete/);
  }
});
test('binary conditional collision, corrupted reload and corrupted stored part are rejected without reset', async () => {
  const f = fixture(),
    s = storage();
  const partKey = `${prefix}/part-0001.zip`;
  s.objects.set(partKey, Buffer.from('foreign'));
  await assert.rejects(stageMultipartArtifact(input(f, s)), /collision|checksum/);
  assert.equal(s.objects.get(partKey).toString(), 'foreign');
  assert.equal(s.objects.has(completeKey), false);
  const corrupt = storage({ corruptRead: true });
  await assert.rejects(stageMultipartArtifact(input(f, corrupt)), /collision|checksum/);
  assert.equal(corrupt.objects.has(completeKey), false);
  const complete = storage();
  await stageMultipartArtifact(input(f, complete));
  complete.objects.get(partKey)[0] ^= 1;
  await assert.rejects(verifyStagedMultipart(input(f, complete)), /checksum/);
});
test('dormant shard MIME is own-string only; binary/media assets do not loosen live small pipeline', async () => {
  assert.equal(multipartContentType('assets/example.mp3'), 'audio/mpeg');
  assert.equal(multipartContentType('assets/example.bin'), 'application/octet-stream');
  assert.equal(multipartContentType('assets/example.webmanifest'), 'application/manifest+json');
  for (const p of [
    'assets/x.constructor',
    'assets/x.__proto__',
    'modules/x.mp3',
    'modules/x.bin',
    'assets/../x.bin',
    'assets/x.exe',
  ])
    assert.equal(multipartContentType(p), undefined);
  const arbitrary = zip([
    ['assets/nonmusic-test.mp3', Buffer.from([0, 1, 2, 3])],
    ['assets/raw.bin', Buffer.from([4, 5])],
  ]);
  assert.equal((await extractMultipartShard(bufferOf(arbitrary))).size, 2);
  await assert.rejects(extractArtifact(bufferOf(arbitrary), policy));
  await assert.rejects(
    extractMultipartShard(bufferOf(zip([['modules/nonmusic.mp3', Buffer.from([1])]]))),
  );
  await assert.rejects(
    extractMultipartShard(bufferOf(zip([['assets/too-big.bin', Buffer.alloc(4 * MiB)]]))),
  );
  // Highly compressible arbitrary bytes exceed per-file or per-shard expanded
  // caps even though the archive is small; no decompression bomb acceptance.
  await assert.rejects(
    extractMultipartShard(bufferOf(zip([['assets/huge.bin', Buffer.alloc(5 * MiB + 1)]], true))),
  );
  await assert.rejects(
    extractMultipartShard(
      bufferOf(
        zip(
          [
            ['assets/a.bin', Buffer.alloc(5 * MiB)],
            ['assets/b.bin', Buffer.alloc(5 * MiB)],
            ['assets/c.bin', Buffer.alloc(3 * MiB)],
          ],
          true,
        ),
      ),
    ),
  );
});

test('Kpop-size synthetic file count validates more than 2,297 assets across bounded ordered shards', async () => {
  const f = fixture({ manyFiles: true }),
    s = storage();
  const result = await stageMultipartArtifact(input(f, s));
  assert.equal(result.partCount, 5);
  assert.equal(result.fileCount, 2304);
  assert.equal(f.peakDownloads, 1);
  assert.deepEqual(await verifyStagedMultipart(input(f, s)), result);
});

const { uploadMultipartCloudflareAssets } = await import('../src/multipart-cloudflare-assets.ts');
const account = 'c'.repeat(32);
const workerName = 'prolarge-game';
const providerToken = 'synthetic-provider-token';
function assetAuthority(overrides = {}) {
  return {
    accountId: account,
    workerName,
    attemptId,
    sourceSha: source,
    expiresAt: Date.now() + 60000,
    retained: { mode: 'none' },
    async assertCurrent(value) {
      assert.deepEqual(value, { accountId: account, workerName, attemptId, sourceSha: source });
      return true;
    },
    ...overrides,
  };
}
function mockAssets(f, { bad = '', onSession = () => {} } = {}) {
  let requests = 0,
    uploads = 0,
    expected = new Map(),
    manifest,
    buckets = [],
    total = 0,
    maxWire = 0,
    peak = 0,
    active = 0;
  // Reconstruct independent expected provider hashes from the fixture's real
  // ZIP payloads. Only synthetic arbitrary bytes, never actual music.
  async function prepare() {
    for (let i = 0; i < f.index.parts.length; i++) {
      const files = await extractMultipartShard(bufferOf(f.partZip(i)));
      for (const [path, bytes] of files) {
        if (!path.startsWith('assets/')) continue;
        const provider = hash(
          Buffer.from(Buffer.from(bytes).toString('base64') + path.split('.').at(-1)),
        ).slice(0, 32);
        expected.set(`/${path.slice(7)}`, {
          hash: provider,
          size: bytes.length,
          sha256: hash(bytes),
          type: multipartContentType(path),
        });
      }
    }
  }
  const fetcher = async (url, init) => {
    requests++;
    active++;
    peak = Math.max(peak, active);
    try {
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      const base = `https://api.cloudflare.com/client/v4/accounts/${account}/workers`;
      if (url === `${base}/scripts/${workerName}/assets-upload-session`) {
        assert.equal(init.headers.Authorization, `Bearer ${providerToken}`);
        await prepare();
        manifest = JSON.parse(init.body).manifest;
        assert.equal(Object.keys(manifest).length, expected.size);
        for (const [path, val] of expected)
          assert.deepEqual(manifest[path], { hash: val.hash, size: val.size });
        const unique = [...new Map([...expected.values()].map((v) => [v.hash, v])).values()];
        let bucket = [],
          wire = 0;
        for (const val of unique) {
          const size = Math.ceil(val.size / 3) * 4;
          if (bucket.length && (wire + size > 10 * MiB || bucket.length === 400)) {
            buckets.push(bucket);
            bucket = [];
            wire = 0;
          }
          bucket.push(val.hash);
          wire += size;
        }
        if (bucket.length) buckets.push(bucket);
        if (bad === 'unknown') buckets.at(-1).push('e'.repeat(32));
        if (bad === 'duplicate') buckets.at(-1).push(buckets[0][0]);
        if (bad === 'too-large') buckets = [unique.map((v) => v.hash)];
        if (bad === 'empty') buckets = [];
        await onSession();
        return Response.json({ success: true, result: { jwt: 'session-token', buckets } });
      }
      assert.equal(url, `${base}/assets/upload?base64=true`);
      assert.equal(init.headers.Authorization, 'Bearer session-token');
      const entries = [...init.body.entries()];
      assert.equal(entries.length, buckets[uploads].length);
      const actualKeys = new Set(entries.map(([name]) => name));
      assert.deepEqual(actualKeys, new Set(buckets[uploads]));
      let wire = 0;
      for (const [name, part] of entries) {
        const target = [...expected.values()].find((v) => v.hash === name);
        assert.equal(part.name, name);
        assert.equal(part.type, target.type);
        const encoded = await part.text();
        const bytes = Buffer.from(encoded, 'base64');
        assert.equal(hash(bytes), target.sha256);
        assert.equal(bytes.length, target.size);
        wire += encoded.length;
        total += bytes.length;
      }
      maxWire = Math.max(maxWire, wire);
      uploads++;
      const last = uploads === buckets.length;
      return Response.json(
        { success: true, result: last || bad === 'early-token' ? { jwt: 'complete-token' } : {} },
        { status: last ? 201 : 202 },
      );
    } finally {
      active--;
    }
  };
  return {
    fetcher,
    get requests() {
      return requests;
    },
    get uploads() {
      return uploads;
    },
    get manifest() {
      return manifest;
    },
    get total() {
      return total;
    },
    get maxWire() {
      return maxWire;
    },
    get peak() {
      return peak;
    },
  };
}
async function uploadFixture(f, s, provider, authority = assetAuthority()) {
  return uploadMultipartCloudflareAssets({
    staged: input(f, s),
    authority,
    token: providerToken,
    fetcher: provider.fetcher,
  });
}
test('bounded provider asset sessions upload 52MiB synthetic assets without aggregate archive or bytes, canonical manifest and verified buckets', async () => {
  const f = fixture({ large: true }),
    s = storage();
  await stageMultipartArtifact(input(f, s));
  const provider = mockAssets(f);
  const result = await uploadFixture(f, s, provider);
  assert.equal(result.jwt, 'complete-token');
  assert.equal(Object.keys(result.manifest).length, 21);
  assert.ok(provider.total > 52 * MiB);
  assert.ok(provider.uploads > 1);
  assert.ok(provider.maxWire < 12 * MiB);
  assert.equal(provider.peak, 1);
});
test('2304-file synthetic release computes complete manifest, deduplicates validated provider hashes and requests only known complete buckets', async () => {
  const f = fixture({ manyFiles: true }),
    s = storage();
  await stageMultipartArtifact(input(f, s));
  const provider = mockAssets(f);
  const result = await uploadFixture(f, s, provider);
  assert.equal(result.jwt, 'complete-token');
  assert.equal(Object.keys(result.manifest).length, 2303);
  assert.ok(provider.uploads >= 3);
  assert.equal(provider.peak, 1);
});
test('unknown, duplicate, too-large provider hash buckets never send any assets; early completion rejected', async () => {
  const f = fixture({ large: true }),
    s = storage();
  await stageMultipartArtifact(input(f, s));
  for (const bad of ['unknown', 'duplicate', 'too-large', 'early-token']) {
    const provider = mockAssets(f, { bad });
    await assert.rejects(uploadFixture(f, s, provider));
    assert.equal(provider.uploads, bad === 'early-token' ? 1 : 0, bad);
  }
});
test('required retained inventory is fail closed and exact; no fallback media fetch', async () => {
  const f = fixture(),
    s = storage();
  await stageMultipartArtifact(input(f, s));
  const actual = f.index.parts[0].files.find((x) => x.path === 'assets/opaque-test.mp3');
  for (const retained of [
    undefined,
    { mode: 'required' },
    { mode: 'required', files: [] },
    { mode: 'required', files: [{ ...actual, path: 'assets/missing.mp3' }] },
    { mode: 'required', files: [{ ...actual, sha256: 'e'.repeat(64) }] },
    { mode: 'required', files: [actual, actual] },
  ]) {
    const provider = mockAssets(f);
    await assert.rejects(uploadFixture(f, s, provider, assetAuthority({ retained })));
    assert.equal(provider.requests, 0);
  }
  const provider = mockAssets(f, { bad: 'empty' });
  assert.equal(
    (
      await uploadFixture(
        f,
        s,
        provider,
        assetAuthority({ retained: { mode: 'required', files: [actual] } }),
      )
    ).jwt,
    'session-token',
  );
  assert.equal(provider.uploads, 0);
});
test('expired foreign drifted attempt or staged tamper before/during session blocks further writes', async () => {
  const f = fixture(),
    s = storage();
  await stageMultipartArtifact(input(f, s));
  for (const overrides of [
    { expiresAt: Date.now() - 1 },
    { attemptId: '32345678-1234-4234-8234-123456789012' },
    {
      sourceSha: 'd'.repeat(40),
      async assertCurrent() {
        return true;
      },
    },
    {
      async assertCurrent() {
        return false;
      },
    },
  ]) {
    const provider = mockAssets(f);
    await assert.rejects(uploadFixture(f, s, provider, assetAuthority(overrides)));
    assert.equal(provider.requests, 0);
  }
  let current = true;
  const drift = mockAssets(f, {
    onSession() {
      current = false;
    },
  });
  await assert.rejects(
    uploadFixture(
      f,
      s,
      drift,
      assetAuthority({
        async assertCurrent() {
          return current;
        },
      }),
    ),
  );
  assert.equal(drift.requests, 1);
  const broken = mockAssets(f, {
    onSession() {
      s.objects.get(`${prefix}/part-0001.zip`)[0] ^= 1;
    },
  });
  await assert.rejects(uploadFixture(f, s, broken));
  assert.equal(broken.requests, 1);
});

const { DatabaseSync } = await import('node:sqlite');
const { MultipartStageLedger } = await import('../src/multipart-stage-ledger.ts');
const { runMultipartStagingStep } = await import('../src/multipart-stage-runner.ts');
const { loadRegistrations } = await import('../src/trusted-publisher.ts');
function stageLedgerFixture(f, s, { stateful = false } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(
    `CREATE TABLE trusted_releases(game_id TEXT PRIMARY KEY,phase TEXT,artifact_sha TEXT,attempt_id TEXT,lease_expires_at INTEGER,pending_evidence TEXT);CREATE TABLE creations(game_id TEXT,owner_id TEXT,repo_id INTEGER,owner_step TEXT);CREATE TABLE games(id TEXT,owner_id TEXT);`,
  );
  db.prepare(
    "INSERT INTO trusted_releases VALUES ('large-game','DEPLOYING',?,?,unixepoch('now')+300,NULL)",
  ).run(source, attemptId);
  db.prepare("INSERT INTO creations VALUES ('large-game','owner',?,'done')").run(repoId);
  db.exec("INSERT INTO games VALUES ('large-game','owner')");
  const ledger = new MultipartStageLedger({
    sql: {
      exec(q, ...args) {
        const rows = db.prepare(q).all(...args);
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
  });
  const routeId = 'a'.repeat(32),
    zoneId = 'b'.repeat(32),
    versionId = '11111111-1111-4111-8111-111111111111',
    deploymentId = '22222222-2222-4222-8222-222222222222';
  const baseline = {
    gameId: 'large-game',
    versionId,
    deploymentId,
    routeId,
    sha: 'f'.repeat(40),
    proofSha256: null,
  };
  const registration = {
    gameId: 'large-game',
    repoId,
    repoOwnerId: 123,
    oidcSubjectMode: 'immutable',
    audience: 'https://mcp.progamestore.online/release',
    jobWorkflowRef: `progamestore-online/platform/.github/workflows/release.yml@${'a'.repeat(40)}`,
    jobWorkflowSha: 'a'.repeat(40),
    releaseWorkflowPath: '.github/workflows/release.yml',
    buildWorkflowPath: policy.workflowPath,
    buildWorkflowBlobSha: policy.buildWorkflowBlobSha,
    buildJobName: policy.buildJobName,
    buildRequiredSteps: policy.buildRequiredSteps,
    artifactName: 'pgs-large-game-index',
    allowGitHubArtifactStoragePool: true,
    proofPath: 'pgs-release-proof.json',
    target: {
      accountId: account,
      workerName,
      zoneId,
      routeId,
      routePattern: 'large-game.progamestore.online/*',
      bindings: ['ASSETS'],
      bindingResources: [{ name: 'ASSETS', type: 'assets' }],
      mainModule: 'worker.js',
      compatibilityDate: '2026-05-01',
      compatibilityFlags: [],
      assetConfig: { html_handling: 'none', not_found_handling: 'none', run_worker_first: false },
    },
  };
  if (stateful) {
    registration.target.bindings.push('ROOM', 'API_SECRET');
    registration.target.bindingResources.push(
      {
        name: 'ROOM',
        type: 'durable_object_namespace',
        class_name: 'RoomDO',
        script_name: workerName,
        namespace_id: 'd'.repeat(32),
      },
      { name: 'API_SECRET', type: 'secret_text' },
    );
  }
  const config = { TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([registration]) };
  const identity = {
    attemptId,
    gameId: 'large-game',
    ownerId: 'owner',
    repoId,
    sourceSha: source,
    runId,
    indexArtifactId: indexId,
    indexArtifactDigest: f.request.indexArtifactDigest,
    registrationSha256: hash(Buffer.from(JSON.stringify(loadRegistrations(config)[0]))),
    baselineSha256: hash(Buffer.from(JSON.stringify(baseline))),
  };
  const route = { id: routeId, pattern: registration.target.routePattern, script: workerName };
  let drift = false,
    admit = true,
    providerReads = 0;
  const cloudflareFetch = async (url, init) => {
    providerReads++;
    assert.notEqual(init.method, 'POST');
    const u = new URL(url);
    if (u.hostname === 'large-game.progamestore.online') {
      assert.equal(init.headers.Authorization, undefined);
      if (u.pathname === '/pgs-build-id.txt') return new Response(`${baseline.sha}\n`);
      if (u.pathname === '/pgs-release-proof.json') return new Response(null, { status: 404 });
    }
    assert.equal(init.headers.Authorization, 'Bearer synthetic-cf-read');
    assert.equal(u.hostname, 'api.cloudflare.com');
    let result;
    if (u.pathname.endsWith('/settings'))
      result = {
        bindings: drift
          ? [{ name: 'FOREIGN', type: 'assets' }]
          : registration.target.bindingResources,
      };
    else if (u.pathname.endsWith('/workers/routes')) result = [route];
    else if (u.pathname.endsWith(`/routes/${routeId}`)) result = route;
    else if (u.pathname.endsWith(`/versions/${versionId}`))
      result = {
        id: versionId,
        resources: {
          bindings: drift
            ? [{ name: 'FOREIGN', type: 'assets' }]
            : registration.target.bindingResources.map((b) => {
                if (b.type !== 'durable_object_namespace') return b;
                const { script_name: _, ...local } = b;
                return local;
              }),
        },
      };
    else if (u.pathname.endsWith('/deployments'))
      result = {
        deployments: [
          {
            id: deploymentId,
            strategy: 'percentage',
            versions: [{ version_id: versionId, percentage: 100 }],
          },
        ],
      };
    else throw new Error('Unexpected provider route');
    return Response.json({ success: true, result });
  };
  const ctx = {
    ledger,
    backend: s.backend,
    config,
    approvedBaseline: baseline,
    githubReadToken: token,
    cloudflareReadToken: 'synthetic-cf-read',
    githubFetch: f.fetcher,
    cloudflareFetch,
    async verifyAdmission() {
      return admit;
    },
  };
  return {
    ledger,
    identity,
    ctx,
    db,
    drift() {
      drift = true;
    },
    deny() {
      admit = false;
    },
    get providerReads() {
      return providerReads;
    },
  };
}
test('resumable staging runs exactly one index/shard step per invocation, checkpoints actual 52 MiB and no provider writes', async () => {
  const f = fixture({ large: true }),
    s = storage(),
    a = stageLedgerFixture(f, s);
  for (let i = 0; i < 20; i++) {
    const before = f.downloads.length;
    const result = await runMultipartStagingStep(a.identity, a.ctx);
    assert.equal(result.status, i === 19 ? 'STAGED_NOT_PUBLISHED' : 'CONTINUE');
    assert.equal(f.downloads.length - before, i === 19 ? 0 : 1);
    assert.ok(a.providerReads > 0);
  }
  assert.deepEqual(f.downloads, [indexId, ...f.index.parts.map((p) => p.artifactId)]);
  assert.equal((await verifyStagedMultipart(input(f, s))).partCount, 18);
  assert.equal(a.db.prepare('SELECT phase FROM trusted_releases').get().phase, 'DEPLOYING');
  assert.equal(a.db.prepare('SELECT count(*) AS n FROM multipart_stage_audit').get().n, 20);
  assert.equal((await runMultipartStagingStep(a.identity, a.ctx)).status, 'STAGED_NOT_PUBLISHED');
});
test('same-fence claims block overlap, exact R2 crash replay works after claim expiry, foreign evidence cannot advance', async () => {
  const f = fixture(),
    s = storage(),
    a = stageLedgerFixture(f, s);
  const claim = a.ledger.claim(a.identity).claim;
  assert.equal(a.ledger.claim(a.identity).status, 'BUSY');
  assert.throws(
    () =>
      a.ledger.commit(claim, {
        step: 'PART',
        ordinal: 1,
        artifactDigest: `sha256:${'a'.repeat(64)}`,
      }),
    /order/,
  );
  // Simulate a crash after immutable R2 index writes, before durable CAS.
  const { stageMultipartStep } = await import('../src/multipart-artifact.ts');
  await stageMultipartStep({
    ...input(f, s),
    step: claim.step,
    checkpoints: [],
    assertClaim: async () => a.ledger.assertClaim(claim),
  });
  const writes = s.writes;
  a.db.exec("UPDATE multipart_stage_attempts SET claim_until=unixepoch('now')-1");
  assert.equal((await runMultipartStagingStep(a.identity, a.ctx)).status, 'CONTINUE');
  assert.equal(s.writes, writes);
  assert.throws(() => a.ledger.assertClaim(claim), /expired|changed/);
  assert.throws(
    () => a.ledger.claim({ ...a.identity, indexArtifactDigest: `sha256:${'b'.repeat(64)}` }),
    /collision/,
  );
  a.db.exec("UPDATE trusted_releases SET lease_expires_at=unixepoch('now')-1");
  assert.throws(() => a.ledger.claim(a.identity), /stale/);
  assert.equal(a.db.prepare('SELECT phase FROM trusted_releases').get().phase, 'DEPLOYING');
});
test('wrong registry identity, operator policy, provider binding/route baseline drift or absent signed admission blocks staging', async () => {
  const f = fixture(),
    s = storage(),
    a = stageLedgerFixture(f, s);
  for (const identity of [
    { ...a.identity, repoId: 999 },
    { ...a.identity, registrationSha256: 'a'.repeat(64) },
    { ...a.identity, ownerId: 'foreign' },
  ])
    await assert.rejects(runMultipartStagingStep(identity, a.ctx));
  assert.equal(s.writes, 0);
  a.drift();
  await assert.rejects(runMultipartStagingStep(a.identity, a.ctx), /drift/);
  assert.equal(s.writes, 0);
  const b = stageLedgerFixture(f, s);
  b.deny();
  await assert.rejects(runMultipartStagingStep(b.identity, b.ctx), /drift/);
  assert.equal(s.writes, 0);
});

const { MultipartProviderLedger, validateMultipartProviderBuckets, multipartRetainedPolicyDigest } =
  await import('../src/multipart-provider-plan.ts');
function providerLedger(a) {
  const db = a.db;
  return new MultipartProviderLedger({
    sql: {
      exec(q, ...args) {
        const rows = db.prepare(q).all(...args);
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
  });
}
async function finishStaging(f, _s, a) {
  for (let n = 0; n < f.index.parts.length + 2; n++)
    await runMultipartStagingStep(a.identity, a.ctx);
  return providerLedger(a);
}
test('durable provider manifest planning one real 52MiB shard per step, seals exact bounded manifest and intent cannot replay', async () => {
  const f = fixture({ large: true }),
    s = storage(),
    a = stageLedgerFixture(f, s),
    l = await finishStaging(f, s, a),
    guard = async () => {};
  for (let n = 0; n < f.index.parts.length; n++) {
    const result = await l.planNext(a.identity, input(f, s), guard);
    assert.equal(result.ordinal, n + 1);
  }
  const sealed = await l.seal(
    a.identity,
    input(f, s),
    { mode: 'none' },
    await multipartRetainedPolicyDigest({ mode: 'none' }),
    guard,
  );
  assert.equal(Object.keys(sealed.manifest).length, 21);
  assert.ok(sealed.entries.reduce((n, e) => n + e.size, 0) > 52 * MiB);
  const probe = mockAssets(f, { bad: 'empty' });
  const uploaded = await uploadFixture(f, s, probe);
  assert.deepEqual(sealed.manifest, { ...uploaded.manifest });
  assert.equal(probe.uploads, 0);
  assert.throws(
    () => validateMultipartProviderBuckets(sealed.entries, [['e'.repeat(32)]]),
    /unknown/,
  );
  const big = [...new Set(sealed.entries.filter((e) => e.size >= 3 * MiB).map((e) => e.hash))];
  assert.throws(() => validateMultipartProviderBuckets(sealed.entries, [big]), /bound/);
  const key = sealed.entries[0].hash;
  assert.deepEqual(validateMultipartProviderBuckets(sealed.entries, [[key]]), [[key]]);
  assert.throws(
    () => validateMultipartProviderBuckets(sealed.entries, [[key], [key]]),
    /duplicate/,
  );
  const intent = l.beginEffect(
    a.identity,
    sealed.manifestSha256,
    'SESSION',
    0,
    sealed.retainedSha256,
  );
  assert.throws(
    () => l.beginEffect(a.identity, sealed.manifestSha256, 'SESSION', 0, sealed.retainedSha256),
    /conflict/,
  );
  assert.equal(l.markUncertain(a.identity, intent).status, 'RECOVERY_REQUIRED');
  assert.throws(
    () => l.beginEffect(a.identity, sealed.manifestSha256, 'SESSION', 0, sealed.retainedSha256),
    /conflict/,
  );
  assert.equal(a.db.prepare('SELECT count(*) AS n FROM multipart_provider_effects').get().n, 1);
  assert.equal(a.db.prepare('SELECT phase FROM trusted_releases').get().phase, 'DEPLOYING');
});
test('provider plan requires completed exact staging, actual bytes and retained inventory; no early intent', async () => {
  const f = fixture(),
    s = storage(),
    a = stageLedgerFixture(f, s),
    l = providerLedger(a),
    guard = async () => {};
  await assert.rejects(l.planNext(a.identity, input(f, s), guard), /fence/);
  await finishStaging(f, s, a);
  const old = s.objects.get(`${prefix}/part-0001.zip`);
  old[0] ^= 1;
  await assert.rejects(l.planNext(a.identity, input(f, s), guard), /checksum/);
  old[0] ^= 1;
  await l.planNext(a.identity, input(f, s), guard);
  await assert.rejects(
    l.seal(
      a.identity,
      input(f, s),
      { mode: 'none' },
      await multipartRetainedPolicyDigest({ mode: 'none' }),
      guard,
    ),
    /incomplete/,
  );
  await l.planNext(a.identity, input(f, s), guard);
  for (const retained of [
    undefined,
    { mode: 'required', files: [] },
    {
      mode: 'required',
      files: [{ path: 'assets/unavailable.mp3', size: 1, sha256: 'a'.repeat(64) }],
    },
  ])
    await assert.rejects(l.seal(a.identity, input(f, s), retained, 'e'.repeat(64), guard));
  assert.throws(
    () => l.beginEffect(a.identity, 'f'.repeat(64), 'SESSION', 0, 'e'.repeat(64)),
    /conflict/,
  );
  const actual = f.index.parts[0].files.find((x) => x.path === 'assets/opaque-test.mp3');
  await assert.rejects(
    l.seal(a.identity, input(f, s), { mode: 'required', files: [actual] }, 'e'.repeat(64), guard),
    /Operator retained policy mismatch/,
  );
  const plan = await l.seal(
    a.identity,
    input(f, s),
    { mode: 'required', files: [actual] },
    await multipartRetainedPolicyDigest({ mode: 'required', files: [actual] }),
    guard,
  );
  assert.throws(
    () =>
      l.beginEffect(
        { ...a.identity, ownerId: 'foreign' },
        plan.manifestSha256,
        'SESSION',
        0,
        plan.retainedSha256,
      ),
    /fence/,
  );
  a.db.exec("UPDATE trusted_releases SET lease_expires_at=unixepoch('now')-1");
  assert.throws(
    () => l.beginEffect(a.identity, plan.manifestSha256, 'SESSION', 0, plan.retainedSha256),
    /fence/,
  );
});

test('incremental provider plan includes every synthetic 2304-file release asset and exact MIME/provider digest dedup', async () => {
  const f = fixture({ manyFiles: true }),
    s = storage(),
    a = stageLedgerFixture(f, s),
    l = await finishStaging(f, s, a),
    guard = async () => {};
  for (let n = 0; n < f.index.parts.length; n++) await l.planNext(a.identity, input(f, s), guard);
  const sealed = await l.seal(
    a.identity,
    input(f, s),
    { mode: 'none' },
    await multipartRetainedPolicyDigest({ mode: 'none' }),
    guard,
  );
  assert.equal(sealed.entries.length, 2303);
  assert.equal(Object.keys(sealed.manifest).length, 2303);
  assert.ok(new Set(sealed.entries.map((e) => e.hash)).size < sealed.entries.length);
  const probe = mockAssets(f, { bad: 'empty' });
  const uploaded = await uploadFixture(f, s, probe);
  assert.deepEqual(sealed.manifest, { ...uploaded.manifest });
});

const { MultipartSessionCustody } = await import('../src/multipart-session-custody.ts');
const fakeJwt = (label, exp = Math.floor(Date.now() / 1000) + 3600) =>
  `${Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ exp, label })).toString('base64url')}.${Buffer.from(`synthetic-signature-${label}`).toString('base64url')}`;
async function fakeCustody() {
  return new MultipartSessionCustody(
    await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]),
    'synthetic-key',
  );
}
function fakeProviderResponse(url, status, result) {
  const r = Response.json({ success: true, result }, { status });
  Object.defineProperty(r, 'url', { value: url });
  return r;
}
async function sealedFixture() {
  const f = fixture(),
    s = storage(),
    a = stageLedgerFixture(f, s),
    l = await finishStaging(f, s, a),
    guard = async () => {};
  for (let n = 0; n < f.index.parts.length; n++) await l.planNext(a.identity, input(f, s), guard);
  const retained = { mode: 'none' },
    approved = await multipartRetainedPolicyDigest(retained);
  const plan = await l.seal(a.identity, input(f, s), retained, approved, guard);
  return { a, l, plan, guard, custody: await fakeCustody() };
}
test('encrypted custody binds exact context, short expiry, fingerprint and nonextractable key; rejects tamper and wrong key', async () => {
  const custody = await fakeCustody(),
    context = {
      attemptId,
      registrationSha256: 'a'.repeat(64),
      baselineSha256: 'b'.repeat(64),
      manifestSha256: 'c'.repeat(64),
      retainedSha256: 'd'.repeat(64),
      bucketsSha256: 'e'.repeat(64),
      kind: 'upload',
    },
    token = fakeJwt('upload');
  const lease = Date.now() + 60000,
    e = await custody.seal(token, context, lease);
  assert.equal(e.expiresAt, lease);
  assert.equal(e.fingerprint, hash(Buffer.from(token)));
  assert.equal(JSON.stringify(e).includes(token), false);
  let used = 0;
  await custody.use(e, context, lease, async (jwt) => {
    assert.equal(jwt, token);
    used++;
  });
  assert.equal(used, 1);
  for (const envelope of [
    { ...e, ciphertext: (e.ciphertext[0] === 'A' ? 'B' : 'A') + e.ciphertext.slice(1) },
    { ...e, expiresAt: e.expiresAt + 1 },
    { ...e, fingerprint: 'f'.repeat(64) },
  ])
    await assert.rejects(
      custody.use(envelope, context, lease, async () => {
        used++;
      }),
      /custody rejected/,
    );
  await assert.rejects(
    custody.use(e, { ...context, kind: 'completion' }, lease, async () => {
      used++;
    }),
    /custody rejected/,
  );
  await assert.rejects(
    (await fakeCustody()).use(e, context, lease, async () => {
      used++;
    }),
    /custody rejected/,
  );
  await assert.rejects(
    custody.use(e, context, Date.now() - 1, async () => {
      used++;
    }),
    /custody rejected/,
  );
  await assert.rejects(
    custody.seal(fakeJwt('expired', Math.floor(Date.now() / 1000) - 1), context, lease),
    /custody rejected/,
  );
  assert.equal(used, 1);
});
test('exact retained policy, session and ordered single-consumption bucket intents produce encrypted completion only, no deployment', async () => {
  const { a, l, plan, guard, custody } = await sealedFixture(),
    upload = fakeJwt('upload'),
    completion = fakeJwt('completion');
  const keys = [...new Set(plan.entries.map((e) => e.hash))];
  assert.ok(keys.length >= 2);
  assert.throws(
    () => l.beginEffect(a.identity, plan.manifestSha256, 'SESSION', 0, 'e'.repeat(64)),
    /conflict/,
  );
  const intent = l.beginEffect(a.identity, plan.manifestSha256, 'SESSION', 0, plan.retainedSha256);
  const first = await l.recordVerifiedResponse(
    a.identity,
    intent,
    a.ctx.config,
    custody,
    plan.retainedSha256,
    guard,
    async (x) => {
      assert.equal(x.operation, 'SESSION');
      assert.equal(
        x.url,
        `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${workerName}/assets-upload-session`,
      );
      return fakeProviderResponse(x.url, 200, { jwt: upload, buckets: [[keys[0]], [keys[1]]] });
    },
  );
  assert.equal(first.status, 'SESSION_VERIFIED');
  let row = a.db.prepare('SELECT * FROM multipart_provider_plan').get();
  assert.equal(JSON.stringify(row).includes(upload), false);
  assert.equal(row.session_digest, hash(Buffer.from(upload)));
  assert.ok(row.upload_envelope);
  assert.throws(
    () => l.beginEffect(a.identity, plan.manifestSha256, 'BUCKET', 1, plan.retainedSha256),
    /conflict/,
  );
  const b0 = l.beginEffect(a.identity, plan.manifestSha256, 'BUCKET', 0, plan.retainedSha256);
  let used = 0;
  await l.useBucketCredential(a.identity, b0, custody, guard, async (jwt, hashes) => {
    assert.equal(jwt, upload);
    assert.deepEqual(hashes, [keys[0]]);
    used++;
  });
  await assert.rejects(
    l.useBucketCredential(a.identity, b0, custody, guard, async () => {
      used++;
    }),
    /unavailable/,
  );
  assert.equal(used, 1);
  assert.equal(
    (
      await l.recordVerifiedResponse(
        a.identity,
        b0,
        a.ctx.config,
        custody,
        plan.retainedSha256,
        guard,
        async (x) => {
          assert.equal(
            x.url,
            `https://api.cloudflare.com/client/v4/accounts/${account}/workers/assets/upload?base64=true`,
          );
          return fakeProviderResponse(x.url, 202, {});
        },
      )
    ).status,
    'SESSION_VERIFIED',
  );
  const b1 = l.beginEffect(a.identity, plan.manifestSha256, 'BUCKET', 1, plan.retainedSha256);
  await l.useBucketCredential(a.identity, b1, custody, guard, async (jwt, hashes) => {
    assert.equal(jwt, upload);
    assert.deepEqual(hashes, [keys[1]]);
    used++;
  });
  const last = await l.recordVerifiedResponse(
    a.identity,
    b1,
    a.ctx.config,
    custody,
    plan.retainedSha256,
    guard,
    async (x) => fakeProviderResponse(x.url, 201, { jwt: completion }),
  );
  assert.equal(last.status, 'ASSETS_STAGED_NOT_DEPLOYED');
  assert.equal(used, 2);
  row = a.db.prepare('SELECT * FROM multipart_provider_plan').get();
  assert.equal(row.upload_envelope, null);
  assert.ok(row.completion_envelope);
  assert.equal(JSON.stringify(row).includes(completion), false);
  assert.equal(JSON.parse(row.completion_envelope).fingerprint, hash(Buffer.from(completion)));
  assert.equal(a.db.prepare('SELECT phase FROM trusted_releases').get().phase, 'DEPLOYING');
  assert.equal(
    a.db
      .prepare("SELECT COUNT(*) AS n FROM multipart_provider_effects WHERE outcome='VERIFIED'")
      .get().n,
    3,
  );
});
test('session no missing assets stores encrypted completion; wrong status, unknown bucket, wrong endpoint and unclaimed bucket fail closed', async () => {
  let x = await sealedFixture();
  let intent = x.l.beginEffect(
    x.a.identity,
    x.plan.manifestSha256,
    'SESSION',
    0,
    x.plan.retainedSha256,
  );
  const done = await x.l.recordVerifiedResponse(
    x.a.identity,
    intent,
    x.a.ctx.config,
    x.custody,
    x.plan.retainedSha256,
    x.guard,
    async (e) => fakeProviderResponse(e.url, 200, { jwt: fakeJwt('empty'), buckets: [] }),
  );
  assert.equal(done.status, 'ASSETS_STAGED_NOT_DEPLOYED');
  for (const bad of ['status', 'hash', 'endpoint', 'unclaimed']) {
    x = await sealedFixture();
    intent = x.l.beginEffect(
      x.a.identity,
      x.plan.manifestSha256,
      'SESSION',
      0,
      x.plan.retainedSha256,
    );
    const firstKey = x.plan.entries[0].hash;
    if (bad === 'unclaimed') {
      await x.l.recordVerifiedResponse(
        x.a.identity,
        intent,
        x.a.ctx.config,
        x.custody,
        x.plan.retainedSha256,
        x.guard,
        async (e) =>
          fakeProviderResponse(e.url, 200, { jwt: fakeJwt('upload'), buckets: [[firstKey]] }),
      );
      intent = x.l.beginEffect(
        x.a.identity,
        x.plan.manifestSha256,
        'BUCKET',
        0,
        x.plan.retainedSha256,
      );
    }
    await assert.rejects(
      x.l.recordVerifiedResponse(
        x.a.identity,
        intent,
        x.a.ctx.config,
        x.custody,
        x.plan.retainedSha256,
        x.guard,
        async (e) =>
          fakeProviderResponse(
            bad === 'endpoint' ? 'https://evil.invalid/' : e.url,
            bad === 'status' ? 201 : bad === 'unclaimed' ? 201 : 200,
            bad === 'unclaimed'
              ? { jwt: fakeJwt('completion') }
              : { jwt: fakeJwt('upload'), buckets: [[bad === 'hash' ? 'e'.repeat(32) : firstKey]] },
          ),
      ),
      /uncertain/,
    );
    const row = x.a.db.prepare('SELECT * FROM multipart_provider_plan').get();
    assert.equal(row.state, 'RECOVERY_REQUIRED');
    assert.equal(row.upload_envelope, null);
    assert.equal(row.completion_envelope, null);
    assert.throws(
      () =>
        x.l.beginEffect(x.a.identity, x.plan.manifestSha256, 'SESSION', 0, x.plan.retainedSha256),
      /conflict/,
    );
  }
});

test('concurrent response read claim cannot invoke the authenticated adapter twice or lock the genuine in-flight response', async () => {
  const x = await sealedFixture(),
    intent = x.l.beginEffect(
      x.a.identity,
      x.plan.manifestSha256,
      'SESSION',
      0,
      x.plan.retainedSha256,
    );
  let entered, finish;
  const inFlight = new Promise((r) => (entered = r)),
    hold = new Promise((r) => (finish = r));
  let calls = 0;
  const first = x.l.recordVerifiedResponse(
    x.a.identity,
    intent,
    x.a.ctx.config,
    x.custody,
    x.plan.retainedSha256,
    x.guard,
    async (e) => {
      calls++;
      entered();
      await hold;
      return fakeProviderResponse(e.url, 200, { jwt: fakeJwt('ready'), buckets: [] });
    },
  );
  await inFlight;
  await assert.rejects(
    x.l.recordVerifiedResponse(
      x.a.identity,
      intent,
      x.a.ctx.config,
      x.custody,
      x.plan.retainedSha256,
      x.guard,
      async () => {
        calls++;
        throw new Error('Must not read twice');
      },
    ),
    /uncertain/,
  );
  assert.equal(calls, 1);
  finish();
  assert.equal((await first).status, 'ASSETS_STAGED_NOT_DEPLOYED');
});

const versionCandidate = '33333333-3333-4333-8333-333333333333';
async function versionFixture({ stateful = true } = {}) {
  const f = fixture(),
    s = storage(),
    a = stageLedgerFixture(f, s, { stateful }),
    l = await finishStaging(f, s, a),
    guard = async () => {};
  for (let n = 0; n < f.index.parts.length; n++) await l.planNext(a.identity, input(f, s), guard);
  const retained = { mode: 'none' },
    plan = await l.seal(
      a.identity,
      input(f, s),
      retained,
      await multipartRetainedPolicyDigest(retained),
      guard,
    ),
    custody = await fakeCustody(),
    completion = fakeJwt('version-completion');
  const session = l.beginEffect(a.identity, plan.manifestSha256, 'SESSION', 0, plan.retainedSha256);
  await l.recordVerifiedResponse(
    a.identity,
    session,
    a.ctx.config,
    custody,
    plan.retainedSha256,
    guard,
    async (e) => fakeProviderResponse(e.url, 200, { jwt: completion, buckets: [] }),
  );
  let uploaded = false,
    drift = '',
    readbackCount = 0;
  const registration = loadRegistrations(a.ctx.config)[0],
    baseline = a.ctx.approvedBaseline;
  const ctx = {
    config: a.ctx.config,
    approvedBaseline: baseline,
    cloudflareReadToken: a.ctx.cloudflareReadToken,
    assertAdmission: guard,
    async verifyImmutableContents(expected) {
      readbackCount++;
      assert.equal(expected.versionId, versionCandidate);
      assert.equal(expected.manifestSha256, plan.manifestSha256);
      assert.equal(expected.modules.length, 1);
      assert.equal(
        expected.modules[0].sha256,
        f.index.parts[0].files.find((x) => x.path === 'modules/worker.js').sha256,
      );
      assert.deepEqual(expected.assetConfig, registration.target.assetConfig);
      return drift !== 'contents';
    },
    async cloudflareFetch(url, init) {
      assert.notEqual(init.method, 'POST');
      const u = new URL(url);
      if (
        u.hostname === 'api.cloudflare.com' &&
        u.pathname.endsWith('/versions') &&
        u.searchParams.get('per_page') === '1'
      )
        return Response.json({
          success: true,
          result: { items: [{ id: uploaded ? versionCandidate : baseline.versionId }] },
        });
      if (
        u.hostname === 'api.cloudflare.com' &&
        (u.pathname.endsWith(`/versions/${baseline.versionId}`) ||
          u.pathname.endsWith(`/versions/${versionCandidate}`))
      ) {
        const candidate = u.pathname.endsWith(`/versions/${versionCandidate}`);
        const bindings = registration.target.bindingResources.map((b) => {
          if (b.type !== 'durable_object_namespace') return b;
          const { script_name: _, ...rest } = b;
          return {
            ...rest,
            namespace_id: candidate && drift === 'namespace' ? 'e'.repeat(32) : rest.namespace_id,
          };
        });
        return Response.json({
          success: true,
          result: {
            id: candidate ? versionCandidate : baseline.versionId,
            number: candidate ? 3 : 2,
            resources: {
              bindings,
              script_runtime: {
                compatibility_date:
                  candidate && drift === 'runtime'
                    ? '2026-06-01'
                    : registration.target.compatibilityDate,
                usage_model: 'standard',
                ...(stateful
                  ? {
                      migration_tag: candidate && drift === 'migration' ? 'v2' : 'v1',
                      exports: { RoomDO: { storage: 'sqlite' } },
                    }
                  : {}),
              },
            },
          },
        });
      }
      return a.ctx.cloudflareFetch(url, init);
    },
  };
  return {
    f,
    s,
    a,
    l,
    plan,
    custody,
    completion,
    ctx,
    uploaded() {
      uploaded = true;
    },
    drift(value) {
      drift = value;
    },
    get readbackCount() {
      return readbackCount;
    },
  };
}
async function versionIntent(x) {
  return x.l.beginVersionEffect(
    x.a.identity,
    input(x.f, x.s),
    x.plan.manifestSha256,
    x.plan.retainedSha256,
    x.ctx,
  );
}
async function mockConsumeVersion(x, intent) {
  await x.l.useVersionCredential(
    x.a.identity,
    intent,
    input(x.f, x.s),
    x.custody,
    x.ctx,
    async (request) => {
      assert.equal(
        request.url,
        `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${workerName}/versions?bindings_inherit=strict`,
      );
      const metadata = JSON.parse(await request.form.get('metadata').text());
      assert.equal(metadata.assets.jwt, x.completion);
      assert.equal(metadata.main_module, 'worker.js');
      assert.equal(metadata.bindings.find((b) => b.name === 'API_SECRET').type, 'inherit');
      assert.deepEqual(
        metadata.bindings.find((b) => b.name === 'ROOM'),
        { name: 'ROOM', type: 'durable_object_namespace', class_name: 'RoomDO' },
      );
      assert.ok(!('migrations' in metadata));
      assert.equal(request.form.get('worker.js').type, 'application/javascript+module');
      assert.equal(await request.form.get('worker.js').text(), 'export default {}');
      assert.deepEqual([...request.form.keys()], ['metadata', 'worker.js']);
      x.uploaded();
    },
  );
}
test('dormant VERSION intent consumes completion once, preserves exact DO and strict inherited secret, verifies candidate without activation', async () => {
  const x = await versionFixture(),
    intent = await versionIntent(x);
  assert.ok(intent.modulesSha256);
  await assert.rejects(versionIntent(x), /unavailable/);
  await mockConsumeVersion(x, intent.intentId);
  await assert.rejects(
    x.l.useVersionCredential(
      x.a.identity,
      intent.intentId,
      input(x.f, x.s),
      x.custody,
      x.ctx,
      async () => {
        throw new Error('must not replay');
      },
    ),
    /unavailable/,
  );
  const result = await x.l.recordVersionResponse(
    x.a.identity,
    intent.intentId,
    x.ctx,
    async (request) =>
      fakeProviderResponse(request.url, 200, {
        id: versionCandidate,
        exports_reconciliation: { created: [], deleted: [], updated: [] },
      }),
  );
  assert.equal(result.status, 'VERSION_UPLOADED_NOT_DEPLOYED');
  assert.equal(result.versionId, versionCandidate);
  assert.equal(x.readbackCount, 1);
  const row = x.a.db.prepare('SELECT * FROM multipart_provider_plan').get();
  assert.equal(row.completion_envelope, null);
  assert.equal(JSON.stringify(row).includes(x.completion), false);
  assert.equal(row.candidate_version_id, versionCandidate);
  assert.equal(JSON.parse(row.version_evidence).versionId, versionCandidate);
  assert.equal(
    x.a.db.prepare('SELECT phase,pending_evidence FROM trusted_releases').get().phase,
    'DEPLOYING',
  );
  assert.equal(
    x.a.db.prepare('SELECT pending_evidence FROM trusted_releases').get().pending_evidence,
    null,
  );
});
test('candidate UUID retained after namespace/runtime/migration/content mismatch, never reupload or activate; missing receipt stays unknown', async () => {
  for (const failure of ['namespace', 'runtime', 'migration', 'contents', 'exports', 'lost']) {
    const x = await versionFixture(),
      intent = await versionIntent(x);
    await mockConsumeVersion(x, intent.intentId);
    x.drift(failure);
    await assert.rejects(
      x.l.recordVersionResponse(x.a.identity, intent.intentId, x.ctx, async (request) => {
        if (failure === 'lost') throw new Error('Lost transport');
        return fakeProviderResponse(request.url, 200, {
          id: versionCandidate,
          exports_reconciliation: { created: failure === 'exports' ? ['Foreign'] : [] },
        });
      }),
      /uncertain/,
    );
    const row = x.a.db.prepare('SELECT * FROM multipart_provider_plan').get();
    assert.equal(row.state, 'RECOVERY_REQUIRED');
    assert.equal(row.candidate_version_id, failure === 'lost' ? null : versionCandidate);
    assert.equal(row.version_evidence, null);
    assert.equal(row.completion_envelope, null);
    assert.equal(x.a.db.prepare('SELECT phase FROM trusted_releases').get().phase, 'DEPLOYING');
    await assert.rejects(versionIntent(x), /unavailable/);
  }
});
test('staging version intent refuses prior latest drift, foreign registration, missing completion and unclaimed response', async () => {
  let x = await versionFixture();
  x.uploaded();
  await assert.rejects(versionIntent(x), /Latest version drift/);
  assert.equal(
    x.a.db.prepare('SELECT state FROM multipart_provider_plan').get().state,
    'ASSETS_STAGED_NOT_DEPLOYED',
  );
  x = await versionFixture();
  const intent = await versionIntent(x);
  let called = false;
  await assert.rejects(
    x.l.recordVersionResponse(x.a.identity, intent.intentId, x.ctx, async (e) => {
      called = true;
      return fakeProviderResponse(e.url, 200, { id: versionCandidate });
    }),
    /uncertain/,
  );
  assert.equal(called, false);
  assert.equal(
    x.a.db.prepare('SELECT candidate_version_id FROM multipart_provider_plan').get()
      .candidate_version_id,
    null,
  );
});

const { MultipartAssetAttestationLedger, R2ImmutableAssetStore } = await import(
  '../src/multipart-asset-attestation.ts'
);
function assetAttestationLedger(a) {
  const db = a.db;
  return new MultipartAssetAttestationLedger({
    sql: {
      exec(q, ...args) {
        const rows = db.prepare(q).all(...args);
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
  });
}
function immutableAssets() {
  const objects = new Map();
  let writes = 0,
    reads = 0,
    maxBytes = 0;
  const bucket = {
    async put(key, v, o) {
      assert.equal(o.onlyIf.get('If-None-Match'), '*');
      assert.equal(o.sha256, hash(v));
      assert.equal(o.httpMetadata.contentType, 'application/octet-stream');
      if (objects.has(key)) return null;
      objects.set(key, new Uint8Array(v));
      writes++;
      maxBytes = Math.max(maxBytes, v.length);
      return { key };
    },
    async get(key) {
      reads++;
      const v = objects.get(key);
      if (!v) return null;
      return { key, size: v.length, body: new Blob([v]).stream() };
    },
  };
  return {
    objects,
    store: new R2ImmutableAssetStore(bucket),
    get writes() {
      return writes;
    },
    get reads() {
      return reads;
    },
    get maxBytes() {
      return maxBytes;
    },
  };
}
async function attestFixture(f, s, a, l, r) {
  const retained = { mode: 'none' },
    approved = await multipartRetainedPolicyDigest(retained),
    guard = async () => {};
  let batches = 0,
    maxReads = 0;
  for (;;) {
    const before = r.reads;
    const result = await l.attestNext(a.identity, input(f, s), retained, approved, r.store, guard);
    maxReads = Math.max(maxReads, r.reads - before);
    batches++;
    assert.equal(result.ordinal, batches);
    if (result.status === 'BATCHES_VERIFIED') break;
    assert.ok(batches <= 2304);
  }
  const receipt = await l.seal(a.identity, input(f, s), retained, approved, r.store, guard);
  assert.equal(receipt.batchCount, batches);
  return { receipt, maxReads };
}
test('private staged CAS independently checks every 52MiB synthetic asset in bounded batches; seal is not provider proof or release', async () => {
  const f = fixture({ large: true }),
    s = storage(),
    a = stageLedgerFixture(f, s);
  await finishStaging(f, s, a);
  const l = assetAttestationLedger(a),
    r = immutableAssets();
  const { receipt, maxReads } = await attestFixture(f, s, a, l, r);
  assert.equal(receipt.format, 'pgs-multipart-staged-attestation-v1');
  assert.equal(receipt.assetCount, 21);
  assert.ok(receipt.totalBytes > 52 * MiB);
  assert.ok(maxReads <= 32);
  assert.ok(r.maxBytes <= 5 * MiB);
  const files = f.index.parts.flatMap((p) => p.files).filter((f) => f.path.startsWith('assets/'));
  for (const file of files) {
    const out = await l.readVerifiedAsset(
      a.identity,
      receipt.manifestSha256,
      file.path,
      r.store,
      async (selector) =>
        assert.deepEqual(selector, {
          gameId: a.identity.gameId,
          ownerId: a.identity.ownerId,
          repoId: a.identity.repoId,
          sourceSha: a.identity.sourceSha,
          attemptId: a.identity.attemptId,
          manifestSha256: receipt.manifestSha256,
          assetPath: file.path,
        }),
    );
    assert.equal(out.sha256, file.sha256);
    assert.equal(hash(out.body), file.sha256);
    assert.equal(out.body.length, file.size);
    assert.equal(out.contentType, multipartContentType(file.path));
  }
  assert.equal(
    a.db.prepare('SELECT phase,pending_evidence FROM trusted_releases').get().phase,
    'DEPLOYING',
  );
  assert.equal(
    a.db.prepare('SELECT pending_evidence FROM trusted_releases').get().pending_evidence,
    null,
  );
  const readsBefore = r.reads;
  await assert.rejects(
    l.readVerifiedAsset(a.identity, receipt.manifestSha256, files[0].path, r.store, async () => {
      throw new Error('selector denied');
    }),
    /selector denied/,
  );
  await assert.rejects(
    l.readVerifiedAsset(
      a.identity,
      receipt.manifestSha256,
      'assets/../../foreign.bin',
      r.store,
      async () => {},
    ),
  );
  assert.equal(r.reads, readsBefore);
  const manifestObject = [...r.objects.keys()].find((k) => k.includes('/manifest/'));
  r.objects.get(manifestObject)[0] ^= 1;
  await assert.rejects(
    l.readVerifiedAsset(a.identity, receipt.manifestSha256, files[0].path, r.store, async () => {}),
    /manifest readback mismatch/,
  );
  r.objects.get(manifestObject)[0] ^= 1;
  const objectKey = [...r.objects.keys()].find((k) => k.endsWith(files[0].sha256));
  r.objects.get(objectKey)[0] ^= 1;
  await assert.rejects(
    l.readVerifiedAsset(a.identity, receipt.manifestSha256, files[0].path, r.store, async () => {}),
    /bytes mismatch/,
  );
  await assert.rejects(
    l.readVerifiedAsset(
      a.identity,
      receipt.manifestSha256,
      'assets/no-such.bin',
      r.store,
      async () => {},
    ),
    /absent/,
  );
});
test('2304-file stage attestation uses only bounded per-batch reads and deduplicates identical verified content', async () => {
  const f = fixture({ manyFiles: true }),
    s = storage(),
    a = stageLedgerFixture(f, s);
  await finishStaging(f, s, a);
  const l = assetAttestationLedger(a),
    r = immutableAssets();
  const { receipt, maxReads } = await attestFixture(f, s, a, l, r);
  assert.equal(receipt.assetCount, 2303);
  assert.ok(receipt.batchCount > 70);
  assert.ok(maxReads <= 32);
  assert.ok(r.writes < receipt.assetCount);
  assert.equal(
    a.db.prepare('SELECT count(*) AS n FROM multipart_asset_attestation_batches').get().n,
    receipt.batchCount,
  );
});
test('attestation refuses missing retained inventory, early seal, stale/foreign fence, tampered object and incomplete CAS; exact crash replay only', async () => {
  const f = fixture(),
    s = storage(),
    a = stageLedgerFixture(f, s);
  const l = assetAttestationLedger(a),
    r = immutableAssets(),
    guard = async () => {},
    retained = { mode: 'none' },
    approved = await multipartRetainedPolicyDigest(retained);
  await assert.rejects(
    l.attestNext(a.identity, input(f, s), retained, approved, r.store, guard),
    /fence/,
  );
  await finishStaging(f, s, a);
  for (const value of [
    undefined,
    { mode: 'required', files: [] },
    { mode: 'required', files: [{ path: 'assets/missing.mp3', size: 1, sha256: 'a'.repeat(64) }] },
  ])
    await assert.rejects(l.attestNext(a.identity, input(f, s), value, approved, r.store, guard));
  assert.equal(r.writes, 0);
  await assert.rejects(
    l.seal(a.identity, input(f, s), retained, approved, r.store, guard),
    /incomplete/,
  );
  let calls = 0;
  await assert.rejects(
    l.attestNext(a.identity, input(f, s), retained, approved, r.store, async () => {
      if (++calls === 2) throw new Error('lost fence after write');
    }),
    /lost fence/,
  );
  const writes = r.writes;
  assert.ok(writes > 0);
  assert.equal(
    a.db.prepare('SELECT count(*) AS n FROM multipart_asset_attestation_batches').get().n,
    0,
  );
  const key = [...r.objects.keys()][0];
  r.objects.get(key)[0] ^= 1;
  await assert.rejects(
    l.attestNext(a.identity, input(f, s), retained, approved, r.store, guard),
    /bytes mismatch/,
  );
  r.objects.get(key)[0] ^= 1;
  assert.equal(
    (await l.attestNext(a.identity, input(f, s), retained, approved, r.store, guard)).ordinal,
    1,
  );
  assert.equal(r.writes, writes);
  await assert.rejects(
    l.attestNext(
      { ...a.identity, ownerId: 'foreign' },
      input(f, s),
      retained,
      approved,
      r.store,
      guard,
    ),
    /fence/,
  );
  a.db.exec("UPDATE trusted_releases SET lease_expires_at=unixepoch('now')-1");
  await assert.rejects(
    l.attestNext(a.identity, input(f, s), retained, approved, r.store, guard),
    /fence/,
  );
});
