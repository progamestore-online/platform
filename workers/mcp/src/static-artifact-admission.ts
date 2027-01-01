// Dormant STATIC-only admission. Live stateful and multipart publishers are
// deliberately untouched. No route, GitHub credential minting, R2 or provider
// writes. Registration and release fencing must come from the trusted platform.
import { z } from 'zod';
import {
  type StaticAssetEntry,
  staticArchiveExpandedMaxBytes,
  staticAssetMaxBytes,
  staticGameSlug,
  staticHash,
  staticManifestSchema,
  staticPointerSchema,
  staticRevisionBase,
  validStaticAssetPath,
} from './static-host-contract.js';
import type {
  StaticAssetAccessor,
  StaticPriorPointer,
  VerifiedStaticPublication,
} from './static-publication.js';
import { fetchTrustedArtifact } from './trusted-artifact.js';
import { verifyReleaseInvocation } from './trusted-oidc.js';
import { verifyCompletedBuild } from './trusted-publisher.js';

const maxArchive = 4 * 1024 * 1024;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const gameId = z.string().refine((id) => staticGameSlug(`${id}.progamestore.online`) === id);
const ownerId = z.string().min(1).max(256);
const profile = 'pgs-static-v1';
export const staticBuildWorkflowPath = '.github/workflows/pgs-static-build.yml';
export const staticReleaseWorkflowPath = '.github/workflows/pgs-static-release.yml';
export const staticReleaseAudience = 'https://mcp.progamestore.online/static-release';
export const staticBuildSteps = Object.freeze(['Build', 'Test', 'Upload raw static assets']);
export const staticPackageJobName = 'Verify and package static game';
export const staticPackageSteps = Object.freeze([
  'Verify and download raw static artifact',
  'Package static assets',
  'Upload static artifact',
]);

