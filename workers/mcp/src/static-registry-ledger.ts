// Static SQLite implementation of StaticFenceRegistry. The existing
// GameRegistry constructor never initializes it; gated internal RPC wiring
// requires the absent trusted runtime before access. Existing game/creation
// rows are read only. No stateful release, catalogue, provider or route writes.
import { z } from 'zod';
import {
  type StaticAdmissionIdentity,
  type StaticArtifactRegistration,
  staticArtifactRegistrationSchema,
  staticArtifactRequestSchema,
} from './static-artifact-admission.js';
import { staticGameSlug, staticHash, staticPointerSchema } from './static-host-contract.js';
import {
  type StaticDurableReceipt,
  type StaticFenceRecord,
  type StaticFenceRegistry,
  staticDurableReceiptSchema,
  staticFenceRecordSchema,
} from './static-registry-fence.js';

const staticTemplate = 'template-static';
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const priorSchema = z
  .strictObject({
    etag: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    sha256: hash,
    pointer: staticPointerSchema,
  })
  .nullable();
const identitySchema = z.strictObject({
  registration: staticArtifactRegistrationSchema,
  request: staticArtifactRequestSchema,
  releasingRunId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  releasingSha: sha,
  previous: priorSchema,
});
const leaseMs = 5 * 60 * 1000;
const phases = z.enum(['DEPLOYING', 'DEPLOYED', 'RECOVERY_REQUIRED']);
type Phase = z.infer<typeof phases>;
type Sql = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

export interface StaticRegistryPolicy {
  // Read trusted operator config, NOT request input. Both callbacks are
  // mandatory and must fail closed on unknown/conflicting configuration.
  enabled(): boolean;
  registration(gameId: string): unknown;
  statefulConflict(gameId: string): boolean;
}

type Row = {
  game_id: string;
  revision: number;
  phase: Phase;
  attempt_id: string;
  record_json: string;
  receipt_json: string | null;
};
type RegistrationRow = {
  game_id: string;
  creation_id: string;
  registration_json: string;
  registration_sha256: string;
};
type OwnerRow = {
  creationId: string;
  ownerId: string;
  repoId: number;
  repo: string;
  state: string;
};
export type StaticLedgerStatus =
  | { status: 'CREATED' }
  | { status: 'DEPLOYED_CANDIDATE'; receipt: StaticDurableReceipt }
  | { status: 'IN_FLIGHT'; attemptId: string; sourceSha: string; leaseExpiresAt: number }
  | { status: 'RECOVERY_REQUIRED'; attemptId: string; sourceSha: string }
  | { status: 'NOT_REGISTERED' };
export type StaticClaim =
  | { status: 'ACQUIRED'; record: StaticFenceRecord }
  | { status: 'IN_FLIGHT' | 'RECOVERY_REQUIRED'; attemptId: string; sourceSha: string }
  | { status: 'COMPLETED_CANDIDATE'; receipt: StaticDurableReceipt }
  | { status: 'CONFLICT' };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
async function digest(value: unknown) {
  return staticHash(new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer);
}
function validGame(gameId: string) {
  return (
    staticGameSlug(`${gameId}.progamestore.online`) === gameId &&
    gameId !== 'platform' &&
    gameId !== 'template' &&
    !gameId.startsWith('template-')
  );
}

/**
 * The future trusted platform operator registers a truly new static game after
 * verified repo/owner/scaffold and collision inventory, then retains its exact
 * policy snapshot. This class does not authenticate HTTP/JWT, acquire provider
 * credentials, create games, or observe current GitHub/live provider state.
 * The dispatcher/controller must independently verify all such facts before
 * claiming. All state transitions below are actual synchronous SQLite
 * transactions and cannot be invoked from the existing MCP RPC surface.
 */
