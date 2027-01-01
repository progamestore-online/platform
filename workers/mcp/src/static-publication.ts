// Dormant private storage phase, NOT an admission or authentication boundary.
// Only a future trusted publisher holding the per-game release fence may call
// this after authenticating the exact registered STATIC build and artifact.
// No routes, credentials, receipt writes, provider operations, or deletion.
import { z } from 'zod';
import {
  type StaticActivePointer,
  type StaticAssetEntry,
  type StaticReleaseManifest,
  staticAssetKey,
  staticHash,
  staticHex,
  staticManifestKey,
  staticManifestMaxBytes,
  staticManifestSchema,
  staticPointerKey,
  staticPointerMaxBytes,
  staticPointerSchema,
} from './static-host-contract.js';

const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const etag = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const priorSchema = z.strictObject({
  etag,
  sha256,
  pointer: staticPointerSchema,
});
const verifiedSchema = z.strictObject({
  manifest: staticManifestSchema,
  repository: z.string().regex(/^progamestore-online\/[a-z][a-z0-9-]{0,46}[a-z0-9]$/),
  runId: positiveId,
  artifactId: positiveId,
  proofSha256: sha256,
  // This exact snapshot must come from trusted release state / fenced prior
  // observation, never a client-supplied ETag, pointer, or rollback choice.
  previous: priorSchema.nullable(),
});

export type StaticPriorPointer = z.infer<typeof priorSchema>;
export type VerifiedStaticPublication = z.infer<typeof verifiedSchema>;

// Future adapter must authenticate archive provenance, ensure STATIC only
// (zero worker modules/bindings), validate complete manifest + generation URLs,
// and enforce the byte bound before allocation/read. One file at a time; no
// zip, accumulated file map, or R2 evidence bucket enters this phase.
export interface StaticAssetAccessor {
  readVerifiedAsset(entry: Readonly<StaticAssetEntry>): Promise<Uint8Array>;
}

export interface StaticPublicationContext {
  bucket: Pick<R2Bucket, 'get' | 'put'>;
  assets: StaticAssetAccessor;
  // Required: trusted caller must hold the same game/owner/repo/source/build
  // release lease throughout this operation, including recovery, and reject
  // stale source, stale ownership, stale prior receipt, rollback, or changed
  // admission. This callback rechecks that fence at write/activation boundaries.
  // A caller-provided boolean is NOT itself proof of authorization.
  assertCurrentAdmission(admission: Readonly<VerifiedStaticPublication>): Promise<void>;
}

export interface StaticPublicationEvidence {
  gameId: string;
  ownerId: string;
  repoId: number;
  repository: string;
  sourceSha: string;
  runId: number;
  artifactId: number;
  artifactDigest: string;
  proofSha256: string;
  manifestSha256: string;
  pointerSha256: string;
  pointerEtag: string;
}

export type StaticPublicationResult =
  | { status: 'verified'; evidence: StaticPublicationEvidence }
  | { status: 'conflict' }
  | { status: 'activation-uncertain' };

// Schema parsing snapshots the inputs. Freeze nested records before sharing
// them with the trusted admission adapter across asynchronous boundaries.
function freezeRecord<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) freezeRecord(child);
    Object.freeze(value);
  }
  return value;
}

function bytes(value: string): ArrayBuffer {
  return new TextEncoder().encode(value).buffer as ArrayBuffer;
}

function jsonBytes(value: unknown): ArrayBuffer {
  return bytes(JSON.stringify(value));
}

function matches(object: R2Object, key: string, size: number, digest: string): boolean {
  const checksum = object.checksums?.sha256;
  return (
    object.key === key &&
    object.size === size &&
    checksum instanceof ArrayBuffer &&
    staticHex(checksum) === digest
  );
}

type Bucket = StaticPublicationContext['bucket'];

async function readExact(
  bucket: Bucket,
  key: string,
  size: number,
  digest: string,
): Promise<ArrayBuffer | null> {
  const object = await bucket.get(key);
  if (!object) return null;
  if (!matches(object, key, size, digest)) throw new Error('Immutable static object mismatch');
  const actual = await object.arrayBuffer();
  if (actual.byteLength !== size || (await staticHash(actual)) !== digest)
    throw new Error('Immutable static bytes mismatch');
  return actual;
}