export const staticArtifactRegistrationSchema = z.strictObject({
  profile: z.literal(profile),
  gameId,
  ownerId,
  repoId: positiveId,
  repoOwnerId: positiveId,
  oidcSubjectMode: z.literal('immutable'),
  // Separate exact trusted static reusable workflow; stateful pins are not
  // accepted. No such production registration/workflow is created here.
  jobWorkflowSha: sha,
  releaseWorkflowBlobSha: sha,
  buildWorkflowBlobSha: sha,
  buildJobName: z.string().min(1).max(150),
  navigation: z.enum(['files', 'spa']),
});
export const staticArtifactRequestSchema = z.strictObject({
  gameId,
  sourceSha: sha,
  buildRunId: positiveId,
  artifactId: positiveId,
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
const previousSchema = z
  .strictObject({
    etag: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    sha256: hash,
    pointer: staticPointerSchema,
  })
  .nullable();
const currentGameSchema = z.strictObject({
  profile: z.literal(profile),
  gameId,
  ownerId,
  repoId: positiveId,
  repository: z.string(),
});

export type StaticArtifactRegistration = z.infer<typeof staticArtifactRegistrationSchema>;
export type StaticArtifactRequest = z.infer<typeof staticArtifactRequestSchema>;
export type StaticAdmissionIdentity = Readonly<{
  registration: StaticArtifactRegistration;
  request: StaticArtifactRequest;
  releasingRunId: number;
  releasingSha: string;
  previous: StaticPriorPointer | null;
}>;
export interface StaticArtifactAdmissionContext {
  // Independent reviewed platform registration; NOT POST/body values.
  registration: unknown;
  // Exact read-scoped token for this one repository, from trusted App broker.
  githubReadToken: string;
  githubFetch: typeof fetch;
  // Future registry adapter must independently enforce STATIC only, no
  // Worker resources/bindings or existing direct/stateful registration.
  readCurrentGame(): Promise<unknown>;
  // Future caller holds the authenticated durable release fence and exact
  // previous receipt/snapshot. Must verify ownership, source lineage/history,
  // registered policy and attempt identity, and reject stale/rollback work.
  assertReleaseFence(identity: StaticAdmissionIdentity): Promise<void>;
  previous: StaticPriorPointer | null;
}
export interface PreparedStaticPublication {
  admission: VerifiedStaticPublication;
  assets: StaticAssetAccessor;
  // Exact signed invocation plus reviewed policy pins; future actor must
  // continue enforcing this identity across the phase2 storage transition.
  identity: StaticAdmissionIdentity;
}

type Entry = { path: string; offset: number; compressed: number; size: number; method: number };
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const invalidArchive = (): never => {
  throw new Error('Invalid static-only artifact archive');
};

// Index the authenticated bounded compressed ZIP once. Never retain a map of
// expanded assets. Only this static profile uses this stricter assets-only
// parser; do not weaken either current stateful archive or multipart policy.
function indexStaticZip(archive: Uint8Array, raw = false): Entry[] {
  if (archive.byteLength < 22 || archive.byteLength > maxArchive) return invalidArchive();
  const v = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let end = -1;
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 65557); i--) {
    if (
      v.getUint32(i, true) === 0x06054b50 &&
      i + 22 + v.getUint16(i + 20, true) === archive.length
    ) {
      end = i;
      break;
    }
  }
  if (end < 0 || v.getUint16(end + 4, true) || v.getUint16(end + 6, true)) return invalidArchive();
  const count = v.getUint16(end + 10, true);
  const directory = v.getUint32(end + 16, true);
  if (
    count < (raw ? 1 : 3) ||
    count > 500 ||
    count !== v.getUint16(end + 8, true) ||
    directory + v.getUint32(end + 12, true) !== end
  )
    return invalidArchive();
  const result: Entry[] = [];
  const paths = new Set<string>();
  const ranges: Array<{ start: number; end: number }> = [];
  let pos = directory;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || v.getUint32(pos, true) !== 0x02014b50) return invalidArchive();
    const flags = v.getUint16(pos + 8, true);
    const method = v.getUint16(pos + 10, true);
    const crc = v.getUint32(pos + 16, true);
    const compressed = v.getUint32(pos + 20, true);
    const size = v.getUint32(pos + 24, true);
    const nameSize = v.getUint16(pos + 28, true);
    const extra = v.getUint16(pos + 30, true);
    const comment = v.getUint16(pos + 32, true);
    const local = v.getUint32(pos + 42, true);
    // Supported flags: deflate method options, data descriptor, UTF-8 names.
    // Reject encrypted/unsupported entries, multi-disk and Unix symlinks.
    if (
      pos + 46 + nameSize + extra + comment > end ||
      flags & ~0x80e ||
      v.getUint16(pos + 34, true) !== 0 ||
      ((v.getUint32(pos + 38, true) >>> 16) & 0xf000) === 0xa000 ||
      ![0, 8].includes(method) ||
      size > staticAssetMaxBytes ||
      (method === 0 && compressed !== size)
    )
      return invalidArchive();
    total += size;
    if (total > staticArchiveExpandedMaxBytes) return invalidArchive();
    const name = decode(archive.subarray(pos + 46, pos + 46 + nameSize));
    // Never silently filter out modules: reject the entire artifact, even
    // one extra Worker entry alongside otherwise valid browser assets.
    const path = raw ? name : name.startsWith('assets/') ? name.slice(7) : '';
    if (
      !validStaticAssetPath(path) ||
      /^modules(?:\/|$)/i.test(path) ||
      paths.has(path) ||
      (raw && ['pgs-build-id.txt', 'pgs-release-proof.json'].includes(path))
    )
      return invalidArchive();
    if (
      local + 30 > directory ||
      v.getUint32(local, true) !== 0x04034b50 ||
      v.getUint16(local + 6, true) !== flags ||
      v.getUint16(local + 8, true) !== method
    )
      return invalidArchive();
    const localName = v.getUint16(local + 26, true);
    const localExtra = v.getUint16(local + 28, true);
    const start = local + 30 + localName + localExtra;
    if (
      start + compressed > directory ||
      decode(archive.subarray(local + 30, local + 30 + localName)) !== name ||
      (!(flags & 8) &&
        (v.getUint32(local + 14, true) !== crc ||
          v.getUint32(local + 18, true) !== compressed ||
          v.getUint32(local + 22, true) !== size))
    )
      return invalidArchive();
    // Reject orphan local headers, overlaps and hidden trailing entries. A
    // normal data descriptor is allowed, but it must agree with the directory.
    let dataEnd = start + compressed;
    if (flags & 8) {
      if (dataEnd + 12 > directory) return invalidArchive();
      if (v.getUint32(dataEnd, true) === 0x08074b50) dataEnd += 4;
      if (
        dataEnd + 12 > directory ||
        v.getUint32(dataEnd, true) !== crc ||
        v.getUint32(dataEnd + 4, true) !== compressed ||
        v.getUint32(dataEnd + 8, true) !== size
      )
        return invalidArchive();
      dataEnd += 12;
    }
    ranges.push({ start: local, end: dataEnd });
    paths.add(path);
    result.push({ path, offset: start, compressed, size, method });
    pos += 46 + nameSize + extra + comment;
  }
  if (pos !== end) return invalidArchive();
  ranges.sort((a, b) => a.start - b.start);
  if (
    ranges[0].start !== 0 ||
    ranges.at(-1)?.end !== directory ||
    ranges.some((range, i) => i > 0 && range.start !== ranges[i - 1].end)
  )
    return invalidArchive();
  return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function readEntry(archive: Uint8Array, entry: Entry): Promise<Uint8Array> {
  const compressed = archive.subarray(entry.offset, entry.offset + entry.compressed);
  if (entry.method === 0) return new Uint8Array(compressed);
  const reader = new Blob([compressed as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  const output = new Uint8Array(entry.size);
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (length + part.value.byteLength > output.byteLength) {
        await reader.cancel();
        return invalidArchive();
      }
      output.set(part.value, length);
      length += part.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (length !== output.byteLength) return invalidArchive();
  return output;
}

const proofSchema = z.strictObject({
  profile: z.literal(profile),
  source_sha: sha,
  revision_base: z.string(),
  raw_artifact_id: positiveId,
  raw_artifact_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  sha256: z.record(z.string(), hash),
});

async function reviewedAssets(archive: Uint8Array, sourceSha: string) {
  const entries = indexStaticZip(archive);
  const proofEntry = entries.find((entry) => entry.path === 'pgs-release-proof.json');
  if (!proofEntry || proofEntry.size > 256 * 1024)
    throw new Error('Static proof missing or too large');
  const proof = proofSchema.parse(JSON.parse(decode(await readEntry(archive, proofEntry))));
  const revisionBase = staticRevisionBase(sourceSha);
  if (
    proof.source_sha !== sourceSha ||
    proof.revision_base !== revisionBase ||
    Object.keys(proof.sha256).length !== entries.length - 1
  )
    throw new Error('Static proof source or inventory mismatch');
  const assets: StaticAssetEntry[] = [];
  for (const entry of entries) {
    const content = await readEntry(archive, entry);
    const digest = await staticHash(content.buffer as ArrayBuffer);
    if (
      entry !== proofEntry &&
      (!Object.hasOwn(proof.sha256, `assets/${entry.path}`) ||
        proof.sha256[`assets/${entry.path}`] !== digest)
    )
      throw new Error('Static proof asset mismatch');
    if (entry.path === 'pgs-build-id.txt' && decode(content) !== `${sourceSha}\n`)
      throw new Error('Static build marker mismatch');
    // This is a packaging smoke check, not semantic URL analysis. The audited
    // static build workflow must test that all runtime asset/SW URLs are pinned.
    if (entry.path === 'index.html' && !decode(content).includes(revisionBase))
      throw new Error('Static index is not generation-pinned');
    assets.push({ path: entry.path, size: entry.size, sha256: digest });
  }
  const descriptors = new Map(assets.map((asset) => [asset.path, Object.freeze({ ...asset })]));
  const locations = new Map(entries.map((entry) => [entry.path, entry]));
  const accessor: StaticAssetAccessor = Object.freeze({
    async readVerifiedAsset(entry: Readonly<StaticAssetEntry>) {
      const verified = descriptors.get(entry.path);
      const location = locations.get(entry.path);
      if (
        !verified ||
        !location ||
        verified.size !== entry.size ||
        verified.sha256 !== entry.sha256
      )
        throw new Error('Static accessor descriptor mismatch');
      const content = await readEntry(archive, location);
      if ((await staticHash(content.buffer as ArrayBuffer)) !== verified.sha256)
        throw new Error('Static accessor digest mismatch');
      return content;
    },
  });
  return {
    assets,
    accessor,
    proofSha256: descriptors.get(proofEntry.path)!.sha256,
    rawArtifactId: proof.raw_artifact_id,
    rawArtifactDigest: proof.raw_artifact_digest,
  };
}

function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

// Signed GitHub workflow identity + authenticated matching run, current repo,
// exact pinned build/release workflow blobs, required successful jobs/steps,
// exact artifact metadata and archive digest, then complete STATIC-only proof.
export async function prepareStaticPublication(
  token: string,
  input: unknown,
  ctx: StaticArtifactAdmissionContext,
): Promise<PreparedStaticPublication> {
  const registration = frozen(staticArtifactRegistrationSchema.parse(ctx.registration));
  const request = frozen(staticArtifactRequestSchema.parse(input));
  if (registration.gameId !== request.gameId || !ctx.githubReadToken)
    throw new Error('Static registration mismatch');
  const repository = `progamestore-online/${registration.gameId}`;
  const jobWorkflowRef = `progamestore-online/platform/.github/workflows/pgs-static-publisher.yml@${registration.jobWorkflowSha}`;
  const invocation = await verifyReleaseInvocation(token, {
    audience: staticReleaseAudience,
    repository,
    repositoryId: String(registration.repoId),
    repositoryOwnerId: String(registration.repoOwnerId),
    subjectMode: registration.oidcSubjectMode,
    releaseWorkflowPath: staticReleaseWorkflowPath,
    jobWorkflowRef,
    jobWorkflowSha: registration.jobWorkflowSha,
  });
  if (!invocation || invocation.runId === request.buildRunId)
    throw new Error('Static signed workflow rejected');
  const previous = previousSchema.parse(ctx.previous);
  if (
    previous &&
    (previous.pointer.gameId !== registration.gameId ||
      previous.pointer.ownerId !== registration.ownerId ||
      previous.pointer.repoId !== registration.repoId ||
      [previous.pointer.active, ...previous.pointer.retained].some(
        (r) => r.sha === request.sourceSha,
      ))
  )
    throw new Error('Static prior identity or revision mismatch');
  const identity: StaticAdmissionIdentity = frozen({
    registration,
    request,
    releasingRunId: invocation.runId,
    releasingSha: invocation.sha,
    previous,
  });
  async function github(path: string) {
    const result = await ctx.githubFetch(`https://api.github.com/repos/${repository}${path}`, {
      headers: {
        Authorization: `Bearer ${ctx.githubReadToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pgs-static-admission',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!result.ok) throw new Error('Static authenticated GitHub read failed');
    return (await result.json()) as Record<string, unknown>;
  }
  async function verifyIdentity() {
    const game = currentGameSchema.parse(await ctx.readCurrentGame());
    if (
      game.gameId !== registration.gameId ||
      game.ownerId !== registration.ownerId ||
      game.repoId !== registration.repoId ||
      game.repository !== repository
    )
      throw new Error('Static registered ownership mismatch');
    const repo = await github('');
    const org = repo.owner as { id?: unknown; login?: unknown } | undefined;
    if (
      repo.id !== registration.repoId ||
      repo.full_name !== repository ||
      repo.default_branch !== 'main' ||
      org?.id !== registration.repoOwnerId ||
      org.login !== 'progamestore-online'
    )
      throw new Error('Static authenticated repository mismatch');
    const main = await github('/commits/main');
    if (main.sha !== request.sourceSha) throw new Error('Static source not current main');
    await ctx.assertReleaseFence(identity);
  }
  await verifyIdentity();
  const caller = await github(`/actions/runs/${invocation.runId}`);
  if (
    caller.id !== invocation.runId ||
    caller.path !== staticReleaseWorkflowPath ||
    caller.event !== 'workflow_run' ||
    caller.status !== 'in_progress' ||
    caller.head_sha !== invocation.sha ||
    caller.head_branch !== 'main' ||
    (caller.repository as { id?: unknown } | undefined)?.id !== registration.repoId ||
    (caller.head_repository as { id?: unknown } | undefined)?.id !== registration.repoId
  )
    throw new Error('Static releasing run mismatch');
  const releaseFile = await github(`/contents/${staticReleaseWorkflowPath}?ref=${invocation.sha}`);
  if (
    releaseFile.type !== 'file' ||
    releaseFile.path !== staticReleaseWorkflowPath ||
    releaseFile.sha !== registration.releaseWorkflowBlobSha
  )
    throw new Error('Static release workflow blob mismatch');
  if (
    !(await verifyCompletedBuild(
      repository,
      ctx.githubReadToken,
      request,
      {
        buildWorkflowPath: staticBuildWorkflowPath,
        buildWorkflowBlobSha: registration.buildWorkflowBlobSha,
        buildJobName: registration.buildJobName,
        buildRequiredSteps: [...staticBuildSteps],
      },
      ctx.githubFetch,
    ))
  )
    throw new Error('Static reviewed build steps rejected');
  if (
    registration.buildJobName === staticPackageJobName ||
    !(await verifyCompletedBuild(
      repository,
      ctx.githubReadToken,
      request,
      {
        buildWorkflowPath: staticBuildWorkflowPath,
        buildWorkflowBlobSha: registration.buildWorkflowBlobSha,
        buildJobName: staticPackageJobName,
        buildRequiredSteps: [...staticPackageSteps],
      },
      ctx.githubFetch,
    ))
  )
    throw Error('Static isolated packaging steps rejected');

  const artifact = await fetchTrustedArtifact(
    {
      repo: repository,
      repoId: registration.repoId,
      workflowPath: staticBuildWorkflowPath,
      allowGitHubArtifactStoragePool: true,
    },
    {
      runId: request.buildRunId,
      sha: request.sourceSha,
      artifactName: `pgs-${registration.gameId}-static`,
      artifactId: request.artifactId,
      expectedDigest: request.artifactDigest,
      maxBytes: maxArchive,
    },
    ctx.githubReadToken,
    ctx.githubFetch,
  );
  if (
    !artifact.ok ||
    artifact.sha !== request.sourceSha ||
    artifact.runId !== request.buildRunId ||
    artifact.artifactId !== request.artifactId ||
    artifact.digest !== request.artifactDigest
  )
    throw new Error('Static authenticated artifact rejected');
  // Copy authenticated compressed bytes once, retain ONLY that bounded ZIP
  // plus descriptors in the accessor; no expanded bundle is retained.
  const { assets, accessor, proofSha256, rawArtifactId, rawArtifactDigest } = await reviewedAssets(
    new Uint8Array(artifact.bytes),
    request.sourceSha,
  );
  // Independently authenticate the exact raw predecessor artifact referenced
  // in the isolated packager's proof and compare every final non-generated
  // asset to its actual raw bytes. No raw archive is retained in the accessor.
  if (rawArtifactId === artifact.artifactId)
    throw Error('Static raw/final artifact identity collision');
  const raw = await fetchTrustedArtifact(
    {
      repo: repository,
      repoId: registration.repoId,
      workflowPath: staticBuildWorkflowPath,
      allowGitHubArtifactStoragePool: true,
    },
    {
      runId: request.buildRunId,
      sha: request.sourceSha,
      artifactName: `pgs-${registration.gameId}-raw-static`,
      artifactId: rawArtifactId,
      expectedDigest: rawArtifactDigest,
      maxBytes: maxArchive,
    },
    ctx.githubReadToken,
    ctx.githubFetch,
  );
  if (
    !raw.ok ||
    raw.artifactId !== rawArtifactId ||
    raw.digest !== rawArtifactDigest ||
    raw.runId !== request.buildRunId ||
    raw.sha !== request.sourceSha
  )
    throw Error('Static authenticated raw artifact rejected');
  const rawEntries = indexStaticZip(raw.bytes, true);
  const expectedAssets = new Map(
    assets
      .filter((a) => a.path !== 'pgs-build-id.txt' && a.path !== 'pgs-release-proof.json')
      .map((a) => [a.path, a]),
  );
  if (rawEntries.length !== expectedAssets.size) throw Error('Static raw/final inventory mismatch');
  for (const entry of rawEntries) {
    const expected = expectedAssets.get(entry.path);
    if (
      !expected ||
      entry.size !== expected.size ||
      (await staticHash((await readEntry(raw.bytes, entry)).buffer as ArrayBuffer)) !==
        expected.sha256
    )
      throw Error('Static raw/final asset mismatch');
  }
  const manifest = staticManifestSchema.parse({
    schema: 1,
    hostingMode: 'static-r2',
    gameId: registration.gameId,
    ownerId: registration.ownerId,
    repoId: registration.repoId,
    sourceSha: request.sourceSha,
    artifactDigest: request.artifactDigest,
    navigation: registration.navigation,
    assets,
  });
  await verifyIdentity();
  return Object.freeze({
    admission: frozen({
      manifest,
      repository,
      runId: artifact.runId,
      artifactId: artifact.artifactId,
      proofSha256,
      previous: identity.previous,
    }),
    assets: accessor,
    identity,
  });
}