export class StaticRegistryLedger implements StaticFenceRegistry {
  private readonly storage: Sql;
  private readonly policy: StaticRegistryPolicy;
  constructor(storage: Sql, policy: StaticRegistryPolicy, initialize = true) {
    this.storage = storage;
    this.policy = policy;
    // Explicit activation only in a trusted future caller. Default disabled
    // and no migration on a read; this constructor is not wired anywhere.
    if (initialize && policy.enabled() === true) {
      storage.transactionSync(() => {
        storage.sql.exec(`CREATE TABLE IF NOT EXISTS static_publish_registrations (
          game_id TEXT PRIMARY KEY COLLATE NOCASE, creation_id TEXT NOT NULL UNIQUE,
          registration_json TEXT NOT NULL, registration_sha256 TEXT NOT NULL
        )`);
        storage.sql.exec(`CREATE TABLE IF NOT EXISTS static_publish_attempts (
          game_id TEXT PRIMARY KEY COLLATE NOCASE, revision INTEGER NOT NULL,
          phase TEXT NOT NULL CHECK(phase IN ('DEPLOYING','DEPLOYED','RECOVERY_REQUIRED')),
          attempt_id TEXT NOT NULL UNIQUE, record_json TEXT NOT NULL, receipt_json TEXT
        )`);
        storage.sql.exec(`CREATE TABLE IF NOT EXISTS static_publish_history (
          game_id TEXT NOT NULL COLLATE NOCASE, source_sha TEXT NOT NULL,
          attempt_id TEXT NOT NULL UNIQUE, receipt_json TEXT NOT NULL,
          PRIMARY KEY(game_id,source_sha)
        )`);
      });
    }
  }
  private allowed(gameId: string): StaticArtifactRegistration | null {
    if (
      !validGame(gameId) ||
      this.policy.enabled() !== true ||
      this.policy.statefulConflict(gameId) !== false
    )
      return null;
    const parsed = staticArtifactRegistrationSchema.safeParse(this.policy.registration(gameId));
    return parsed.success && parsed.data.gameId === gameId ? parsed.data : null;
  }
  private owner(reg: StaticArtifactRegistration): OwnerRow | null {
    const rows = this.storage.sql
      .exec<OwnerRow>(
        `
      SELECT c.creation_id AS creationId,c.owner_id AS ownerId,c.repo_id AS repoId,g.repo,g.state
      FROM creations c JOIN games g ON g.id=c.game_id AND g.owner_id=c.owner_id
      WHERE c.game_id=? AND c.template=? AND c.state='complete'
        AND c.reserve_step IN ('done','already') AND c.repo_step IN ('done','already')
        AND c.scaffold_step IN ('done','already') AND c.owner_step IN ('done','already')
        AND c.repo_id=? AND c.owner_id=? AND g.repo=?
        AND g.state IN ('ready','published')
        AND NOT EXISTS(SELECT 1 FROM trusted_releases r WHERE r.game_id=c.game_id)
        AND NOT EXISTS(SELECT 1 FROM legacy_game_adoptions a WHERE a.game_id=c.game_id)
    `,
        reg.gameId,
        staticTemplate,
        reg.repoId,
        reg.ownerId,
        `progamestore-online/${reg.gameId}`,
      )
      .toArray();
    return rows.length === 1 ? rows[0] : null;
  }
  private registration(gameId: string): RegistrationRow | null {
    const reg = this.allowed(gameId);
    if (!reg) return null;
    const owner = this.owner(reg);
    if (!owner) return null;
    const rows = this.storage.sql
      .exec<RegistrationRow>(
        'SELECT game_id,creation_id,registration_json,registration_sha256 FROM static_publish_registrations WHERE game_id=?',
        gameId,
      )
      .toArray();
    if (rows.length !== 1) return null;
    const row = rows[0];
    if (
      row.creation_id !== owner.creationId ||
      row.registration_json !== JSON.stringify(reg) ||
      !hash.safeParse(row.registration_sha256).success
    )
      return null;
    if (owner.state === 'published' && !this.hasHistory(gameId)) return null;
    return row;
  }
  // Internal operator action only. A truly static, completed owner record
  // with state ready is required; no adopting existing published games.
  // The caller must separately verify the complete current provider inventory.
  async registerReviewedGame(input: unknown): Promise<boolean> {
    const reg = staticArtifactRegistrationSchema.parse(input);
    const fingerprint = await digest(reg);
    return this.storage.transactionSync(() => {
      const allowed = this.allowed(reg.gameId);
      if (!allowed || !same(allowed, reg)) return false;
      const owner = this.owner(reg);
      if (!owner || owner.state !== 'ready') return false;
      const existing = this.storage.sql
        .exec<RegistrationRow>(
          'SELECT game_id,creation_id,registration_json,registration_sha256 FROM static_publish_registrations WHERE game_id=?',
          reg.gameId,
        )
        .toArray()[0];
      if (existing)
        return (
          existing.creation_id === owner.creationId &&
          existing.registration_json === JSON.stringify(reg) &&
          existing.registration_sha256 === fingerprint
        );
      if (this.row(reg.gameId) || this.hasHistory(reg.gameId)) return false;
      const rows = this.storage.sql
        .exec(
          'INSERT INTO static_publish_registrations(game_id,creation_id,registration_json,registration_sha256) VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING game_id',
          reg.gameId,
          owner.creationId,
          JSON.stringify(reg),
          fingerprint,
        )
        .toArray();
      return rows.length === 1;
    });
  }
  // Validate trusted provisioned registration; no inference from game slug
  // or public catalogue and no silent fallback to the stateful publisher.
  readRegistration(gameId: string): StaticArtifactRegistration | null {
    const row = this.registration(gameId);
    return row ? staticArtifactRegistrationSchema.parse(JSON.parse(row.registration_json)) : null;
  }
  private row(gameId: string): Row | null {
    const rows = this.storage.sql
      .exec<Row>(
        'SELECT game_id,revision,phase,attempt_id,record_json,receipt_json FROM static_publish_attempts WHERE game_id=?',
        gameId,
      )
      .toArray();
    if (!rows.length) return null;
    if (rows.length !== 1) throw Error('Invalid static attempt row');
    const row = rows[0];
    phases.parse(row.phase);
    return row;
  }
  private record(row: Row): StaticFenceRecord {
    const record = staticFenceRecordSchema.parse(JSON.parse(row.record_json));
    // A completed/recovery row advances its revision without rewriting the
    // immutable original attempt snapshot. Only active rows are readable as
    // a fence; all row identity fields still have to agree.
    if (
      record.gameId !== row.game_id ||
      record.attemptId !== row.attempt_id ||
      (row.phase === 'DEPLOYING'
        ? record.revision !== row.revision
        : record.revision + 1 !== row.revision)
    )
      throw Error('Invalid static attempt identity');
    return record;
  }
  private receipt(row: Row): StaticDurableReceipt {
    if (row.phase !== 'DEPLOYED' || !row.receipt_json) throw Error('Missing static receipt');
    const receipt = staticDurableReceiptSchema.parse(JSON.parse(row.receipt_json));
    const record = this.record(row);
    if (!this.matchesReceipt(record, receipt) || !this.historyMatches(receipt))
      throw Error('Corrupt static receipt/history');
    return receipt;
  }
  private hasHistory(gameId: string, sourceSha?: string): boolean {
    return (
      (sourceSha === undefined
        ? this.storage.sql.exec(
            'SELECT game_id FROM static_publish_history WHERE game_id=? LIMIT 1',
            gameId,
          )
        : this.storage.sql.exec(
            'SELECT game_id FROM static_publish_history WHERE game_id=? AND source_sha=? LIMIT 1',
            gameId,
            sourceSha,
          )
      ).toArray().length === 1
    );
  }
  private historyMatches(receipt: StaticDurableReceipt): boolean {
    const rows = this.storage.sql
      .exec<{ receipt_json: string }>(
        'SELECT receipt_json FROM static_publish_history WHERE game_id=? AND source_sha=?',
        receipt.gameId,
        receipt.sourceSha,
      )
      .toArray();
    return rows.length === 1 && rows[0].receipt_json === JSON.stringify(receipt);
  }
  private matchesReceipt(r: StaticFenceRecord, q: StaticDurableReceipt): boolean {
    return (
      q.gameId === r.gameId &&
      q.ownerId === r.ownerId &&
      q.repoId === r.repoId &&
      q.repository === r.repository &&
      q.sourceSha === r.sourceSha &&
      q.runId === r.runId &&
      q.artifactId === r.artifactId &&
      q.artifactDigest === r.artifactDigest
    );
  }
  private priorMatches(
    previous: z.infer<typeof priorSchema>,
    receipt: StaticDurableReceipt | null,
  ): boolean {
    if (!previous || !receipt) return previous === null && receipt === null;
    const p = previous.pointer;
    return (
      p.gameId === receipt.gameId &&
      p.ownerId === receipt.ownerId &&
      p.repoId === receipt.repoId &&
      p.active.sha === receipt.sourceSha &&
      p.active.manifestSha256 === receipt.manifestSha256 &&
      previous.sha256 === receipt.pointerSha256 &&
      previous.etag === receipt.pointerEtag &&
      this.historyMatches(receipt)
    );
  }
  status(gameId: string): StaticLedgerStatus {
    const registration = this.registration(gameId);
    if (!registration) return { status: 'NOT_REGISTERED' };
    const row = this.row(gameId);
    if (!row) return this.hasHistory(gameId) ? { status: 'NOT_REGISTERED' } : { status: 'CREATED' };
    const r = this.record(row);
    if (r.registrationSha256 !== registration.registration_sha256)
      return { status: 'RECOVERY_REQUIRED', attemptId: r.attemptId, sourceSha: r.sourceSha };
    if (row.phase === 'DEPLOYED')
      return { status: 'DEPLOYED_CANDIDATE', receipt: this.receipt(row) };
    if (row.phase === 'RECOVERY_REQUIRED' || r.leaseExpiresAt <= Date.now())
      return { status: 'RECOVERY_REQUIRED', attemptId: r.attemptId, sourceSha: r.sourceSha };
    return {
      status: 'IN_FLIGHT',
      attemptId: r.attemptId,
      sourceSha: r.sourceSha,
      leaseExpiresAt: r.leaseExpiresAt,
    };
  }

