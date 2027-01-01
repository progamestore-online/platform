// Dormant metadata-only planning and provider intent ledger. No network
// provider effects, token storage, traffic changes, receipt or MCP wiring.
import { z } from 'zod';
import {
  multipartContentType,
  multipartLimits,
  openStagedMultipart,
} from './multipart-artifact.js';
import { multipartProviderHash } from './multipart-cloudflare-assets.js';
import type { MultipartStageIdentity } from './multipart-stage-ledger.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const providerHash = z.string().regex(/^[a-f0-9]{32}$/);
const ordinal = z.number().int().min(1).max(multipartLimits.parts);
const path = z
  .string()
  .regex(/^assets\/[A-Za-z0-9_./-]{1,240}$/)
  .refine((p) => multipartContentType(p) !== undefined);
const entry = z
  .strictObject({
    path,
    size: z.number().int().min(0).max(multipartLimits.file),
    sha256: hash,
    hash: providerHash,
    contentType: z.string(),
  })
  .refine((e) => multipartContentType(e.path) === e.contentType);
const planSchema = z.strictObject({
  ordinal,
  indexBodySha256: hash,
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  entries: z.array(entry).max(multipartLimits.filesPerPart),
});
type PartPlan = z.infer<typeof planSchema>;
type Asset = z.infer<typeof entry>;
const retainedPolicy = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({
    mode: z.literal('required'),
    files: z
      .array(
        z.strictObject({
          path,
          size: z.number().int().min(0).max(multipartLimits.file),
          sha256: hash,
        }),
      )
      .min(1)
      .max(multipartLimits.files),
  }),
]);
const digest = async (value: unknown) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))),
    ),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