async function createImmutable(
  bucket: Bucket,
  key: string,
  content: ArrayBuffer,
  digest: string,
): Promise<void> {
  // Create only, never overwrite even after a failed response. Independently
  // read the exact bytes whether the conditional put won or another writer did.
  try {
    await bucket.put(key, content, {
      onlyIf: { etagDoesNotMatch: '*' },
      sha256: digest,
    });
  } catch {
    // A lost response may still mean the immutable object was stored.
  }
  if (!(await readExact(bucket, key, content.byteLength, digest)))
    throw new Error('Immutable static object missing');
}

async function observePointer(bucket: Bucket, id: string): Promise<StaticPriorPointer | null> {
  const key = staticPointerKey(id);
  const object = await bucket.get(key);
  if (!object) return null;
  if (
    object.key !== key ||
    !Number.isSafeInteger(object.size) ||
    object.size < 1 ||
    object.size > staticPointerMaxBytes ||
    !etag.safeParse(object.etag).success
  )
    throw new Error('Invalid static pointer');
  const content = await object.arrayBuffer();
  const digest = await staticHash(content);
  if (content.byteLength !== object.size || !matches(object, key, object.size, digest))
    throw new Error('Invalid static pointer bytes');
  const pointer = staticPointerSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)),
  );
  if (pointer.gameId !== id) throw new Error('Static pointer game mismatch');
  return { etag: object.etag, sha256: digest, pointer };
}

function assertIdentity(manifest: StaticReleaseManifest, pointer: StaticActivePointer): void {
  if (
    pointer.gameId !== manifest.gameId ||
    pointer.repoId !== manifest.repoId ||
    pointer.ownerId !== manifest.ownerId
  )
    throw new Error('Static pointer owner/repository mismatch');
}

function samePrior(a: StaticPriorPointer | null, b: StaticPriorPointer | null): boolean {
  return a === null || b === null
    ? a === b
    : a.etag === b.etag &&
        a.sha256 === b.sha256 &&
        JSON.stringify(a.pointer) === JSON.stringify(b.pointer);
}

async function verifyRetained(bucket: Bucket, pointer: StaticActivePointer): Promise<void> {
  for (const revision of [pointer.active, ...pointer.retained]) {
    const key = staticManifestKey(pointer.gameId, revision.sha);
    const object = await bucket.get(key);
    if (
      !object ||
      object.size < 1 ||
      object.size > staticManifestMaxBytes ||
      !Number.isSafeInteger(object.size) ||
      !matches(object, key, object.size, revision.manifestSha256)
    )
      throw new Error('Missing or invalid prior static revision');
    const content = await object.arrayBuffer();
    if (
      content.byteLength !== object.size ||
      (await staticHash(content)) !== revision.manifestSha256
    )
      throw new Error('Invalid prior static manifest bytes');
    const manifest = staticManifestSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)),
    );
    assertIdentity(manifest, pointer);
    if (manifest.sourceSha !== revision.sha) throw new Error('Invalid prior revision source');
    const marker = manifest.assets.find((asset) => asset.path === 'pgs-build-id.txt');
    if (marker?.sha256 !== (await staticHash(bytes(`${revision.sha}\n`))))
      throw new Error('Invalid prior revision marker');
  }
}

