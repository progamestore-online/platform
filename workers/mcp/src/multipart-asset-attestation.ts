// Dormant independent staged-byte attestation for a future platform-owned
// immutable content-addressed asset service. NOT a Cloudflare Worker version
// asset proof, and NOT a host or activation pointer. No live binding or route.
import { z } from 'zod';
import {
  multipartContentType,
  multipartLimits,
  openStagedMultipart,
} from './multipart-artifact.js';
import { multipartRetainedPolicyDigest } from './multipart-provider-plan.js';
import type { MultipartStageIdentity } from './multipart-stage-ledger.js';

const MiB = 1024 * 1024;
const limits = Object.freeze({ filesPerStep: 32, bytesPerStep: 8 * MiB, manifestBytes: 4 * MiB });
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const slug = z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
const identitySchema = z.strictObject({
  attemptId: z.string().uuid(),
  gameId: slug,
  ownerId: z.string().min(1).max(256),
  repoId: id,
  sourceSha: sha,
  runId: id,
  indexArtifactId: id,
  indexArtifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  registrationSha256: sha256,
  baselineSha256: sha256,
});
const path = z
  .string()
  .regex(/^assets\/[A-Za-z0-9_./-]{1,240}$/)
  .refine((p) => multipartContentType(p) !== undefined);
const entry = z
  .strictObject({
    path,
    size: z.number().int().min(0).max(multipartLimits.file),
    sha256,
    contentType: z.string(),
  })
  .refine((f) => multipartContentType(f.path) === f.contentType);
type Asset = z.infer<typeof entry>;
const manifestSchema = z.strictObject({
  format: z.literal('pgs-multipart-cas-v1'),
  identity: identitySchema,
  indexBodySha256: sha256,
  proofSha256: sha256,
  retainedSha256: sha256,
  assets: z.array(entry).min(2).max(multipartLimits.files),
});
const receiptSchema = z.strictObject({
  format: z.literal('pgs-multipart-staged-attestation-v1'),
  identity: identitySchema,
  manifestSha256: sha256,
  indexBodySha256: sha256,
  proofSha256: sha256,
  retainedSha256: sha256,
  assetCount: z.number().int().min(2).max(multipartLimits.files),
  totalBytes: z.number().int().min(1).max(multipartLimits.totalExpanded),
  batchCount: z.number().int().positive().max(multipartLimits.files),
  checkpointSha256: sha256,
});
export type MultipartAssetAttestation = z.infer<typeof receiptSchema>;
const utf8 = new TextEncoder();
const bytes = (v: unknown) => utf8.encode(JSON.stringify(v));
const hash = async (v: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(v))), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
const keyPrefix = (i: MultipartStageIdentity) =>
  `multipart-cas/v1/${i.gameId}/${i.repoId}/${i.attemptId}`;
const blobKey = (i: MultipartStageIdentity, digest: string) =>
  `${keyPrefix(i)}/asset/${sha256.parse(digest)}`;
const manifestKey = (i: MultipartStageIdentity, digest: string) =>
  `${keyPrefix(i)}/manifest/${sha256.parse(digest)}.json`;
const keyPattern =
  /^multipart-cas\/v1\/[a-z][a-z0-9-]{0,46}[a-z0-9]\/[1-9][0-9]*\/[a-f0-9-]{36}\/(?:asset\/[a-f0-9]{64}|manifest\/[a-f0-9]{64}\.json)$/;
export interface ImmutableAssetStore {
  create(key: string, body: Uint8Array, digest: string): Promise<void>;
  read(key: string, maxBytes: number): Promise<Uint8Array | null>;
}
/** Dedicated private R2 bucket, not an existing game/public route. Raw bytes
 * are octet-stream; exact MIME is attested by manifest, not storage metadata. */