export async function deriveMultipartProviderPart(
  input: Parameters<typeof openStagedMultipart>[0],
  partOrdinal: number,
): Promise<PartPlan> {
  const staged = await openStagedMultipart(input),
    part = staged.parts[ordinal.parse(partOrdinal) - 1];
  if (!part) throw new Error('Provider plan shard absent');
  const entries: Asset[] = [];
  // Exactly one selected shard, including modules so even module-only shards
  // receive a real ZIP readback. Bytes never leave the callback.
  await staged.walk(new Set(part.paths), async (file, bytes) => {
    if (file.path.startsWith('assets/'))
      entries.push({
        ...file,
        contentType: multipartContentType(file.path)!,
        hash: await multipartProviderHash(file.path, bytes),
      });
  });
  return planSchema.parse({
    ordinal: part.ordinal,
    indexBodySha256: staged.summary.indexBodySha256,
    artifactDigest: part.artifactDigest,
    entries,
  });
}
export async function buildMultipartProviderPlan(
  parts: readonly PartPlan[],
  staged: Awaited<ReturnType<typeof openStagedMultipart>>,
  retainedRaw: unknown,
) {
  const retained = retainedPolicy.parse(retainedRaw);
  if (parts.length !== staged.parts.length) throw new Error('Provider plan incomplete');
  const expected = new Map(
    staged.files.filter((f) => f.path.startsWith('assets/')).map((f) => [f.path, f]),
  );
  const byHash = new Map<string, Asset>(),
    byPath = new Map<string, Asset>();
  let total = 0;
  for (const [i, raw] of parts.entries()) {
    const part = planSchema.parse(raw),
      anchor = staged.parts[i];
    if (
      part.ordinal !== i + 1 ||
      part.artifactDigest !== anchor.artifactDigest ||
      part.indexBodySha256 !== staged.summary.indexBodySha256
    )
      throw new Error('Provider plan provenance drift');
    const paths = new Set(anchor.paths);
    let previous = '';
    for (const e of part.entries) {
      const f = expected.get(e.path);
      if (
        !f ||
        !paths.has(e.path) ||
        e.path <= previous ||
        byPath.has(e.path) ||
        f.size !== e.size ||
        f.sha256 !== e.sha256
      )
        throw new Error('Provider plan file mismatch');
      previous = e.path;
      byPath.set(e.path, e);
      total += e.size;
      const old = byHash.get(e.hash);
      if (
        old &&
        (old.sha256 !== e.sha256 || old.size !== e.size || old.contentType !== e.contentType)
      )
        throw new Error('Provider hash collision');
      if (!old) byHash.set(e.hash, e);
    }
  }
  if (byPath.size !== expected.size || !byPath.size || total > multipartLimits.totalExpanded)
    throw new Error('Provider plan inventory incomplete');
  if (retained.mode === 'required') {
    const seen = new Set<string>();
    for (const f of retained.files) {
      const actual = byPath.get(f.path);
      if (seen.has(f.path) || !actual || actual.size !== f.size || actual.sha256 !== f.sha256)
        throw new Error('Retained asset inventory mismatch');
      seen.add(f.path);
    }
  }
  const manifest = Object.fromEntries(
    [...byPath]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([p, e]) => [`/${p.slice(7)}`, { hash: e.hash, size: e.size }]),
  );
  // Full paths/digests and actual provider keys are all part of the checkpoint.
  const ordered = [...byPath.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  return {
    manifest,
    manifestSha256: await digest({ manifest, entries: ordered }),
    entries: ordered,
  };
}
export function validateMultipartProviderBuckets(entries: readonly Asset[], raw: unknown) {
  const buckets = z
    .array(z.array(providerHash).min(1).max(500))
    .max(multipartLimits.files)
    .parse(raw);
  const byHash = new Map(entries.map((e) => [e.hash, e])),
    seen = new Set<string>();
  for (const bucket of buckets) {
    let wire = 4096;
    for (const k of bucket) {
      const file = byHash.get(k);
      if (!file || seen.has(k)) throw new Error('Provider requested unknown or duplicate hash');
      seen.add(k);
      wire += Math.ceil(file.size / 3) * 4 + 512;
    }
    if (wire > 12 * 1024 * 1024) throw new Error('Provider bucket exceeds wire bound');
  }
  return buckets;
}
interface Storage {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
}
type Operation = 'SESSION' | 'BUCKET';
type Row = {
  identity: string;
  nextPart: number;
  partCount: number;
  manifestSha256: string | null;
  state: string;
  intentId: string | null;
  nextBucket: number;
  buckets: string | null;
  sessionDigest: string | null;
};
/** State mutations are called only by future internal trusted adapters. SQL
 * never contains session tokens. Intent before effect; missing outcome may not
 * be replayed, even after lease expiry. No automatic provider reconciliation.
 */