// Pure internal transition: reviewed assets -> private immutable objects ->
// exact conditional pointer activation -> independently read-back evidence.
// The caller's trusted lease must exclude stale transitions across this
// asynchronous operation. R2 CAS protects the pointer itself, not registry
// ownership or GitHub main, which are independent authorities.
export async function stageAndActivateStaticPublication(
  input: VerifiedStaticPublication,
  context: StaticPublicationContext,
): Promise<StaticPublicationResult> {
  const admission = freezeRecord(verifiedSchema.parse(input));
  const { manifest, previous } = admission;
  const { gameId, sourceSha } = manifest;
  if (admission.repository !== `progamestore-online/${gameId}`)
    throw new Error('Static release repository mismatch');
  const pointerKey = staticPointerKey(gameId);
  const manifestKey = staticManifestKey(gameId, sourceSha);
  const marker = manifest.assets.find((entry) => entry.path === 'pgs-build-id.txt');
  const proof = manifest.assets.find((entry) => entry.path === 'pgs-release-proof.json');
  if (
    marker?.sha256 !== (await staticHash(bytes(`${sourceSha}\n`))) ||
    proof?.sha256 !== admission.proofSha256
  )
    throw new Error('Static build marker or proof mismatch');

  if (previous) {
    assertIdentity(manifest, previous.pointer);
    if ([previous.pointer.active, ...previous.pointer.retained].some((r) => r.sha === sourceSha))
      throw new Error('Static rollback or duplicate activation denied');
  }
  const manifestBytes = jsonBytes(manifest);
  if (manifestBytes.byteLength > staticManifestMaxBytes)
    throw new Error('Static manifest too large');
  const manifestSha256 = await staticHash(manifestBytes);
  const next = staticPointerSchema.parse({
    schema: 1,
    hostingMode: 'static-r2',
    gameId,
    ownerId: manifest.ownerId,
    repoId: manifest.repoId,
    active: { sha: sourceSha, manifestSha256 },
    retained: previous ? [previous.pointer.active, ...previous.pointer.retained].slice(0, 4) : [],
  });
  const pointerBytes = jsonBytes(next);
  if (pointerBytes.byteLength > staticPointerMaxBytes) throw new Error('Static pointer too large');
  const pointerSha256 = await staticHash(pointerBytes);
  const exactNext = (actual: StaticPriorPointer | null): actual is StaticPriorPointer =>
    actual !== null &&
    actual.sha256 === pointerSha256 &&
    JSON.stringify(actual.pointer) === JSON.stringify(next);

  await context.assertCurrentAdmission(admission);
  const initial = await observePointer(context.bucket, gameId);
  if (initial) assertIdentity(manifest, initial.pointer);
  if (!samePrior(initial, previous) && !exactNext(initial)) return { status: 'conflict' };
  if (previous) await verifyRetained(context.bucket, previous.pointer);

  for (const entry of manifest.assets) {
    const content = await context.assets.readVerifiedAsset(Object.freeze({ ...entry }));
    if (!(content instanceof Uint8Array) || content.byteLength !== entry.size)
      throw new Error('Static asset length mismatch');
    // Copy only this bounded file's exact view so asynchronous caller mutation
    // cannot change the content between digest verification and provider put.
    const file = new Uint8Array(content).buffer as ArrayBuffer;
    if ((await staticHash(file)) !== entry.sha256) throw new Error('Static asset digest mismatch');
    await context.assertCurrentAdmission(admission);
    await createImmutable(
      context.bucket,
      staticAssetKey(gameId, sourceSha, entry.path),
      file,
      entry.sha256,
    );
  }
  await context.assertCurrentAdmission(admission);
  await createImmutable(context.bucket, manifestKey, manifestBytes, manifestSha256);

  // Do not blindly write if the earlier pointer was superseded while staging.
  await context.assertCurrentAdmission(admission);
  const ready = await observePointer(context.bucket, gameId);
  if (!exactNext(ready) && !samePrior(ready, previous)) return { status: 'conflict' };
  let definiteConditionalConflict = false;
  if (!exactNext(ready)) {
    await context.assertCurrentAdmission(admission);
    // Conditional semantics: exact observed previous ETag or absent only.
    // No unconditioned write, no retries with a changed precondition.
    try {
      definiteConditionalConflict =
        (await context.bucket.put(pointerKey, pointerBytes, {
          onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: '*' },
          sha256: pointerSha256,
        })) === null;
    } catch {
      // Unknown whether the activation occurred; always reconcile below.
    }
  }
  try {
    const observed = await observePointer(context.bucket, gameId);
    if (!exactNext(observed))
      return { status: definiteConditionalConflict ? 'conflict' : 'activation-uncertain' };
    await context.assertCurrentAdmission(admission);
    // Recheck after the admission await to detect supersession before issuing
    // evidence. Evidence is an exact observation, not a durable live receipt.
    const confirmed = await observePointer(context.bucket, gameId);
    if (!exactNext(confirmed) || !samePrior(observed, confirmed))
      return { status: 'activation-uncertain' };
    return {
      status: 'verified',
      evidence: {
        gameId,
        ownerId: manifest.ownerId,
        repoId: manifest.repoId,
        repository: admission.repository,
        sourceSha,
        runId: admission.runId,
        artifactId: admission.artifactId,
        artifactDigest: manifest.artifactDigest,
        proofSha256: admission.proofSha256,
        manifestSha256,
        pointerSha256,
        pointerEtag: confirmed.etag,
      },
    };
  } catch {
    return { status: 'activation-uncertain' };
  }
}