  // Caller independently verifies signed workflow metadata, current main,
  // live provider prior pointer/receipt and lineage before acquiring. The
  // same exact identity is reauthenticated by phase3 under this lease.
  async claimVerified(identity: StaticAdmissionIdentity): Promise<StaticClaim> {
    const i = identitySchema.parse(identity);
    const registrationSha256 = await digest(i.registration);
    const previous = i.previous;
    if (previous && (await digest(previous.pointer)) !== previous.sha256)
      throw Error('Static prior pointer digest mismatch');
    const gameId = i.registration.gameId;
    if (i.request.gameId !== gameId || i.releasingRunId === i.request.buildRunId)
      return { status: 'CONFLICT' };
    return this.storage.transactionSync(() => {
      const registration = this.registration(gameId);
      if (
        !registration ||
        registration.registration_sha256 !== registrationSha256 ||
        registration.registration_json !== JSON.stringify(i.registration)
      )
        return { status: 'CONFLICT' };
      const row = this.row(gameId);
      let priorReceipt: StaticDurableReceipt | null = null;
      if (row) {
        const r = this.record(row);
        if (r.registrationSha256 !== registrationSha256)
          return { status: 'RECOVERY_REQUIRED', attemptId: r.attemptId, sourceSha: r.sourceSha };
        if (
          row.phase === 'RECOVERY_REQUIRED' ||
          (row.phase === 'DEPLOYING' && r.leaseExpiresAt <= Date.now())
        )
          return { status: 'RECOVERY_REQUIRED', attemptId: r.attemptId, sourceSha: r.sourceSha };
        if (row.phase === 'DEPLOYING') {
          if (
            r.sourceSha !== i.request.sourceSha ||
            r.runId !== i.request.buildRunId ||
            r.artifactId !== i.request.artifactId ||
            r.artifactDigest !== i.request.artifactDigest ||
            r.releasingRunId !== i.releasingRunId ||
            r.releasingSha !== i.releasingSha ||
            !same(r.previous, previous)
          )
            return { status: 'CONFLICT' };
          return { status: 'IN_FLIGHT', attemptId: r.attemptId, sourceSha: r.sourceSha };
        }
        priorReceipt = this.receipt(row);
        if (priorReceipt.sourceSha === i.request.sourceSha) {
          return priorReceipt.runId === i.request.buildRunId &&
            priorReceipt.artifactId === i.request.artifactId &&
            priorReceipt.artifactDigest === i.request.artifactDigest
            ? { status: 'COMPLETED_CANDIDATE', receipt: priorReceipt }
            : { status: 'CONFLICT' };
        }
      } else if (this.hasHistory(gameId)) return { status: 'CONFLICT' };
      if (
        !this.priorMatches(previous, priorReceipt) ||
        this.hasHistory(gameId, i.request.sourceSha) ||
        (previous &&
          [previous.pointer.active, ...previous.pointer.retained].some(
            (v) => v.sha === i.request.sourceSha,
          ))
      )
        return { status: 'CONFLICT' };
      const record = staticFenceRecordSchema.parse({
        revision: (row?.revision ?? 0) + 1,
        profile: 'pgs-static-v1',
        gameId,
        ownerId: i.registration.ownerId,
        repoId: i.registration.repoId,
        repository: `progamestore-online/${gameId}`,
        registrationSha256,
        attemptId: crypto.randomUUID(),
        phase: 'DEPLOYING',
        leaseExpiresAt: Date.now() + leaseMs,
        sourceSha: i.request.sourceSha,
        runId: i.request.buildRunId,
        artifactId: i.request.artifactId,
        artifactDigest: i.request.artifactDigest,
        releasingRunId: i.releasingRunId,
        releasingSha: i.releasingSha,
        previous,
        priorReceipt,
      });
      const result = row
        ? this.storage.sql
            .exec(
              `UPDATE static_publish_attempts SET revision=?,phase='DEPLOYING',attempt_id=?,record_json=?,receipt_json=NULL
        WHERE game_id=? AND revision=? AND phase='DEPLOYED' AND attempt_id=? AND receipt_json=? RETURNING game_id`,
              record.revision,
              record.attemptId,
              JSON.stringify(record),
              gameId,
              row.revision,
              row.attempt_id,
              row.receipt_json,
            )
            .toArray()
        : this.storage.sql
            .exec(
              `INSERT INTO static_publish_attempts(game_id,revision,phase,attempt_id,record_json) VALUES (?,?,'DEPLOYING',?,?)
        ON CONFLICT DO NOTHING RETURNING game_id`,
              gameId,
              record.revision,
              record.attemptId,
              JSON.stringify(record),
            )
            .toArray();
      return result.length === 1 ? { status: 'ACQUIRED', record } : { status: 'CONFLICT' };
    });
  }
  async read(gameId: string): Promise<unknown> {
    const registration = this.registration(gameId);
    if (!registration) return null;
    const row = this.row(gameId);
    if (!row || row.phase !== 'DEPLOYING') return null;
    const r = this.record(row);
    return r.registrationSha256 === registration.registration_sha256 &&
      r.leaseExpiresAt > Date.now()
      ? r
      : null;
  }
  async hasActivated(gameId: string, sourceSha: string): Promise<boolean> {
    if (!this.registration(gameId)) throw Error('Static registration unavailable');
    return this.hasHistory(gameId, sha.parse(sourceSha));
  }
  async hasAnyActivation(gameId: string): Promise<boolean> {
    if (!this.registration(gameId)) throw Error('Static registration unavailable');
    return this.hasHistory(gameId);
  }
  async commitReceipt(
    expected: Readonly<StaticFenceRecord>,
    receipt: Readonly<StaticDurableReceipt>,
  ): Promise<boolean> {
    const r = staticFenceRecordSchema.parse(expected),
      q = staticDurableReceiptSchema.parse(receipt);
    return this.storage.transactionSync(() => {
      const registration = this.registration(r.gameId);
      if (!registration || registration.registration_sha256 !== r.registrationSha256) return false;
      const row = this.row(r.gameId);
      if (
        !row ||
        row.phase !== 'DEPLOYING' ||
        !same(this.record(row), r) ||
        r.leaseExpiresAt <= Date.now() ||
        this.hasHistory(r.gameId, r.sourceSha) ||
        !this.matchesReceipt(r, q) ||
        !this.priorMatches(r.previous, r.priorReceipt) ||
        (r.previous === null && this.hasHistory(r.gameId))
      )
        return false;
      // One transaction: immutable activation history and exact fence CAS.
      // If the CAS ever fails after history insertion, throw to roll back.
      const inserted = this.storage.sql
        .exec(
          'INSERT INTO static_publish_history(game_id,source_sha,attempt_id,receipt_json) VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING game_id',
          r.gameId,
          r.sourceSha,
          r.attemptId,
          JSON.stringify(q),
        )
        .toArray();
      if (inserted.length !== 1) return false;
      if (r.leaseExpiresAt <= Date.now())
        throw Error('Static receipt lease expired; history transaction rolled back');
      const updated = this.storage.sql
        .exec(
          `UPDATE static_publish_attempts SET revision=revision+1,phase='DEPLOYED',receipt_json=?
        WHERE game_id=? AND revision=? AND phase='DEPLOYING' AND attempt_id=? AND record_json=? RETURNING game_id`,
          JSON.stringify(q),
          r.gameId,
          r.revision,
          r.attemptId,
          JSON.stringify(r),
        )
        .toArray();
      if (updated.length !== 1)
        throw Error('Static receipt CAS failed; history transaction rolled back');
      return true;
    });
  }
  // Uncertain activation can only close the exact attempt into recovery,
  // never re-open a new lease or mark a game public. Expired attempts remain
  // blocked; no automatic renewal/abandonment/rollback is implemented.
  markRecoveryRequired(expected: Readonly<StaticFenceRecord>): boolean {
    const r = staticFenceRecordSchema.parse(expected);
    return this.storage.transactionSync(() => {
      const registration = this.registration(r.gameId);
      if (!registration || registration.registration_sha256 !== r.registrationSha256) return false;
      const row = this.row(r.gameId);
      if (!row || row.phase !== 'DEPLOYING' || !same(this.record(row), r)) return false;
      return (
        this.storage.sql
          .exec(
            `UPDATE static_publish_attempts SET revision=revision+1,phase='RECOVERY_REQUIRED'
        WHERE game_id=? AND revision=? AND attempt_id=? AND phase='DEPLOYING' AND record_json=? RETURNING game_id`,
            r.gameId,
            r.revision,
            r.attemptId,
            JSON.stringify(r),
          )
          .toArray().length === 1
      );
    });
  }
}