export class MultipartProviderLedger {
  private readonly storage: Storage;
  constructor(storage: Storage) {
    this.storage = storage;
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_provider_plan(attempt_id TEXT PRIMARY KEY,identity TEXT NOT NULL,next_part INTEGER NOT NULL,part_count INTEGER NOT NULL,manifest_sha256 TEXT,state TEXT NOT NULL,intent_id TEXT,next_bucket INTEGER NOT NULL,buckets TEXT,session_digest TEXT)`,
    );
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_provider_parts(attempt_id TEXT NOT NULL,ordinal INTEGER NOT NULL,plan TEXT NOT NULL,PRIMARY KEY(attempt_id,ordinal))`,
    );
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_provider_effects(attempt_id TEXT NOT NULL,intent_id TEXT NOT NULL,operation TEXT NOT NULL,ordinal INTEGER NOT NULL,outcome TEXT,PRIMARY KEY(attempt_id,intent_id))`,
    );
  }
  private fence(i: MultipartStageIdentity) {
    const rows = this.storage.sql
      .exec<{ identity: string; complete: number; count: number }>(
        `SELECT s.identity,s.complete,s.part_count AS count FROM multipart_stage_attempts s JOIN trusted_releases r ON r.attempt_id=s.attempt_id AND r.game_id=s.game_id JOIN creations c ON c.game_id=r.game_id JOIN games g ON g.id=c.game_id AND g.owner_id=c.owner_id WHERE s.attempt_id=? AND r.game_id=? AND c.owner_id=? AND c.repo_id=? AND c.owner_step IN ('done','already') AND r.phase='DEPLOYING' AND r.artifact_sha=? AND r.pending_evidence IS NULL AND r.lease_expires_at>unixepoch('now')`,
        i.attemptId,
        i.gameId,
        i.ownerId,
        i.repoId,
        i.sourceSha,
      )
      .toArray();
    if (rows.length !== 1 || rows[0].identity !== JSON.stringify(i) || rows[0].complete !== 1)
      throw new Error('Provider plan staging fence unavailable');
    return rows[0].count;
  }
  private row(i: MultipartStageIdentity) {
    const r = this.storage.sql
      .exec<Row>(
        `SELECT identity,next_part AS nextPart,part_count AS partCount,manifest_sha256 AS manifestSha256,state,intent_id AS intentId,next_bucket AS nextBucket,buckets,session_digest AS sessionDigest FROM multipart_provider_plan WHERE attempt_id=?`,
        i.attemptId,
      )
      .toArray()[0];
    if (!r || r.identity !== JSON.stringify(i))
      throw new Error('Provider plan identity unavailable');
    return r;
  }
  private recordPart(i: MultipartStageIdentity, raw: unknown) {
    const p = planSchema.parse(raw);
    return this.storage.transactionSync(() => {
      const count = this.fence(i);
      this.storage.sql.exec(
        `INSERT INTO multipart_provider_plan(attempt_id,identity,next_part,part_count,state,next_bucket) VALUES (?,?,1,?,'PLANNING',0) ON CONFLICT(attempt_id) DO NOTHING`,
        i.attemptId,
        JSON.stringify(i),
        count,
      );
      const row = this.row(i);
      if (
        row.state !== 'PLANNING' ||
        p.ordinal !== row.nextPart ||
        p.ordinal > count ||
        row.partCount !== count
      )
        throw new Error('Provider plan part out of order');
      const audit = this.storage.sql
        .exec<{ evidence: string }>(
          'SELECT evidence FROM multipart_stage_audit WHERE attempt_id=? AND revision IN (1,?) ORDER BY revision',
          i.attemptId,
          p.ordinal + 1,
        )
        .toArray()
        .map((x) => JSON.parse(x.evidence));
      if (
        audit.length !== 2 ||
        audit[0].step !== 'INDEX' ||
        audit[0].indexBodySha256 !== p.indexBodySha256 ||
        audit[1].step !== 'PART' ||
        audit[1].ordinal !== p.ordinal ||
        audit[1].artifactDigest !== p.artifactDigest
      )
        throw new Error('Provider plan durable shard mismatch');
      this.storage.sql.exec(
        'INSERT INTO multipart_provider_parts VALUES (?,?,?)',
        i.attemptId,
        p.ordinal,
        JSON.stringify(p),
      );
      const changed = this.storage.sql
        .exec(
          `UPDATE multipart_provider_plan SET next_part=next_part+1 WHERE attempt_id=? AND next_part=? AND state='PLANNING' RETURNING attempt_id`,
          i.attemptId,
          p.ordinal,
        )
        .toArray();
      if (changed.length !== 1) throw new Error('Provider plan checkpoint lost');
    });
  }
  private parts(i: MultipartStageIdentity) {
    this.fence(i);
    const row = this.row(i);
    if (row.nextPart !== row.partCount + 1) throw new Error('Provider plan incomplete');
    return this.storage.sql
      .exec<{ plan: string }>(
        'SELECT plan FROM multipart_provider_parts WHERE attempt_id=? ORDER BY ordinal',
        i.attemptId,
      )
      .toArray()
      .map((x) => planSchema.parse(JSON.parse(x.plan)));
  }
  private async anchor(
    i: MultipartStageIdentity,
    input: Parameters<typeof openStagedMultipart>[0],
  ) {
    this.fence(i);
    const staged = await openStagedMultipart(input),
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
      throw new Error('Provider plan staging identity drift');
    return staged;
  }
  async planNext(
    i: MultipartStageIdentity,
    input: Parameters<typeof openStagedMultipart>[0],
    assertAdmission: () => Promise<void>,
  ) {
    await assertAdmission();
    const staged = await this.anchor(i, input);
    const row = this.storage.sql
      .exec<{ nextPart: number; state: string }>(
        `SELECT next_part AS nextPart,state FROM multipart_provider_plan WHERE attempt_id=?`,
        i.attemptId,
      )
      .toArray()[0];
    const next = row?.nextPart ?? 1;
    if ((row && row.state !== 'PLANNING') || next > staged.parts.length)
      throw new Error('Provider plan has no next part');
    const actual = await deriveMultipartProviderPart(input, next);
    await assertAdmission();
    this.recordPart(i, actual);
    return {
      status: next === staged.parts.length ? 'PLAN_PARTS_COMPLETE' : 'CONTINUE',
      ordinal: next,
    } as const;
  }
  async seal(
    i: MultipartStageIdentity,
    input: Parameters<typeof openStagedMultipart>[0],
    retained: unknown,
    assertAdmission: () => Promise<void>,
  ) {
    await assertAdmission();
    const staged = await this.anchor(i, input);
    const plan = await buildMultipartProviderPlan(this.parts(i), staged, retained);
    await assertAdmission();
    const manifestSha256 = plan.manifestSha256;
    this.storage.transactionSync(() => {
      this.parts(i);
      const changed = this.storage.sql
        .exec(
          `UPDATE multipart_provider_plan SET manifest_sha256=?,state='PLAN_SEALED' WHERE attempt_id=? AND state='PLANNING' RETURNING attempt_id`,
          manifestSha256,
          i.attemptId,
        )
        .toArray();
      if (changed.length !== 1) throw new Error('Provider plan seal conflict');
    });
    return plan;
  }
  beginEffect(
    i: MultipartStageIdentity,
    manifestSha256: string,
    operation: Operation,
    ordinal: number,
  ) {
    return this.storage.transactionSync(() => {
      this.fence(i);
      const row = this.row(i);
      if (
        row.manifestSha256 !== manifestSha256 ||
        row.intentId ||
        !(
          (operation === 'SESSION' && ordinal === 0 && row.state === 'PLAN_SEALED') ||
          (operation === 'BUCKET' &&
            row.state === 'SESSION_VERIFIED' &&
            ordinal === row.nextBucket &&
            row.buckets !== null &&
            ordinal < JSON.parse(row.buckets).length)
        )
      )
        throw new Error('Provider effect intent conflict');
      const intentId = crypto.randomUUID();
      this.storage.sql.exec(
        'INSERT INTO multipart_provider_effects VALUES (?,?,?,?,NULL)',
        i.attemptId,
        intentId,
        operation,
        ordinal,
      );
      this.storage.sql.exec(
        `UPDATE multipart_provider_plan SET intent_id=?,state='EFFECT_INTENT' WHERE attempt_id=?`,
        intentId,
        i.attemptId,
      );
      return intentId;
    });
  }
  // No method to confirm an actual effect exists until the authorized secure
  // session credential custody and provider response adapter are implemented.
  // Uncertain external outcomes are never auto-resubmitted or made ready.
  markUncertain(i: MultipartStageIdentity, intentId: string) {
    return this.storage.transactionSync(() => {
      const row = this.row(i);
      if (row.state !== 'EFFECT_INTENT' || row.intentId !== intentId)
        throw new Error('Provider intent mismatch');
      this.storage.sql.exec(
        `UPDATE multipart_provider_plan SET state='RECOVERY_REQUIRED' WHERE attempt_id=?`,
        i.attemptId,
      );
      this.storage.sql.exec(
        `UPDATE multipart_provider_effects SET outcome='UNCERTAIN' WHERE attempt_id=? AND intent_id=? AND outcome IS NULL`,
        i.attemptId,
        intentId,
      );
      return { status: 'RECOVERY_REQUIRED' } as const;
    });
  }
}
