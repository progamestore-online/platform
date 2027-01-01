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
