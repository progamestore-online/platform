// Dormant metadata-only planning and provider intent ledger. No network
// provider effects, token storage, traffic changes, receipt or MCP wiring.
import { z } from 'zod';
import {
  multipartContentType,
  multipartLimits,
  openStagedMultipart,
} from './multipart-artifact.js';
import { multipartProviderHash } from './multipart-cloudflare-assets.js';
import type {
  CredentialContext,
  CredentialEnvelope,
  MultipartSessionCustody,
} from './multipart-session-custody.js';
import type { MultipartStageIdentity } from './multipart-stage-ledger.js';
import {
  buildDormantVersionForm,
  deriveMultipartVersionPlan,
  type StagedInput,
  type VersionReadContext,
  verifyDormantUploadedVersion,
  versionDigest,
  versionPlanSchema,
} from './multipart-version.js';
import { loadRegistrations, type TrustedRegistrationConfig } from './trusted-publisher.js';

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
export async function multipartRetainedPolicyDigest(raw: unknown) {
  const retained = retainedPolicy.parse(raw);
  if (retained.mode === 'required') {
    retained.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (new Set(retained.files.map((f) => f.path)).size !== retained.files.length)
      throw new Error('Retained policy duplicate path');
  }
  return digest(retained);
}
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
  const retainedSha256 = await multipartRetainedPolicyDigest(retained);
  return {
    manifest,
    manifestSha256: await digest({ manifest, entries: ordered, retainedSha256 }),
    retainedSha256,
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
type Operation = 'SESSION' | 'BUCKET' | 'VERSION';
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
  retainedSha256: string | null;
  bucketsSha256: string | null;
  uploadEnvelope: string | null;
  completionEnvelope: string | null;
  expiresAt: number | null;
  versionPlan: string | null;
  candidateVersionId: string | null;
  versionEvidence: string | null;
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
    // Dormant predecessor may exist in an isolated test DB. Existing sealed
    // rows lacking a retained digest cannot be used or silently migrated.
    const columns = new Set(
      storage.sql
        .exec<{ name: string }>('PRAGMA table_info(multipart_provider_plan)')
        .toArray()
        .map((x) => x.name),
    );
    for (const [name, type] of [
      ['retained_sha256', 'TEXT'],
      ['buckets_sha256', 'TEXT'],
      ['upload_envelope', 'TEXT'],
      ['completion_envelope', 'TEXT'],
      ['expires_at', 'INTEGER'],
      ['version_plan', 'TEXT'],
      ['candidate_version_id', 'TEXT'],
      ['version_evidence', 'TEXT'],
    ] as const)
      if (!columns.has(name))
        storage.sql.exec(`ALTER TABLE multipart_provider_plan ADD COLUMN ${name} ${type}`);
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_provider_parts(attempt_id TEXT NOT NULL,ordinal INTEGER NOT NULL,plan TEXT NOT NULL,PRIMARY KEY(attempt_id,ordinal))`,
    );
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_provider_effects(attempt_id TEXT NOT NULL,intent_id TEXT NOT NULL,operation TEXT NOT NULL,ordinal INTEGER NOT NULL,outcome TEXT,credential_claimed INTEGER NOT NULL DEFAULT 0,response_claimed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(attempt_id,intent_id))`,
    );
    const effectColumns = new Set(
      storage.sql
        .exec<{ name: string }>('PRAGMA table_info(multipart_provider_effects)')
        .toArray()
        .map((x) => x.name),
    );
    if (!effectColumns.has('credential_claimed'))
      storage.sql.exec(
        'ALTER TABLE multipart_provider_effects ADD COLUMN credential_claimed INTEGER NOT NULL DEFAULT 0',
      );
    if (!effectColumns.has('response_claimed'))
      storage.sql.exec(
        'ALTER TABLE multipart_provider_effects ADD COLUMN response_claimed INTEGER NOT NULL DEFAULT 0',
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
        `SELECT identity,next_part AS nextPart,part_count AS partCount,manifest_sha256 AS manifestSha256,state,intent_id AS intentId,next_bucket AS nextBucket,buckets,session_digest AS sessionDigest,retained_sha256 AS retainedSha256,buckets_sha256 AS bucketsSha256,upload_envelope AS uploadEnvelope,completion_envelope AS completionEnvelope,expires_at AS expiresAt,version_plan AS versionPlan,candidate_version_id AS candidateVersionId,version_evidence AS versionEvidence FROM multipart_provider_plan WHERE attempt_id=?`,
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
    approvedRetainedSha256: string,
    assertAdmission: () => Promise<void>,
  ) {
    await assertAdmission();
    const staged = await this.anchor(i, input);
    const plan = await buildMultipartProviderPlan(this.parts(i), staged, retained);
    if (hash.parse(approvedRetainedSha256) !== plan.retainedSha256)
      throw new Error('Operator retained policy mismatch');
    await assertAdmission();
    const manifestSha256 = plan.manifestSha256;
    this.storage.transactionSync(() => {
      this.parts(i);
      const changed = this.storage.sql
        .exec(
          `UPDATE multipart_provider_plan SET manifest_sha256=?,retained_sha256=?,state='PLAN_SEALED' WHERE attempt_id=? AND state='PLANNING' RETURNING attempt_id`,
          manifestSha256,
          approvedRetainedSha256,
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
    approvedRetainedSha256: string,
  ) {
    return this.storage.transactionSync(() => {
      this.fence(i);
      const row = this.row(i);
      if (
        row.manifestSha256 !== manifestSha256 ||
        row.retainedSha256 !== hash.parse(approvedRetainedSha256) ||
        row.intentId ||
        !(
          (operation === 'SESSION' && ordinal === 0 && row.state === 'PLAN_SEALED') ||
          (operation === 'BUCKET' &&
            row.state === 'SESSION_VERIFIED' &&
            row.expiresAt !== null &&
            row.expiresAt > Date.now() &&
            row.uploadEnvelope !== null &&
            ordinal === row.nextBucket &&
            row.buckets !== null &&
            ordinal < JSON.parse(row.buckets).length)
        )
      )
        throw new Error('Provider effect intent conflict');
      const intentId = crypto.randomUUID();
      this.storage.sql.exec(
        'INSERT INTO multipart_provider_effects(attempt_id,intent_id,operation,ordinal,outcome) VALUES (?,?,?,?,NULL)',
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
  private leaseDeadline(i: MultipartStageIdentity) {
    this.fence(i);
    const r = this.storage.sql
      .exec<{ lease: number }>(
        'SELECT lease_expires_at AS lease FROM trusted_releases WHERE attempt_id=? AND game_id=?',
        i.attemptId,
        i.gameId,
      )
      .toArray();
    if (r.length !== 1 || !Number.isSafeInteger(r[0].lease))
      throw new Error('Provider lease unavailable');
    return r[0].lease * 1000;
  }
  private credentialContext(
    i: MultipartStageIdentity,
    row: Row,
    bucketsSha256: string,
    kind: 'upload' | 'completion',
  ): CredentialContext {
    if (!row.manifestSha256 || !row.retainedSha256)
      throw new Error('Provider plan seal unavailable');
    return {
      attemptId: i.attemptId,
      registrationSha256: i.registrationSha256,
      baselineSha256: i.baselineSha256,
      manifestSha256: row.manifestSha256,
      retainedSha256: row.retainedSha256,
      bucketsSha256,
      kind,
    };
  }
  private intent(i: MultipartStageIdentity, intentId: string) {
    const row = this.row(i),
      e = this.storage.sql
        .exec<{ operation: Operation; ordinal: number; outcome: string | null; claimed: number }>(
          'SELECT operation,ordinal,outcome,credential_claimed AS claimed FROM multipart_provider_effects WHERE attempt_id=? AND intent_id=?',
          i.attemptId,
          intentId,
        )
        .toArray();
    if (
      row.state !== 'EFFECT_INTENT' ||
      row.intentId !== intentId ||
      e.length !== 1 ||
      e[0].outcome !== null
    )
      throw new Error('Provider intent mismatch');
    return { row, effect: e[0] };
  }
  /** Only an internal, authenticated, fixed-endpoint transport may supply the
   * genuine response of the already-recorded effect. No actual fetch or
   * provider effect is implemented here, so production cannot invoke it.
   * Callback is a *transport response*, not proof from arbitrary caller JSON.
   */
  async recordVerifiedResponse(
    i: MultipartStageIdentity,
    intentId: string,
    config: TrustedRegistrationConfig,
    custody: MultipartSessionCustody,
    approvedRetainedSha256: string,
    assertAdmission: () => Promise<void>,
    readAuthenticatedResponse: (
      expected: Readonly<{
        url: string;
        operation: Operation;
        ordinal: number;
        intentId: string;
        manifestSha256: string;
        retainedSha256: string;
      }>,
    ) => Promise<Response>,
  ) {
    let conflict = false;
    try {
      await assertAdmission();
      const deadline = this.leaseDeadline(i),
        { row, effect } = this.intent(i, intentId);
      const entry = loadRegistrations(config)?.find((r) => r.gameId === i.gameId);
      if (
        !entry ||
        (await digest(entry)) !== i.registrationSha256 ||
        entry.repoId !== i.repoId ||
        row.retainedSha256 !== hash.parse(approvedRetainedSha256) ||
        !row.manifestSha256
      )
        throw new Error('Provider admission drift');
      const base = `https://api.cloudflare.com/client/v4/accounts/${entry.target.accountId}/workers`;
      const url =
        effect.operation === 'SESSION'
          ? `${base}/scripts/${entry.target.workerName}/assets-upload-session`
          : `${base}/assets/upload?base64=true`;
      if (effect.operation === 'VERSION') throw new Error('Use version response checkpoint');
      if (effect.operation === 'BUCKET' && effect.claimed !== 1)
        throw new Error('Unclaimed bucket response');
      this.storage.transactionSync(() => {
        this.fence(i);
        this.intent(i, intentId);
        const claimed = this.storage.sql
          .exec(
            `UPDATE multipart_provider_effects SET response_claimed=1 WHERE attempt_id=? AND intent_id=? AND response_claimed=0 AND outcome IS NULL RETURNING intent_id`,
            i.attemptId,
            intentId,
          )
          .toArray();
        if (claimed.length !== 1) {
          conflict = true;
          throw new Error('Response already claimed');
        }
      });
      const response = await readAuthenticatedResponse(
        Object.freeze({
          url,
          operation: effect.operation,
          ordinal: effect.ordinal,
          intentId,
          manifestSha256: row.manifestSha256,
          retainedSha256: row.retainedSha256,
        }),
      );
      if (response.url !== url || response.redirected || !response.body)
        throw new Error('Provider response provenance mismatch');
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const x = await reader.read();
          if (x.done) break;
          length += x.value.length;
          if (length > 2 * 1024 * 1024) {
            await reader.cancel();
            throw new Error('Provider response bound');
          }
          chunks.push(x.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let off = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, off);
        off += chunk.length;
      }
      const body = z
        .object({ success: z.literal(true), result: z.record(z.string(), z.unknown()) })
        .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      let buckets = row.buckets,
        bucketsSha256 = row.bucketsSha256,
        uploadEnvelope = row.uploadEnvelope,
        completionEnvelope = row.completionEnvelope,
        sessionDigest = row.sessionDigest,
        expiresAt = row.expiresAt,
        nextBucket = row.nextBucket,
        state = 'SESSION_VERIFIED',
        outcome = 'VERIFIED';
      if (effect.operation === 'SESSION') {
        if (response.status !== 200 || effect.ordinal !== 0)
          throw new Error('Session response status mismatch');
        const result = z
          .strictObject({ jwt: z.string().min(1).max(16384), buckets: z.unknown() })
          .parse(body.result);
        const plans = this.parts(i),
          assets = plans.flatMap((p) => p.entries);
        const ordered = validateMultipartProviderBuckets(assets, result.buckets);
        buckets = JSON.stringify(ordered);
        bucketsSha256 = await digest(ordered);
        const kind = ordered.length ? 'upload' : 'completion';
        const envelope = await custody.seal(
          result.jwt,
          this.credentialContext(i, row, bucketsSha256, kind),
          deadline,
        );
        expiresAt = envelope.expiresAt;
        sessionDigest = envelope.fingerprint;
        nextBucket = 0;
        if (kind === 'upload') uploadEnvelope = JSON.stringify(envelope);
        else {
          completionEnvelope = JSON.stringify(envelope);
          state = 'ASSETS_STAGED_NOT_DEPLOYED';
        }
      } else {
        if (
          !buckets ||
          !bucketsSha256 ||
          !uploadEnvelope ||
          !sessionDigest ||
          expiresAt === null ||
          expiresAt <= Date.now() ||
          effect.ordinal !== nextBucket ||
          effect.claimed !== 1
        )
          throw new Error('Bucket intent missing session');
        const ordered = validateMultipartProviderBuckets(
          this.parts(i).flatMap((p) => p.entries),
          JSON.parse(buckets),
        );
        if ((await digest(ordered)) !== bucketsSha256 || effect.ordinal >= ordered.length)
          throw new Error('Bucket response order drift');
        const final = effect.ordinal === ordered.length - 1;
        if (response.status !== (final ? 201 : 202))
          throw new Error('Bucket response status mismatch');
        if (final) {
          const result = z.strictObject({ jwt: z.string().min(1).max(16384) }).parse(body.result);
          const envelope = await custody.seal(
            result.jwt,
            this.credentialContext(i, row, bucketsSha256, 'completion'),
            deadline,
          );
          completionEnvelope = JSON.stringify(envelope);
          uploadEnvelope = null;
          expiresAt = envelope.expiresAt;
          state = 'ASSETS_STAGED_NOT_DEPLOYED';
        } else {
          z.strictObject({}).parse(body.result);
        }
        nextBucket++;
      }
      await assertAdmission();
      const current = loadRegistrations(config)?.find((r) => r.gameId === i.gameId);
      if (!current || (await digest(current)) !== i.registrationSha256)
        throw new Error('Provider registration drift');
      this.storage.transactionSync(() => {
        this.fence(i);
        this.intent(i, intentId);
        if (expiresAt === null || expiresAt <= Date.now())
          throw new Error('Session credential expired');
        const changed = this.storage.sql
          .exec(
            `UPDATE multipart_provider_plan SET state=?,intent_id=NULL,next_bucket=?,buckets=?,buckets_sha256=?,session_digest=?,upload_envelope=?,completion_envelope=?,expires_at=? WHERE attempt_id=? AND state='EFFECT_INTENT' AND intent_id=? AND retained_sha256=? AND manifest_sha256=? RETURNING attempt_id`,
            state,
            nextBucket,
            buckets,
            bucketsSha256,
            sessionDigest,
            uploadEnvelope,
            completionEnvelope,
            expiresAt,
            i.attemptId,
            intentId,
            row.retainedSha256,
            row.manifestSha256,
          )
          .toArray();
        if (changed.length !== 1) throw new Error('Provider outcome CAS lost');
        const effectChanged = this.storage.sql
          .exec(
            `UPDATE multipart_provider_effects SET outcome=? WHERE attempt_id=? AND intent_id=? AND response_claimed=1 AND outcome IS NULL RETURNING intent_id`,
            outcome,
            i.attemptId,
            intentId,
          )
          .toArray();
        if (effectChanged.length !== 1) throw new Error('Provider outcome audit CAS lost');
      });
      return { status: state, nextBucket } as const;
    } catch {
      if (!conflict)
        try {
          this.markUncertain(i, intentId);
        } catch {
          /* already fenced or committed */
        }
      throw new Error('Provider outcome uncertain; reconciliation required');
    }
  }
  /** Internal upload transport only. No completion token accessor exists until
   * a separate durable version-upload intent is implemented. */
  async useBucketCredential(
    i: MultipartStageIdentity,
    intentId: string,
    custody: MultipartSessionCustody,
    assertAdmission: () => Promise<void>,
    consumer: (jwt: string, hashes: readonly string[]) => Promise<void>,
  ): Promise<void> {
    let claimed = false;
    try {
      await assertAdmission();
      const deadline = this.leaseDeadline(i),
        { row, effect } = this.intent(i, intentId);
      if (
        effect.operation !== 'BUCKET' ||
        !row.buckets ||
        !row.bucketsSha256 ||
        !row.uploadEnvelope ||
        effect.ordinal !== row.nextBucket
      )
        throw new Error('Bucket intent mismatch');
      const buckets = validateMultipartProviderBuckets(
        this.parts(i).flatMap((p) => p.entries),
        JSON.parse(row.buckets),
      );
      if ((await digest(buckets)) !== row.bucketsSha256 || !buckets[effect.ordinal])
        throw new Error('Bucket plan mismatch');
      const envelope = JSON.parse(row.uploadEnvelope) as CredentialEnvelope;
      if (envelope.fingerprint !== row.sessionDigest)
        throw new Error('Session fingerprint mismatch');
      await assertAdmission();
      // Atomic single consumption of the exact bucket intent. A second
      // invocation must not obtain token bytes or reissue an external write.
      this.storage.transactionSync(() => {
        this.fence(i);
        this.intent(i, intentId);
        const updated = this.storage.sql
          .exec(
            `UPDATE multipart_provider_effects SET credential_claimed=1 WHERE attempt_id=? AND intent_id=? AND operation='BUCKET' AND credential_claimed=0 AND outcome IS NULL RETURNING intent_id`,
            i.attemptId,
            intentId,
          )
          .toArray();
        if (updated.length !== 1) throw new Error('Credential already claimed');
      });
      claimed = true;
      await custody.use(
        envelope,
        this.credentialContext(i, row, row.bucketsSha256, 'upload'),
        deadline,
        async (jwt) => {
          await assertAdmission();
          this.leaseDeadline(i);
          this.intent(i, intentId);
          if (row.expiresAt === null || Date.now() >= row.expiresAt)
            throw new Error('Session credential expired');
          await consumer(jwt, Object.freeze([...buckets[effect.ordinal]]));
        },
      );
    } catch {
      if (claimed)
        try {
          this.markUncertain(i, intentId);
        } catch {
          /* already fenced */
        }
      throw new Error('Bucket credential unavailable; reconciliation required');
    }
  }
  /** Completion-token handoff is separately fenced from asset sessions.
   * No version POST is implemented. The durable plan contains only module
   * metadata and exact verified prior target/readback, never credential bytes. */
  async beginVersionEffect(
    i: MultipartStageIdentity,
    input: StagedInput,
    manifestSha256: string,
    approvedRetainedSha256: string,
    ctx: VersionReadContext,
  ) {
    this.fence(i);
    const row = this.row(i);
    if (
      row.state !== 'ASSETS_STAGED_NOT_DEPLOYED' ||
      row.intentId ||
      !row.completionEnvelope ||
      row.expiresAt === null ||
      row.expiresAt <= Date.now() ||
      row.manifestSha256 !== manifestSha256 ||
      row.retainedSha256 !== hash.parse(approvedRetainedSha256) ||
      row.versionPlan ||
      row.candidateVersionId
    )
      throw new Error('Version intent unavailable');
    const plan = await deriveMultipartVersionPlan(
      i,
      input,
      manifestSha256,
      approvedRetainedSha256,
      ctx,
    );
    await ctx.assertAdmission();
    return this.storage.transactionSync(() => {
      this.fence(i);
      const current = this.row(i);
      if (
        current.state !== 'ASSETS_STAGED_NOT_DEPLOYED' ||
        current.intentId ||
        current.completionEnvelope !== row.completionEnvelope ||
        current.manifestSha256 !== manifestSha256 ||
        current.retainedSha256 !== approvedRetainedSha256 ||
        current.expiresAt === null ||
        current.expiresAt <= Date.now() ||
        current.versionPlan ||
        current.candidateVersionId
      )
        throw new Error('Version plan CAS conflict');
      const intentId = crypto.randomUUID();
      this.storage.sql.exec(
        `INSERT INTO multipart_provider_effects(attempt_id,intent_id,operation,ordinal,outcome) VALUES (?,?,'VERSION',0,NULL)`,
        i.attemptId,
        intentId,
      );
      const changed = this.storage.sql
        .exec(
          `UPDATE multipart_provider_plan SET version_plan=?,intent_id=?,state='EFFECT_INTENT' WHERE attempt_id=? AND state='ASSETS_STAGED_NOT_DEPLOYED' AND intent_id IS NULL RETURNING attempt_id`,
          JSON.stringify(plan),
          intentId,
          i.attemptId,
        )
        .toArray();
      if (changed.length !== 1) throw new Error('Version intent CAS lost');
      return { intentId, modulesSha256: plan.modulesSha256, metadataSha256: plan.metadataSha256 };
    });
  }
  /** Consume the encrypted completion only inside the exact one-shot VERSION
   * intent, with bounded verified modules and exact registered metadata. The
   * callback is a future fixed provider upload transport; no actual network
   * write is implemented. Never return the form/token to an external caller. */
  async useVersionCredential(
    i: MultipartStageIdentity,
    intentId: string,
    input: StagedInput,
    custody: MultipartSessionCustody,
    ctx: VersionReadContext,
    consumer: (request: Readonly<{ url: string; form: FormData }>) => Promise<void>,
  ): Promise<void> {
    let claimed = false;
    try {
      await ctx.assertAdmission();
      const deadline = this.leaseDeadline(i),
        { row, effect } = this.intent(i, intentId);
      if (
        effect.operation !== 'VERSION' ||
        !row.versionPlan ||
        !row.completionEnvelope ||
        !row.bucketsSha256 ||
        effect.claimed !== 0 ||
        row.candidateVersionId
      )
        throw new Error('Version credential intent mismatch');
      const plan = versionPlanSchema.parse(JSON.parse(row.versionPlan)),
        envelope = JSON.parse(row.completionEnvelope) as CredentialEnvelope;
      if (plan.manifestSha256 !== row.manifestSha256 || plan.retainedSha256 !== row.retainedSha256)
        throw new Error('Version sealed manifest drift');
      this.storage.transactionSync(() => {
        this.fence(i);
        this.intent(i, intentId);
        const changed = this.storage.sql
          .exec(
            `UPDATE multipart_provider_effects SET credential_claimed=1 WHERE attempt_id=? AND intent_id=? AND operation='VERSION' AND credential_claimed=0 AND outcome IS NULL RETURNING intent_id`,
            i.attemptId,
            intentId,
          )
          .toArray();
        if (changed.length !== 1) throw new Error('Version credential already consumed');
      });
      claimed = true;
      await custody.use(
        envelope,
        this.credentialContext(i, row, row.bucketsSha256, 'completion'),
        deadline,
        async (jwt) => {
          const request = await buildDormantVersionForm(i, input, plan, jwt, ctx);
          await ctx.assertAdmission();
          this.leaseDeadline(i);
          this.intent(i, intentId);
          if (row.expiresAt === null || Date.now() >= row.expiresAt)
            throw new Error('Completion credential expired');
          await consumer(Object.freeze(request));
        },
      );
    } catch {
      if (claimed)
        try {
          this.markUncertain(i, intentId);
        } catch {
          /* already fenced */
        }
      throw new Error('Version credential unavailable; reconciliation required');
    }
  }
  /** Record the genuine authenticated response once, then read-only verify
   * the exact immutable candidate; a lost response cannot be guessed from a
   * newest version. Positive candidate UUID survives later readback failure. */
  async recordVersionResponse(
    i: MultipartStageIdentity,
    intentId: string,
    ctx: VersionReadContext,
    readAuthenticatedResponse: (
      expected: Readonly<{
        url: string;
        intentId: string;
        manifestSha256: string;
        modulesSha256: string;
        metadataSha256: string;
      }>,
    ) => Promise<Response>,
  ) {
    let conflict = false;
    try {
      await ctx.assertAdmission();
      this.leaseDeadline(i);
      const { row, effect } = this.intent(i, intentId);
      if (
        effect.operation !== 'VERSION' ||
        effect.claimed !== 1 ||
        !row.versionPlan ||
        row.candidateVersionId
      )
        throw new Error('Version response intent mismatch');
      const plan = versionPlanSchema.parse(JSON.parse(row.versionPlan));
      const registration = loadRegistrations(ctx.config)?.find((r) => r.gameId === i.gameId);
      if (
        !registration ||
        (await versionDigest(registration)) !== i.registrationSha256 ||
        plan.manifestSha256 !== row.manifestSha256 ||
        plan.retainedSha256 !== row.retainedSha256
      )
        throw new Error('Version registration/manifest drift');
      const url = `https://api.cloudflare.com/client/v4/accounts/${registration.target.accountId}/workers/scripts/${registration.target.workerName}/versions${registration.target.bindingResources.some((b) => b.type === 'secret_text') ? '?bindings_inherit=strict' : ''}`;
      this.storage.transactionSync(() => {
        this.fence(i);
        this.intent(i, intentId);
        const changed = this.storage.sql
          .exec(
            `UPDATE multipart_provider_effects SET response_claimed=1 WHERE attempt_id=? AND intent_id=? AND operation='VERSION' AND response_claimed=0 AND outcome IS NULL RETURNING intent_id`,
            i.attemptId,
            intentId,
          )
          .toArray();
        if (changed.length !== 1) {
          conflict = true;
          throw new Error('Version response already claimed');
        }
      });
      const response = await readAuthenticatedResponse(
        Object.freeze({
          url,
          intentId,
          manifestSha256: plan.manifestSha256,
          modulesSha256: plan.modulesSha256,
          metadataSha256: plan.metadataSha256,
        }),
      );
      if (response.url !== url || response.redirected || response.status !== 200 || !response.body)
        throw new Error('Version upload response invalid');
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const x = await reader.read();
          if (x.done) break;
          length += x.value.length;
          if (length > 1024 * 1024) {
            await reader.cancel();
            throw new Error('Version upload response bound');
          }
          chunks.push(x.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(length);
      let off = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, off);
        off += chunk.length;
      }
      const result = z
        .object({
          success: z.literal(true),
          result: z.object({
            id: z.string().uuid(),
            exports_reconciliation: z.record(z.string(), z.unknown()).optional(),
          }),
        })
        .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))).result;
      if (result.id === plan.baseline.versionId || result.id === plan.baseline.deploymentId)
        throw new Error('Candidate UUID invalid');
      // Persist authentic candidate UUID before external readback. No secret or
      // full provider body retained, and no pending activation evidence yet.
      this.storage.transactionSync(() => {
        this.intent(i, intentId);
        const changed = this.storage.sql
          .exec(
            `UPDATE multipart_provider_plan SET candidate_version_id=?,completion_envelope=NULL WHERE attempt_id=? AND intent_id=? AND candidate_version_id IS NULL RETURNING attempt_id`,
            result.id,
            i.attemptId,
            intentId,
          )
          .toArray();
        if (changed.length !== 1) throw new Error('Candidate checkpoint CAS lost');
      });
      if (
        result.exports_reconciliation &&
        Object.values(result.exports_reconciliation).some(
          (value) => !Array.isArray(value) || value.length !== 0,
        )
      )
        throw new Error('Provider exports changed unexpectedly');
      const evidence = await verifyDormantUploadedVersion(i, plan, result.id, ctx);
      await ctx.assertAdmission();
      this.storage.transactionSync(() => {
        this.fence(i);
        this.intent(i, intentId);
        const updated = this.storage.sql
          .exec(
            `UPDATE multipart_provider_plan SET version_evidence=?,state='VERSION_UPLOADED_NOT_DEPLOYED',intent_id=NULL WHERE attempt_id=? AND candidate_version_id=? AND intent_id=? AND state='EFFECT_INTENT' RETURNING attempt_id`,
            JSON.stringify(evidence),
            i.attemptId,
            result.id,
            intentId,
          )
          .toArray();
        if (updated.length !== 1) throw new Error('Version verification CAS lost');
        const audit = this.storage.sql
          .exec(
            `UPDATE multipart_provider_effects SET outcome='VERIFIED' WHERE attempt_id=? AND intent_id=? AND response_claimed=1 AND outcome IS NULL RETURNING intent_id`,
            i.attemptId,
            intentId,
          )
          .toArray();
        if (audit.length !== 1) throw new Error('Version audit CAS lost');
      });
      return { status: 'VERSION_UPLOADED_NOT_DEPLOYED', versionId: result.id } as const;
    } catch {
      if (!conflict)
        try {
          this.markUncertain(i, intentId);
        } catch {
          /* already fenced */
        }
      throw new Error('Version outcome uncertain; reconciliation required');
    }
  }
  // Uncertain external outcomes are never auto-resubmitted or made ready.
  markUncertain(i: MultipartStageIdentity, intentId: string) {
    return this.storage.transactionSync(() => {
      const row = this.row(i);
      if (row.state !== 'EFFECT_INTENT' || row.intentId !== intentId)
        throw new Error('Provider intent mismatch');
      this.storage.sql.exec(
        `UPDATE multipart_provider_plan SET state='RECOVERY_REQUIRED',upload_envelope=NULL,completion_envelope=NULL WHERE attempt_id=?`,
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
