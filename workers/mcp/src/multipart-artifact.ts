// Dormant large artifact foundation. No publisher route, workflow, provider,
// game, or live-small-path integration; caller must use the future verified
// signed release/fence and game-scoped GitHub App read token.
import { z } from 'zod';
import {
  extractArtifact,
  extractMultipartShard,
  fetchTrustedArtifact,
} from './trusted-artifact.js';
import { verifyCompletedBuild } from './trusted-publisher.js';

const MiB = 1024 * 1024;
export const multipartLimits = Object.freeze({
  partArchive: 4 * MiB,
  partExpanded: 12 * MiB,
  file: 5 * MiB,
  indexExpanded: 2 * MiB,
  parts: 64,
  filesPerPart: 500,
  files: 6000,
  totalArchive: 96 * MiB,
  totalExpanded: 128 * MiB,
});
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repo = z.string().regex(/^progamestore-online\/[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
const workflow = z.string().regex(/^\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml$/);
const filePath = z
  .string()
  .regex(/^(modules|assets)\/[A-Za-z0-9_./-]{1,240}$/)
  .refine((p) => p.split('/').every((x) => x && x !== '.' && x !== '..' && !x.startsWith('.')));
const indexFile = 'pgs-multipart-index.json';
const markerPath = 'assets/pgs-build-id.txt';
const proofPath = 'assets/pgs-release-proof.json';
const ownMime = Object.freeze({
  js: 'text/javascript',
  mjs: 'text/javascript',
  wasm: 'application/wasm',
  html: 'text/html',
  css: 'text/css',
  json: 'application/json',
  webmanifest: 'application/manifest+json',
  txt: 'text/plain',
  map: 'application/json',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  ico: 'image/x-icon',
  avif: 'image/avif',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  glb: 'model/gltf-binary',
  mp3: 'audio/mpeg',
  bin: 'application/octet-stream',
});
export function multipartContentType(path: string): string | undefined {
  if (!filePath.safeParse(path).success) return undefined;
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  if (path.startsWith('modules/') && !['js', 'mjs', 'wasm'].includes(ext)) return undefined;
  if (!Object.hasOwn(ownMime, ext)) return undefined;
  return ownMime[ext as keyof typeof ownMime];
}
const descriptor = z.strictObject({
  path: filePath,
  size: z.number().int().min(0).max(multipartLimits.file),
  sha256: hash,
});
const partSchema = z.strictObject({
  ordinal: z.number().int().min(1).max(multipartLimits.parts),
  name: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  artifactId: id,
  artifactDigest: digest,
  archiveBytes: z.number().int().positive().max(multipartLimits.partArchive),
  expandedBytes: z.number().int().positive().max(multipartLimits.partExpanded),
  files: z.array(descriptor).min(1).max(multipartLimits.filesPerPart),
});
const indexSchema = z.strictObject({
  format: z.literal('pgs-multipart-v1'),
  repo,
  repoId: id,
  sourceSha: sha,
  runId: id,
  parts: z.array(partSchema).min(1).max(multipartLimits.parts),
});
type Index = z.infer<typeof indexSchema>;
type Part = z.infer<typeof partSchema>;
const policySchema = z.strictObject({
  repo,
  repoId: id,
  workflowPath: workflow,
  buildWorkflowBlobSha: sha,
  buildJobName: z.string().min(1).max(150),
  buildRequiredSteps: z.array(z.string().min(1).max(150)).min(2).max(20),
  mainModule: filePath.refine(
    (p) => p.startsWith('modules/') && /\.m?js$/i.test(p) && multipartContentType(p) !== undefined,
  ),
  allowGitHubArtifactStoragePool: z.literal(true),
});
type Policy = z.infer<typeof policySchema>;
const requestSchema = z.strictObject({
  sourceSha: sha,
  runId: id,
  indexArtifactId: id,
  indexArtifactDigest: digest,
});
type Request = z.infer<typeof requestSchema>;
const attemptSchema = z.string().uuid();
const game = (p: Policy) => p.repo.split('/')[1];
const indexName = (p: Policy) => `pgs-${game(p)}-index`;
const partName = (p: Policy, n: number) => `pgs-${game(p)}-part-${String(n).padStart(4, '0')}`;
const hashBytes = async (bytes: Uint8Array) => {
  const buffer = new Uint8Array(bytes).buffer;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
};
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const parse = (bytes: Uint8Array) =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

function validateIndex(value: unknown, policy: Policy, request: Request): Index {
  const index = indexSchema.parse(value);
  if (
    index.repo !== policy.repo ||
    index.repoId !== policy.repoId ||
    index.sourceSha !== request.sourceSha ||
    index.runId !== request.runId
  )
    throw new Error('Multipart index provenance mismatch');
  const paths = new Set<string>(),
    ids = new Set([request.indexArtifactId]);
  let totalArchive = 0,
    totalExpanded = 0;
  for (const [i, part] of index.parts.entries()) {
    if (part.ordinal !== i + 1 || part.name !== partName(policy, i + 1) || ids.has(part.artifactId))
      throw new Error('Multipart shard order or identity mismatch');
    ids.add(part.artifactId);
    totalArchive += part.archiveBytes;
    totalExpanded += part.expandedBytes;
    let expanded = 0,
      prior = '';
    for (const file of part.files) {
      if (file.path <= prior || paths.has(file.path) || !multipartContentType(file.path))
        throw new Error('Multipart file path/type collision');
      prior = file.path;
      paths.add(file.path);
      expanded += file.size;
    }
    if (expanded !== part.expandedBytes) throw new Error('Multipart shard size mismatch');
  }
  if (
    paths.size > multipartLimits.files ||
    totalArchive > multipartLimits.totalArchive ||
    totalExpanded > multipartLimits.totalExpanded ||
    !paths.has(policy.mainModule) ||
    !paths.has(markerPath) ||
    !paths.has(proofPath)
  )
    throw new Error('Multipart manifest bounds or required files missing');
  return index;
}
const artifactMeta = z.object({
  id,
  name: z.string(),
  size_in_bytes: z.number().int().positive().max(multipartLimits.partArchive),
  digest,
  expired: z.literal(false),
  workflow_run: z.object({
    id,
    repository_id: id,
    head_repository_id: id,
    head_branch: z.literal('main'),
    head_sha: sha,
  }),
});
type ArtifactMeta = z.infer<typeof artifactMeta>;
async function readBounded(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = body.getReader(),
    chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) throw new Error('Invalid multipart bytes');
      total += next.value.byteLength;
      if (total > max) {
        await reader.cancel();
        throw new Error('Multipart byte bound exceeded');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
async function inventory(policy: Policy, request: Request, token: string, fetcher: typeof fetch) {
  const response = await fetcher(
    `https://api.github.com/repos/${policy.repo}/actions/runs/${request.runId}/artifacts?per_page=100`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pgs-multipart-artifact',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    },
  );
  if (
    !response.ok ||
    !response.body ||
    /rel=["']?next["']?/i.test(response.headers.get('link') ?? '')
  )
    throw new Error('Multipart artifact listing unavailable or paginated');
  const result = z
    .object({
      total_count: z
        .number()
        .int()
        .min(2)
        .max(multipartLimits.parts + 1),
      artifacts: z
        .array(artifactMeta)
        .min(2)
        .max(multipartLimits.parts + 1),
    })
    .parse(parse(await readBounded(response.body, 512 * 1024)));
  if (
    result.total_count !== result.artifacts.length ||
    new Set(result.artifacts.map((a) => a.id)).size !== result.artifacts.length ||
    new Set(result.artifacts.map((a) => a.name)).size !== result.artifacts.length ||
    result.artifacts.some(
      (a) =>
        a.workflow_run.id !== request.runId ||
        a.workflow_run.repository_id !== policy.repoId ||
        a.workflow_run.head_repository_id !== policy.repoId ||
        a.workflow_run.head_sha !== request.sourceSha,
    )
  )
    throw new Error('Multipart artifact listing incomplete or foreign');
  return result.artifacts.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
function matchInventory(
  list: ArtifactMeta[],
  index: Index,
  policy: Policy,
  request: Request,
  indexBytes: number,
) {
  if (list.length !== index.parts.length + 1)
    throw new Error('Multipart artifact listing incomplete');
  const meta = list.find((a) => a.name === indexName(policy));
  if (
    !meta ||
    meta.id !== request.indexArtifactId ||
    meta.digest !== request.indexArtifactDigest ||
    meta.size_in_bytes !== indexBytes
  )
    throw new Error('Multipart index artifact metadata mismatch');
  for (const part of index.parts) {
    const a = list.find((x) => x.name === part.name);
    if (
      !a ||
      a.id !== part.artifactId ||
      a.digest !== part.artifactDigest ||
      a.size_in_bytes !== part.archiveBytes
    )
      throw new Error('Multipart shard artifact metadata mismatch');
  }
}

interface StageSummary {
  format: 'pgs-multipart-complete-v1';
  attemptId: string;
  repo: string;
  repoId: number;
  sourceSha: string;
  runId: number;
  indexArtifactId: number;
  indexArtifactDigest: string;
  indexBodySha256: string;
  indexArchiveBytes: number;
  indexExpandedBytes: number;
  partCount: number;
  fileCount: number;
  totalArchiveBytes: number;
  totalExpandedBytes: number;
  proofSha256: string;
}
export interface BinaryMultipartBackend {
  create(key: string, bytes: Uint8Array, sha256: string, contentType: string): Promise<boolean>;
  read(key: string, maxBytes: number): Promise<Uint8Array | null>;
}
function keyPrefix(attemptId: string) {
  return `multipart-artifact/${attemptSchema.parse(attemptId)}`;
}
function validKey(key: string) {
  return /^multipart-artifact\/[a-f0-9-]{36}\/(intent\.json|index\.zip|part-[0-9]{4}\.zip|complete\.json)$/.test(
    key,
  );
}
export class R2BinaryMultipartBackend implements BinaryMultipartBackend {
  private readonly bucket: R2Bucket;
  constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }
  async create(
    key: string,
    bytes: Uint8Array,
    sha256: string,
    contentType: string,
  ): Promise<boolean> {
    if (
      !validKey(key) ||
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength === 0 ||
      bytes.byteLength > multipartLimits.partArchive ||
      !hash.safeParse(sha256).success ||
      contentType !== (key.endsWith('.zip') ? 'application/zip' : 'application/json')
    )
      throw new Error('Multipart storage key or size rejected');
    return (
      (await this.bucket.put(key, bytes, {
        onlyIf: new Headers({ 'If-None-Match': '*' }),
        sha256,
        httpMetadata: { contentType },
      })) !== null
    );
  }
  async read(key: string, maxBytes: number): Promise<Uint8Array | null> {
    if (
      !validKey(key) ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0 ||
      maxBytes > multipartLimits.partArchive
    )
      throw new Error('Multipart storage read rejected');
    const object = await this.bucket.get(key);
    if (!object) return null;
    if (object.size < 0 || object.size > maxBytes)
      throw new Error('Multipart storage size mismatch');
    const bytes = await readBounded(object.body, maxBytes);
    if (bytes.byteLength !== object.size) throw new Error('Multipart storage read truncated');
    return bytes;
  }
}
async function immutableWrite(
  backend: BinaryMultipartBackend,
  key: string,
  bytes: Uint8Array,
  expected: string,
  contentType: string,
) {
  if ((await hashBytes(bytes)) !== expected) throw new Error('Multipart local checksum mismatch');
  // Atomic create-only. If the same attempt is replayed, compare independently
  // reloaded bytes, not ETag or claimed custom metadata. Never overwrite.
  await backend.create(key, bytes, expected, contentType);
  const stored = await backend.read(key, bytes.byteLength);
  if (!stored || stored.byteLength !== bytes.byteLength || (await hashBytes(stored)) !== expected)
    throw new Error('Multipart immutable storage collision or checksum mismatch');
}
async function readExact(
  backend: BinaryMultipartBackend,
  key: string,
  size: number,
  expected: string,
) {
  const b = await backend.read(key, size);
  if (!b || b.byteLength !== size || (await hashBytes(b)) !== expected)
    throw new Error('Multipart staged checksum mismatch');
  return b;
}
const summarize = (
  attemptId: string,
  index: Index,
  request: Request,
  indexBodySha256: string,
  indexArchiveBytes: number,
  indexExpandedBytes: number,
): StageSummary => ({
  format: 'pgs-multipart-complete-v1',
  attemptId,
  repo: index.repo,
  repoId: index.repoId,
  sourceSha: index.sourceSha,
  runId: index.runId,
  indexArtifactId: request.indexArtifactId,
  indexArtifactDigest: request.indexArtifactDigest,
  indexBodySha256,
  indexArchiveBytes,
  indexExpandedBytes,
  partCount: index.parts.length,
  fileCount: index.parts.reduce((n, p) => n + p.files.length, 0),
  totalArchiveBytes: index.parts.reduce((n, p) => n + p.archiveBytes, indexArchiveBytes),
  totalExpandedBytes: index.parts.reduce((n, p) => n + p.expandedBytes, indexExpandedBytes),
  proofSha256: index.parts.flatMap((p) => p.files).find((f) => f.path === proofPath)!.sha256,
});
function verifyProof(bytes: Uint8Array, index: Index) {
  const proof = z
    .strictObject({ source_sha: sha, sha256: z.record(z.string(), hash) })
    .parse(parse(bytes));
  const expected = index.parts.flatMap((p) => p.files).filter((f) => f.path !== proofPath);
  if (
    proof.source_sha !== index.sourceSha ||
    Object.keys(proof.sha256).length !== expected.length ||
    expected.some((f) => !Object.hasOwn(proof.sha256, f.path) || proof.sha256[f.path] !== f.sha256)
  )
    throw new Error('Multipart full manifest proof mismatch');
}
async function verifyPart(zip: Uint8Array, part: Part, index: Index) {
  if (
    zip.byteLength !== part.archiveBytes ||
    `sha256:${await hashBytes(zip)}` !== part.artifactDigest
  )
    throw new Error('Multipart shard digest mismatch');
  const files = await extractMultipartShard(new Uint8Array(zip).buffer);
  if (files.size !== part.files.length) throw new Error('Multipart shard file count mismatch');
  for (const file of part.files) {
    const bytes = files.get(file.path);
    if (
      !bytes ||
      bytes.byteLength !== file.size ||
      (await hashBytes(bytes)) !== file.sha256 ||
      !multipartContentType(file.path)
    )
      throw new Error('Multipart shard file checksum or type mismatch');
    if (file.path === markerPath) {
      const marker = new TextDecoder().decode(bytes);
      if (marker !== index.sourceSha && marker !== `${index.sourceSha}\n`)
        throw new Error('Multipart source marker mismatch');
    }
    if (file.path === proofPath) verifyProof(bytes, index);
  }
  return files;
}
async function parseIndexArchive(zip: Uint8Array, policy: Policy, request: Request) {
  if (
    zip.byteLength > multipartLimits.partArchive ||
    `sha256:${await hashBytes(zip)}` !== request.indexArtifactDigest
  )
    throw new Error('Multipart index archive checksum mismatch');
  const files = await extractArtifact(
    new Uint8Array(zip).buffer,
    policy,
    multipartLimits.indexExpanded,
  );
  const bytes = files.get(indexFile);
  if (files.size !== 1 || !bytes) throw new Error('Multipart index archive layout rejected');
  const index = validateIndex(parse(bytes), policy, request);
  if (
    index.parts.reduce((n, p) => n + p.archiveBytes, zip.byteLength) >
      multipartLimits.totalArchive ||
    index.parts.reduce((n, p) => n + p.expandedBytes, bytes.byteLength) >
      multipartLimits.totalExpanded
  )
    throw new Error('Multipart total archive or expanded bound exceeded');
  return { index, bodySha256: await hashBytes(bytes), bodyBytes: bytes.byteLength };
}
const intent = (policy: Policy, request: Request) =>
  jsonBytes({
    format: 'pgs-multipart-intent-v1',
    repo: policy.repo,
    repoId: policy.repoId,
    workflowPath: policy.workflowPath,
    buildWorkflowBlobSha: policy.buildWorkflowBlobSha,
    buildJobName: policy.buildJobName,
    buildRequiredSteps: policy.buildRequiredSteps,
    mainModule: policy.mainModule,
    allowGitHubArtifactStoragePool: policy.allowGitHubArtifactStoragePool,
    ...request,
  });
const indexKey = (prefix: string) => `${prefix}/index.zip`;
const partKey = (prefix: string, part: Part) =>
  `${prefix}/part-${String(part.ordinal).padStart(4, '0')}.zip`;

/** Fully authenticated, ordered sequential staging. No provider activation or
 * release receipt; the completion object is written only after every actual
 * shard and its binary durable readback has verified.
 */
export async function stageMultipartArtifact(input: {
  attemptId: string;
  policy: unknown;
  request: unknown;
  appReadToken: string;
  fetcher: typeof fetch;
  backend: BinaryMultipartBackend;
}): Promise<StageSummary> {
  const policy = policySchema.parse(input.policy),
    request = requestSchema.parse(input.request),
    prefix = keyPrefix(input.attemptId);
  const { appReadToken: token, fetcher, backend } = input;
  if (!token) throw new Error('Game-scoped GitHub App read required');
  if (
    !(await verifyCompletedBuild(
      policy.repo,
      token,
      {
        gameId: game(policy),
        sourceSha: request.sourceSha,
        buildRunId: request.runId,
        artifactId: request.indexArtifactId,
        artifactDigest: request.indexArtifactDigest,
      },
      {
        buildWorkflowPath: policy.workflowPath,
        buildWorkflowBlobSha: policy.buildWorkflowBlobSha,
        buildJobName: policy.buildJobName,
        buildRequiredSteps: policy.buildRequiredSteps,
      },
      fetcher,
    ))
  )
    throw new Error('Multipart reviewed build steps rejected');
  const before = await inventory(policy, request, token, fetcher);
  const anchor = before.find((a) => a.name === indexName(policy));
  if (
    !anchor ||
    anchor.id !== request.indexArtifactId ||
    anchor.digest !== request.indexArtifactDigest
  )
    throw new Error('Multipart index not in exact hosted build');
  const fetched = await fetchTrustedArtifact(
    policy,
    {
      runId: request.runId,
      sha: request.sourceSha,
      artifactName: indexName(policy),
      artifactId: request.indexArtifactId,
      expectedDigest: request.indexArtifactDigest,
      maxBytes: multipartLimits.partArchive,
    },
    token,
    fetcher,
  );
  if (!fetched.ok) throw new Error('Multipart index download rejected');
  const { index, bodySha256, bodyBytes } = await parseIndexArchive(fetched.bytes, policy, request);
  matchInventory(before, index, policy, request, fetched.bytes.byteLength);
  const intentBytes = intent(policy, request);
  await immutableWrite(
    backend,
    `${prefix}/intent.json`,
    intentBytes,
    await hashBytes(intentBytes),
    'application/json',
  );
  await immutableWrite(
    backend,
    indexKey(prefix),
    fetched.bytes,
    request.indexArtifactDigest.slice(7),
    'application/zip',
  );
  for (const part of index.parts) {
    // Exactly one bounded shard in memory; no Promise.all, base64 archive,
    // retained decoded assets, or total-bundle concatenation.
    const fetchedPart = await fetchTrustedArtifact(
      policy,
      {
        runId: request.runId,
        sha: request.sourceSha,
        artifactName: part.name,
        artifactId: part.artifactId,
        expectedDigest: part.artifactDigest,
        maxBytes: multipartLimits.partArchive,
      },
      token,
      fetcher,
    );
    if (!fetchedPart.ok) throw new Error('Multipart shard download rejected');
    await verifyPart(fetchedPart.bytes, part, index);
    await immutableWrite(
      backend,
      partKey(prefix, part),
      fetchedPart.bytes,
      part.artifactDigest.slice(7),
      'application/zip',
    );
  }
  const after = await inventory(policy, request, token, fetcher);
  if (JSON.stringify(before) !== JSON.stringify(after))
    throw new Error('Multipart hosted inventory changed');
  const head = await fetcher(`https://api.github.com/repos/${policy.repo}/commits/main`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pgs-multipart-artifact',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (
    !head.ok ||
    !head.body ||
    z.object({ sha }).parse(parse(await readBounded(head.body, 256 * 1024))).sha !==
      request.sourceSha
  )
    throw new Error('Multipart source moved');
  const summary = summarize(
      input.attemptId,
      index,
      request,
      bodySha256,
      fetched.bytes.byteLength,
      bodyBytes,
    ),
    complete = jsonBytes(summary);
  await immutableWrite(
    backend,
    `${prefix}/complete.json`,
    complete,
    await hashBytes(complete),
    'application/json',
  );
  return summary;
}

/** Read-only complete staged re-verification. A partial attempt has no usable
 * completion marker. Re-validate every archived shard independently; this
 * deliberately returns only the bounded summary, never a concatenated bundle.
 */
type StagedInput = {
  attemptId: string;
  policy: unknown;
  request: unknown;
  backend: BinaryMultipartBackend;
};
async function openStagedIndex(input: StagedInput) {
  const policy = policySchema.parse(input.policy),
    request = requestSchema.parse(input.request),
    prefix = keyPrefix(input.attemptId),
    backend = input.backend;
  const complete = await backend.read(`${prefix}/complete.json`, 4096);
  if (!complete) throw new Error('Multipart staging incomplete');
  const intentBytes = intent(policy, request);
  await readExact(
    backend,
    `${prefix}/intent.json`,
    intentBytes.byteLength,
    await hashBytes(intentBytes),
  );
  const zip = await backend.read(indexKey(prefix), multipartLimits.partArchive);
  if (!zip) throw new Error('Multipart staged index missing');
  const { index, bodySha256, bodyBytes } = await parseIndexArchive(zip, policy, request);
  const summary = summarize(input.attemptId, index, request, bodySha256, zip.byteLength, bodyBytes);
  if ((await hashBytes(complete)) !== (await hashBytes(jsonBytes(summary))))
    throw new Error('Multipart completion receipt mismatch');
  return { index, summary, prefix, backend };
}

export async function verifyStagedMultipart(input: StagedInput): Promise<StageSummary> {
  const { index, summary, prefix, backend } = await openStagedIndex(input);
  for (const part of index.parts)
    await verifyPart(
      await readExact(
        backend,
        partKey(prefix, part),
        part.archiveBytes,
        part.artifactDigest.slice(7),
      ),
      part,
      index,
    );
  return summary;
}

export type StagedFile = Readonly<z.infer<typeof descriptor>>;
/** Internal staged access. Inventory is authenticated by the exact index ZIP and
 * durable completion marker. Each walk re-opens that anchor and verifies every
 * relevant archive and file before invoking the consumer. No raw storage keys
 * or caller-provided file bytes cross this boundary. */
export async function openStagedMultipart(input: StagedInput) {
  const initial = await openStagedIndex(input);
  const files: readonly StagedFile[] = Object.freeze(
    initial.index.parts.flatMap((p) => p.files.map((f) => Object.freeze({ ...f }))),
  );
  const summary = Object.freeze({ ...initial.summary });
  const parts = Object.freeze(
    initial.index.parts.map((p) =>
      Object.freeze({
        ordinal: p.ordinal,
        artifactDigest: p.artifactDigest,
        paths: Object.freeze(p.files.map((f) => f.path)),
      }),
    ),
  );
  const knownPaths = new Set(files.map((f) => f.path));
  const walk = async (
    paths: ReadonlySet<string> | undefined,
    visit: (file: StagedFile, bytes: Uint8Array) => Promise<void>,
  ) => {
    const selected = paths ? new Set(paths) : undefined;
    const { index, summary: current, prefix, backend } = await openStagedIndex(input);
    if (JSON.stringify(current) !== JSON.stringify(summary))
      throw new Error('Multipart anchor drift');
    if (
      selected &&
      (selected.size > multipartLimits.files || [...selected].some((p) => !knownPaths.has(p)))
    )
      throw new Error('Multipart selection rejected');
    for (const part of index.parts) {
      if (selected && !part.files.some((f) => selected.has(f.path))) continue;
      const decoded = await verifyPart(
        await readExact(
          backend,
          partKey(prefix, part),
          part.archiveBytes,
          part.artifactDigest.slice(7),
        ),
        part,
        index,
      );
      for (const file of part.files)
        if (!selected || selected.has(file.path))
          await visit(Object.freeze({ ...file }), decoded.get(file.path)!);
    }
  };
  return Object.freeze({ summary, files, parts, walk });
}

/** Internal one-action staging primitive. Each invocation independently
 * verifies exact reviewed build, hosted inventory and current main. No provider
 * writes; only immutable R2 staging under the supplied existing fence guard.
 * Completed checkpoints must come from same-DO durable SQL, never caller JSON.
 */
export async function stageMultipartStep(
  input: StagedInput & {
    appReadToken: string;
    fetcher: typeof fetch;
    step: import('./multipart-stage-ledger.js').StageStep;
    checkpoints: readonly import('./multipart-stage-ledger.js').StageEvidence[];
    assertClaim: () => Promise<void>;
  },
): Promise<import('./multipart-stage-ledger.js').StageEvidence> {
  const policy = policySchema.parse(input.policy),
    request = requestSchema.parse(input.request),
    prefix = keyPrefix(input.attemptId);
  const { appReadToken: token, fetcher, backend, step } = input;
  if (!token) throw new Error('Game-scoped GitHub App read required');
  const guard = () => input.assertClaim();
  await guard();
  if (
    !(await verifyCompletedBuild(
      policy.repo,
      token,
      {
        gameId: game(policy),
        sourceSha: request.sourceSha,
        buildRunId: request.runId,
        artifactId: request.indexArtifactId,
        artifactDigest: request.indexArtifactDigest,
      },
      {
        buildWorkflowPath: policy.workflowPath,
        buildWorkflowBlobSha: policy.buildWorkflowBlobSha,
        buildJobName: policy.buildJobName,
        buildRequiredSteps: policy.buildRequiredSteps,
      },
      fetcher,
    ))
  )
    throw new Error('Multipart reviewed build steps rejected');
  const before = await inventory(policy, request, token, fetcher);
  const verifyCurrent = async () => {
    const after = await inventory(policy, request, token, fetcher);
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw new Error('Multipart hosted inventory changed');
    const head = await fetcher(`https://api.github.com/repos/${policy.repo}/commits/main`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pgs-multipart-artifact',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (
      !head.ok ||
      !head.body ||
      z.object({ sha }).parse(parse(await readBounded(head.body, 256 * 1024))).sha !==
        request.sourceSha
    )
      throw new Error('Multipart source moved');
    await guard();
  };
  const intentBytes = intent(policy, request),
    intentDigest = await hashBytes(intentBytes);
  if (step.step === 'INDEX') {
    if (input.checkpoints.length) throw new Error('Unexpected index checkpoints');
    const anchor = before.find((a) => a.name === indexName(policy));
    if (
      !anchor ||
      anchor.id !== request.indexArtifactId ||
      anchor.digest !== request.indexArtifactDigest
    )
      throw new Error('Multipart index not in exact hosted build');
    const fetched = await fetchTrustedArtifact(
      policy,
      {
        runId: request.runId,
        sha: request.sourceSha,
        artifactName: indexName(policy),
        artifactId: request.indexArtifactId,
        expectedDigest: request.indexArtifactDigest,
        maxBytes: multipartLimits.partArchive,
      },
      token,
      fetcher,
    );
    if (!fetched.ok) throw new Error('Multipart index download rejected');
    const { index, bodySha256 } = await parseIndexArchive(fetched.bytes, policy, request);
    matchInventory(before, index, policy, request, fetched.bytes.byteLength);
    await verifyCurrent();
    await immutableWrite(
      backend,
      `${prefix}/intent.json`,
      intentBytes,
      intentDigest,
      'application/json',
    );
    await guard();
    await immutableWrite(
      backend,
      indexKey(prefix),
      fetched.bytes,
      request.indexArtifactDigest.slice(7),
      'application/zip',
    );
    await verifyCurrent();
    return { step: 'INDEX', indexBodySha256: bodySha256, partCount: index.parts.length };
  }
  await readExact(backend, `${prefix}/intent.json`, intentBytes.byteLength, intentDigest);
  const zip = await backend.read(indexKey(prefix), multipartLimits.partArchive);
  if (!zip) throw new Error('Multipart staged index missing');
  const { index, bodySha256, bodyBytes } = await parseIndexArchive(zip, policy, request);
  matchInventory(before, index, policy, request, zip.byteLength);
  const first = input.checkpoints[0];
  if (
    first?.step !== 'INDEX' ||
    first.indexBodySha256 !== bodySha256 ||
    first.partCount !== index.parts.length
  )
    throw new Error('Multipart ledger index checkpoint mismatch');
  const completeParts = input.checkpoints.slice(1);
  if (
    completeParts.length > index.parts.length ||
    completeParts.some(
      (e, i) =>
        e.step !== 'PART' ||
        e.ordinal !== i + 1 ||
        e.artifactDigest !== index.parts[i].artifactDigest,
    )
  )
    throw new Error('Multipart ledger shard checkpoint mismatch');
  if (step.step === 'PART') {
    if (step.ordinal !== completeParts.length + 1 || step.ordinal > index.parts.length)
      throw new Error('Multipart shard step out of order');
    const part = index.parts[step.ordinal - 1];
    const fetched = await fetchTrustedArtifact(
      policy,
      {
        runId: request.runId,
        sha: request.sourceSha,
        artifactName: part.name,
        artifactId: part.artifactId,
        expectedDigest: part.artifactDigest,
        maxBytes: multipartLimits.partArchive,
      },
      token,
      fetcher,
    );
    if (!fetched.ok) throw new Error('Multipart shard download rejected');
    await verifyPart(fetched.bytes, part, index);
    await verifyCurrent();
    await immutableWrite(
      backend,
      partKey(prefix, part),
      fetched.bytes,
      part.artifactDigest.slice(7),
      'application/zip',
    );
    await verifyCurrent();
    return { step: 'PART', ordinal: part.ordinal, artifactDigest: part.artifactDigest };
  }
  if (completeParts.length !== index.parts.length)
    throw new Error('Multipart ledger is incomplete');
  // Each prior checkpoint was generated only after independent verified ZIP
  // readback. The next provider planning phase must re-verify all stored bytes
  // in bounded steps; this marker certifies staging only, never live readiness.
  const summary = summarize(input.attemptId, index, request, bodySha256, zip.byteLength, bodyBytes);
  const complete = jsonBytes(summary);
  await verifyCurrent();
  await immutableWrite(
    backend,
    `${prefix}/complete.json`,
    complete,
    await hashBytes(complete),
    'application/json',
  );
  await verifyCurrent();
  return { step: 'COMPLETE', indexBodySha256: bodySha256, proofSha256: summary.proofSha256 };
}
