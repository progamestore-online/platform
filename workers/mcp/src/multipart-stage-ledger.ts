// Dormant: same-DO SQL ledger for one bounded staging action per invocation.
// No production constructor, route, alarm or provider-write integration.
// Uses the existing trusted release fence; never renews, resets, or activates it.
import { z } from 'zod';
import { multipartLimits } from './multipart-artifact.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const identitySchema = z.strictObject({
  attemptId: uuid,
  gameId: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/),
  ownerId: z.string().min(1).max(256),
  repoId: id,
  sourceSha: sha,
  runId: id,
  indexArtifactId: id,
  indexArtifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  registrationSha256: hash,
  baselineSha256: hash,
});
export type MultipartStageIdentity = z.infer<typeof identitySchema>;
const indexEvidence = z.strictObject({
  step: z.literal('INDEX'),
  indexBodySha256: hash,
  partCount: z.number().int().min(1).max(multipartLimits.parts),
});
const partEvidence = z.strictObject({
  step: z.literal('PART'),
  ordinal: z.number().int().min(1).max(multipartLimits.parts),
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
const completeEvidence = z.strictObject({
  step: z.literal('COMPLETE'),
  proofSha256: hash,
  indexBodySha256: hash,
});
export type StageEvidence =
  | z.infer<typeof indexEvidence>
  | z.infer<typeof partEvidence>
  | z.infer<typeof completeEvidence>;
export type StageStep =
  | { step: 'INDEX' }
  | { step: 'PART'; ordinal: number }
  | { step: 'COMPLETE' };
interface Storage {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
}
type Row = {
  identity: string;
  revision: number;
  nextPart: number;
  partCount: number | null;
  indexBodySha256: string | null;
  complete: number;
  claimId: string | null;
  claimUntil: number | null;
  now: number;
};
export interface StageClaim {
  identity: MultipartStageIdentity;
  revision: number;
  claimId: string;
  step: StageStep;
}
type Result =
  | { status: 'BUSY' | 'STAGED_NOT_PUBLISHED' }
  | { status: 'CLAIMED'; claim: StageClaim };
export class MultipartStageLedger {
  private readonly storage: Storage;
  constructor(storage: Storage) {
    this.storage = storage;
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_stage_attempts (attempt_id TEXT PRIMARY KEY, game_id TEXT NOT NULL, identity TEXT NOT NULL, revision INTEGER NOT NULL, next_part INTEGER NOT NULL, part_count INTEGER, index_body_sha256 TEXT, complete INTEGER NOT NULL, claim_id TEXT, claim_until INTEGER)`,
    );
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS multipart_stage_audit (attempt_id TEXT NOT NULL, revision INTEGER NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(attempt_id,revision))`,
    );
  }
  private fence(i: MultipartStageIdentity) {
    // Existing registry/owner and release fence must share this transaction;
    // a stale or different game/owner/repo/attempt cannot stage anything.
    const row = this.storage.sql
      .exec<{ lease: number; now: number }>(
        `SELECT r.lease_expires_at AS lease,unixepoch('now') AS now FROM trusted_releases r JOIN creations c ON c.game_id=r.game_id JOIN games g ON g.id=c.game_id AND g.owner_id=c.owner_id WHERE r.game_id=? AND c.owner_id=? AND c.repo_id=? AND c.owner_step IN ('done','already') AND r.phase='DEPLOYING' AND r.artifact_sha=? AND r.attempt_id=? AND r.pending_evidence IS NULL AND r.lease_expires_at>unixepoch('now')`,
        i.gameId,
        i.ownerId,
        i.repoId,
        i.sourceSha,
        i.attemptId,
      )
      .toArray();
    if (row.length !== 1) throw new Error('Multipart staging fence is stale');
    return row[0];
  }
  private row(attemptId: string) {
    return this.storage.sql
      .exec<Row>(
        `SELECT identity,revision,next_part AS nextPart,part_count AS partCount,index_body_sha256 AS indexBodySha256,complete,claim_id AS claimId,claim_until AS claimUntil,unixepoch('now') AS now FROM multipart_stage_attempts WHERE attempt_id=?`,
        attemptId,
      )
      .toArray()[0];
  }
  claim(raw: unknown): Result {
    const i = identitySchema.parse(raw);
    const canonical = JSON.stringify(i);
    return this.storage.transactionSync(() => {
      const { lease, now } = this.fence(i);
      let row = this.row(i.attemptId);
      if (!row) {
        this.storage.sql.exec(
          `INSERT INTO multipart_stage_attempts(attempt_id,game_id,identity,revision,next_part,complete) VALUES (?,?,?,0,0,0)`,
          i.attemptId,
          i.gameId,
          canonical,
        );
        row = this.row(i.attemptId);
      }
      if (!row || row.identity !== canonical)
        throw new Error('Multipart attempt identity collision');
      if (row.complete) return { status: 'STAGED_NOT_PUBLISHED' };
      if (row.claimId && row.claimUntil !== null && row.claimUntil > now) return { status: 'BUSY' };
      const step: StageStep =
        row.partCount === null
          ? { step: 'INDEX' }
          : row.nextPart <= row.partCount
            ? { step: 'PART', ordinal: row.nextPart }
            : { step: 'COMPLETE' };
      const claimId = crypto.randomUUID();
      // Claim expires before the original 300s release fence, never extends it.
      // Only R2 create-only writes may be retried on an expired claim.
      const updated = this.storage.sql
        .exec(
          `UPDATE multipart_stage_attempts SET claim_id=?,claim_until=? WHERE attempt_id=? AND identity=? AND revision=? AND complete=0 AND (claim_id IS NULL OR claim_until<=?) RETURNING attempt_id`,
          claimId,
          Math.min(lease, now + 45),
          i.attemptId,
          canonical,
          row.revision,
          now,
        )
        .toArray();
      if (updated.length !== 1) throw new Error('Multipart staging claim conflict');
      return { status: 'CLAIMED', claim: { identity: i, revision: row.revision, claimId, step } };
    });
  }
  assertClaim(claim: StageClaim) {
    const i = identitySchema.parse(claim.identity);
    this.storage.transactionSync(() => {
      this.fence(i);
      const row = this.row(i.attemptId);
      if (
        !row ||
        row.identity !== JSON.stringify(i) ||
        row.revision !== claim.revision ||
        row.claimId !== claim.claimId ||
        row.claimUntil === null ||
        row.claimUntil <= row.now ||
        row.complete
      )
        throw new Error('Multipart staging claim expired or changed');
    });
  }
  commit(claim: StageClaim, rawEvidence: unknown) {
    const i = identitySchema.parse(claim.identity),
      e = z
        .discriminatedUnion('step', [indexEvidence, partEvidence, completeEvidence])
        .parse(rawEvidence);
    return this.storage.transactionSync(() => {
      this.fence(i);
      const row = this.row(i.attemptId);
      if (
        !row ||
        row.identity !== JSON.stringify(i) ||
        row.revision !== claim.revision ||
        row.claimId !== claim.claimId ||
        row.claimUntil === null ||
        row.claimUntil <= row.now ||
        row.complete
      )
        throw new Error('Multipart staging checkpoint conflict');
      let partCount = row.partCount,
        nextPart = row.nextPart,
        indexBody = row.indexBodySha256,
        complete = 0;
      if (
        e.step === 'INDEX' &&
        partCount === null &&
        nextPart === 0 &&
        claim.step.step === 'INDEX'
      ) {
        partCount = e.partCount;
        nextPart = 1;
        indexBody = e.indexBodySha256;
      } else if (
        e.step === 'PART' &&
        claim.step.step === 'PART' &&
        e.ordinal === nextPart &&
        e.ordinal === claim.step.ordinal &&
        partCount !== null &&
        nextPart <= partCount
      ) {
        nextPart++;
      } else if (
        e.step === 'COMPLETE' &&
        claim.step.step === 'COMPLETE' &&
        partCount !== null &&
        nextPart === partCount + 1 &&
        e.indexBodySha256 === indexBody
      ) {
        complete = 1;
      } else throw new Error('Multipart stages out of order');
      const updated = this.storage.sql
        .exec(
          `UPDATE multipart_stage_attempts SET revision=revision+1,next_part=?,part_count=?,index_body_sha256=?,complete=?,claim_id=NULL,claim_until=NULL WHERE attempt_id=? AND revision=? AND claim_id=? AND claim_until>unixepoch('now') RETURNING attempt_id`,
          nextPart,
          partCount,
          indexBody,
          complete,
          i.attemptId,
          claim.revision,
          claim.claimId,
        )
        .toArray();
      if (updated.length !== 1) throw new Error('Multipart staging checkpoint lost');
      this.storage.sql.exec(
        'INSERT INTO multipart_stage_audit(attempt_id,revision,evidence) VALUES (?,?,?)',
        i.attemptId,
        row.revision + 1,
        JSON.stringify(e),
      );
      return {
        status: complete ? 'STAGED_NOT_PUBLISHED' : 'CONTINUE',
        revision: row.revision + 1,
      } as const;
    });
  }
  // Finalization can only consume the exact ordered, durable checkpoint list.
  evidence(claim: StageClaim) {
    this.assertClaim(claim);
    return this.storage.sql
      .exec<{ evidence: string }>(
        `SELECT evidence FROM multipart_stage_audit WHERE attempt_id=? ORDER BY revision`,
        claim.identity.attemptId,
      )
      .toArray()
      .map((row) =>
        z
          .discriminatedUnion('step', [indexEvidence, partEvidence, completeEvidence])
          .parse(JSON.parse(row.evidence)),
      );
  }
}