export class R2ImmutableAssetStore implements ImmutableAssetStore {
  private readonly bucket: R2Bucket;
  constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }
  async create(key: string, body: Uint8Array, digest: string) {
    if (
      !keyPattern.test(key) ||
      sha256.parse(digest) !== (await hash(body)) ||
      !(key.endsWith(`/${digest}`) || key.endsWith(`/${digest}.json`)) ||
      body.length > (key.includes('/manifest/') ? limits.manifestBytes : multipartLimits.file)
    )
      throw new Error('Immutable object rejected');
    await this.bucket.put(key, body, {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
      sha256: digest,
      httpMetadata: { contentType: 'application/octet-stream' },
    });
  }
  async read(key: string, maxBytes: number) {
    if (
      !keyPattern.test(key) ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      maxBytes > multipartLimits.file
    )
      throw new Error('Immutable read rejected');
    const object = await this.bucket.get(key);
    if (!object) return null;
    if (object.key !== key || object.size < 0 || object.size > maxBytes)
      throw new Error('Immutable object size mismatch');
    const reader = object.body.getReader(),
      chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const x = await reader.read();
        if (x.done) break;
        length += x.value.length;
        if (length > maxBytes || length > object.size) {
          await reader.cancel();
          throw new Error('Immutable object read overflow');
        }
        chunks.push(x.value);
      }
    } finally {
      reader.releaseLock();
    }
    if (length !== object.size) throw new Error('Immutable object truncated');
    const all = new Uint8Array(length);
    let off = 0;
    for (const chunk of chunks) {
      all.set(chunk, off);
      off += chunk.length;
    }
    return all;
  }
}
async function readExact(store: ImmutableAssetStore, key: string, size: number, expected: string) {
  const v = await store.read(key, size);
  if (!v || v.length !== size || (await hash(v)) !== expected)
    throw new Error('Immutable object independently verified bytes mismatch');
  return v;
}
async function createAndVerify(
  store: ImmutableAssetStore,
  key: string,
  v: Uint8Array,
  expected: string,
) {
  if ((await hash(v)) !== expected) throw new Error('Staged asset bytes mismatch');
  await store.create(key, v, expected);
  await readExact(store, key, v.length, expected);
}
type StagedInput = Parameters<typeof openStagedMultipart>[0];
interface Batch {
  partOrdinal: number;
  ordinal: number;
  files: Asset[];
  sha256: string;
}
const retainedSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({
    mode: z.literal('required'),
    files: z
      .array(
        z.strictObject({ path, size: z.number().int().min(0).max(multipartLimits.file), sha256 }),
      )
      .min(1)
      .max(multipartLimits.files),
  }),
]);
async function makePlan(
  raw: MultipartStageIdentity,
  input: StagedInput,
  retainedRaw: unknown,
  approvedRetainedSha256: string,
) {
  const i = identitySchema.parse(raw),
    staged = await openStagedMultipart(input),
    s = staged.summary;
  if (
    s.attemptId !== i.attemptId ||
    s.repo !== `progamestore-online/${i.gameId}` ||
    s.repoId !== i.repoId ||
    s.sourceSha !== i.sourceSha ||
    s.runId !== i.runId ||
    s.indexArtifactId !== i.indexArtifactId ||
    s.indexArtifactDigest !== i.indexArtifactDigest
  )
    throw new Error('Attestation source identity mismatch');
  const assets = staged.files
    .filter((f) => f.path.startsWith('assets/'))
    .map((f) => entry.parse({ ...f, contentType: multipartContentType(f.path) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const byPath = new Map(assets.map((f) => [f.path, f])),
    totalBytes = assets.reduce((n, f) => n + f.size, 0);
  if (
    byPath.size !== assets.length ||
    totalBytes > multipartLimits.totalExpanded ||
    !byPath.has('assets/pgs-build-id.txt') ||
    byPath.get('assets/pgs-release-proof.json')?.sha256 !== s.proofSha256
  )
    throw new Error('Attestation manifest incomplete');
  const retained = retainedSchema.parse(retainedRaw),
    retainedSha256 = await multipartRetainedPolicyDigest(retained);
  if (retainedSha256 !== sha256.parse(approvedRetainedSha256))
    throw new Error('Operator retained inventory digest mismatch');
  if (retained.mode === 'required')
    for (const f of retained.files) {
      const actual = byPath.get(f.path);
      if (!actual || actual.size !== f.size || actual.sha256 !== f.sha256)
        throw new Error('Required retained asset absent or mismatched');
    }
  const manifest = manifestSchema.parse({
      format: 'pgs-multipart-cas-v1',
      identity: i,
      indexBodySha256: s.indexBodySha256,
      proofSha256: s.proofSha256,
      retainedSha256,
      assets,
    }),
    manifestBytes = bytes(manifest);
  if (manifestBytes.length > limits.manifestBytes)
    throw new Error('Attestation manifest too large');
  const manifestSha256 = await hash(manifestBytes);
  const batches: Batch[] = [];
  for (const part of staged.parts) {
    let files: Asset[] = [],
      size = 0;
    const flush = async () => {
      if (!files.length) return;
      const ordinal = batches.length + 1;
      const proof = await hash(
        bytes([
          'pgs-cas-batch-v1',
          manifestSha256,
          ordinal,
          part.ordinal,
          files.map((f) => [f.path, f.size, f.sha256, f.contentType]),
        ]),
      );
      batches.push({ partOrdinal: part.ordinal, ordinal, files, sha256: proof });
      files = [];
      size = 0;
    };
    for (const p of part.paths) {
      const f = byPath.get(p);
      if (!f) continue;
      if (files.length >= limits.filesPerStep || size + f.size > limits.bytesPerStep) await flush();
      files.push(f);
      size += f.size;
    }
    await flush();
  }
  if (!batches.length || batches.reduce((n, b) => n + b.files.length, 0) !== assets.length)
    throw new Error('Attestation batch inventory mismatch');
  return { i, staged, manifest, manifestBytes, manifestSha256, batches, totalBytes };
}
interface Storage {
  sql: SqlStorage;
  transactionSync<T>(callback: () => T): T;
}
type Row = {
  identity: string;
  manifestSha256: string;
  nextBatch: number;
  batchCount: number;
  attestation: string | null;
};
/** Durable CAS is in the same owner/release-fence DO. No pointer or published
 * receipt is written. R2 checkpoint claims alone never count as proof. */
export class MultipartAssetAttestationLedger {
  private readonly storage: Storage;
  constructor(storage: Storage) {
    this.storage = storage;
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_asset_attestation(attempt_id TEXT PRIMARY KEY,identity TEXT NOT NULL,manifest_sha256 TEXT NOT NULL,next_batch INTEGER NOT NULL,batch_count INTEGER NOT NULL,attestation TEXT)`,
    );
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_asset_attestation_batches(attempt_id TEXT NOT NULL,ordinal INTEGER NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(attempt_id,ordinal))`,
    );
  }
  private fence(i: MultipartStageIdentity) {
    const rows = this.storage.sql
      .exec<{ identity: string; complete: number }>(
        `SELECT s.identity,s.complete FROM multipart_stage_attempts s JOIN trusted_releases r ON r.attempt_id=s.attempt_id AND r.game_id=s.game_id JOIN creations c ON c.game_id=r.game_id JOIN games g ON g.id=c.game_id AND g.owner_id=c.owner_id WHERE s.attempt_id=? AND r.game_id=? AND c.owner_id=? AND c.repo_id=? AND c.owner_step IN ('done','already') AND r.phase='DEPLOYING' AND r.artifact_sha=? AND r.pending_evidence IS NULL AND r.lease_expires_at>unixepoch('now')`,
        i.attemptId,
        i.gameId,
        i.ownerId,
        i.repoId,
        i.sourceSha,
      )
      .toArray();
    if (rows.length !== 1 || rows[0].identity !== JSON.stringify(i) || rows[0].complete !== 1)
      throw new Error('Attestation release fence unavailable');
  }
  private row(i: MultipartStageIdentity, planSha256: string) {
    const r = this.storage.sql
      .exec<Row>(
        `SELECT identity,manifest_sha256 AS manifestSha256,next_batch AS nextBatch,batch_count AS batchCount,attestation FROM multipart_asset_attestation WHERE attempt_id=?`,
        i.attemptId,
      )
      .toArray()[0];
    if (r && (r.identity !== JSON.stringify(i) || r.manifestSha256 !== planSha256))
      throw new Error('Attestation identity collision');
    return r;
  }
  async attestNext(
    raw: MultipartStageIdentity,
    input: StagedInput,
    retained: unknown,
    approvedRetainedSha256: string,
    store: ImmutableAssetStore,
    assertAdmission: () => Promise<void>,
  ) {
    await assertAdmission();
    this.fence(identitySchema.parse(raw));
    const plan = await makePlan(raw, input, retained, approvedRetainedSha256),
      i = plan.i;
    const next = this.storage.transactionSync(() => {
      this.fence(i);
      this.storage.sql.exec(
        `INSERT INTO multipart_asset_attestation(attempt_id,identity,manifest_sha256,next_batch,batch_count) VALUES (?,?,?,1,?) ON CONFLICT(attempt_id) DO NOTHING`,
        i.attemptId,
        JSON.stringify(i),
        plan.manifestSha256,
        plan.batches.length,
      );
      const row = this.row(i, plan.manifestSha256);
      if (
        !row ||
        row.batchCount !== plan.batches.length ||
        row.attestation ||
        row.nextBatch > row.batchCount
      )
        throw new Error('Attestation has no next batch');
      return row.nextBatch;
    });
    const batch = plan.batches[next - 1],
      expected = new Map(batch.files.map((f) => [f.path, f]));
    let count = 0;
    await plan.staged.walk(new Set(expected.keys()), async (file, v) => {
      const f = expected.get(file.path);
      if (!f || f.size !== v.length || f.sha256 !== file.sha256)
        throw new Error('Attestation staged bytes drift');
      await createAndVerify(store, blobKey(i, f.sha256), v, f.sha256);
      count++;
    });
    if (count !== batch.files.length) throw new Error('Attestation batch missing bytes');
    await assertAdmission();
    this.storage.transactionSync(() => {
      this.fence(i);
      const row = this.row(i, plan.manifestSha256);
      if (!row || row.nextBatch !== next || row.attestation)
        throw new Error('Attestation batch CAS conflict');
      this.storage.sql.exec(
        'INSERT INTO multipart_asset_attestation_batches VALUES (?,?,?)',
        i.attemptId,
        next,
        batch.sha256,
      );
      const changed = this.storage.sql
        .exec(
          `UPDATE multipart_asset_attestation SET next_batch=next_batch+1 WHERE attempt_id=? AND next_batch=? AND attestation IS NULL RETURNING attempt_id`,
          i.attemptId,
          next,
        )
        .toArray();
      if (changed.length !== 1) throw new Error('Attestation checkpoint lost');
    });
    return {
      status: next === plan.batches.length ? 'BATCHES_VERIFIED' : 'CONTINUE',
      ordinal: next,
    } as const;
  }
  private allCheckpoints(plan: Awaited<ReturnType<typeof makePlan>>) {
    this.fence(plan.i);
    const row = this.row(plan.i, plan.manifestSha256);
    if (!row || row.nextBatch !== plan.batches.length + 1 || row.attestation)
      throw new Error('Attestation batches incomplete');
    const checks = this.storage.sql
      .exec<{ ordinal: number; sha256: string }>(
        'SELECT ordinal,sha256 FROM multipart_asset_attestation_batches WHERE attempt_id=? ORDER BY ordinal',
        plan.i.attemptId,
      )
      .toArray();
    if (
      checks.length !== plan.batches.length ||
      checks.some((c, i) => c.ordinal !== i + 1 || c.sha256 !== plan.batches[i].sha256)
    )
      throw new Error('Attestation checkpoint mismatch');
    return checks;
  }
  async seal(
    raw: MultipartStageIdentity,
    input: StagedInput,
    retained: unknown,
    approvedRetainedSha256: string,
    store: ImmutableAssetStore,
    assertAdmission: () => Promise<void>,
  ): Promise<MultipartAssetAttestation> {
    await assertAdmission();
    this.fence(identitySchema.parse(raw));
    const plan = await makePlan(raw, input, retained, approvedRetainedSha256),
      checks = this.allCheckpoints(plan);
    const receipt = receiptSchema.parse({
      format: 'pgs-multipart-staged-attestation-v1',
      identity: plan.i,
      manifestSha256: plan.manifestSha256,
      indexBodySha256: plan.manifest.indexBodySha256,
      proofSha256: plan.manifest.proofSha256,
      retainedSha256: plan.manifest.retainedSha256,
      assetCount: plan.manifest.assets.length,
      totalBytes: plan.totalBytes,
      batchCount: plan.batches.length,
      checkpointSha256: await hash(bytes(['pgs-cas-attestation-v1', checks])),
    });
    await createAndVerify(
      store,
      manifestKey(plan.i, plan.manifestSha256),
      plan.manifestBytes,
      plan.manifestSha256,
    );
    await assertAdmission();
    this.storage.transactionSync(() => {
      this.allCheckpoints(plan);
      const changed = this.storage.sql
        .exec(
          `UPDATE multipart_asset_attestation SET attestation=? WHERE attempt_id=? AND manifest_sha256=? AND attestation IS NULL RETURNING attempt_id`,
          JSON.stringify(receipt),
          plan.i.attemptId,
          plan.manifestSha256,
        )
        .toArray();
      if (changed.length !== 1) throw new Error('Attestation seal CAS lost');
    });
    return receipt;
  }
  /** Exact sealed receipt comes only from same-DO durable checkpoint, not R2 or
   * public request. This returns private verified bytes, not a serving route. */
  async readVerifiedAsset(
    raw: MultipartStageIdentity,
    manifestSha256: string,
    assetPath: string,
    store: ImmutableAssetStore,
    assertReadAdmission: (
      expected: Readonly<{
        gameId: string;
        ownerId: string;
        repoId: number;
        sourceSha: string;
        attemptId: string;
        manifestSha256: string;
        assetPath: string;
      }>,
    ) => Promise<void>,
  ) {
    const i = identitySchema.parse(raw),
      asset = path.parse(assetPath);
    const expected = Object.freeze({
      gameId: i.gameId,
      ownerId: i.ownerId,
      repoId: i.repoId,
      sourceSha: i.sourceSha,
      attemptId: i.attemptId,
      manifestSha256: sha256.parse(manifestSha256),
      assetPath: asset,
    });
    // The future serving adapter must authorize this exact tenant/repository/
    // version selector from the active registry, never choose it from a URL.
    await assertReadAdmission(expected);
    const row = this.row(i, expected.manifestSha256);
    if (!row?.attestation) throw new Error('Attestation receipt unavailable');
    const receipt = receiptSchema.parse(JSON.parse(row.attestation));
    if (
      JSON.stringify(receipt.identity) !== JSON.stringify(i) ||
      receipt.manifestSha256 !== manifestSha256
    )
      throw new Error('Attestation sealed identity mismatch');
    const data = await store.read(manifestKey(i, manifestSha256), limits.manifestBytes);
    if (!data || (await hash(data)) !== receipt.manifestSha256)
      throw new Error('Attestation manifest readback mismatch');
    const manifest = manifestSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)),
    );
    if (
      JSON.stringify(manifest.identity) !== JSON.stringify(i) ||
      manifest.retainedSha256 !== receipt.retainedSha256 ||
      manifest.proofSha256 !== receipt.proofSha256 ||
      manifest.indexBodySha256 !== receipt.indexBodySha256 ||
      manifest.assets.length !== receipt.assetCount ||
      manifest.assets.reduce((n, f) => n + f.size, 0) !== receipt.totalBytes
    )
      throw new Error('Attestation manifest identity drift');
    const entry = manifest.assets.find((x) => x.path === expected.assetPath);
    if (!entry) throw new Error('Asset absent from immutable manifest');
    const body = await readExact(store, blobKey(i, entry.sha256), entry.size, entry.sha256);
    await assertReadAdmission(expected);
    return { body, contentType: entry.contentType, sha256: entry.sha256 };
  }
}
