import { DurableObject } from 'cloudflare:workers';
import { renderCreationFiles, retryRepositoryInitialization, runCreation } from './creation.js';
import {
  commitCreationFiles,
  createRepositoryFromTemplate,
  findGithubRepository,
  hasCreationCommit,
  listRepoFiles,
  readGithubRepository,
  readRepoFile,
} from './github.js';
import { type GitHubCredentialEnv, githubToken } from './github-app.js';
import type { LegacyAdoptionConfig } from './legacy-adoption.js';
import {
  adoptionState,
  knownLegacyGame,
  type LegacyAdoptionAudit,
  type LegacyAdoptionEvidence,
  type LegacyCreationRow,
  type LegacyGameRow,
  type LegacySnapshot,
  legacyAdoptionCanonical,
  legacyAdoptionDigest,
  loadLegacyAdoptionPolicy,
  validObservation,
} from './legacy-adoption-policy.js';
import { recoveryMaintenancePaused, recoveryPublicationIsolated } from './recovery-maintenance.js';
import type { Template } from './scaffold.js';
import {
  type StaticAdmissionIdentity,
  staticArtifactRegistrationSchema,
} from './static-artifact-admission.js';
import type { StaticDurableReceipt, StaticFenceRecord } from './static-registry-fence.js';
import type { StaticRegistryLedger } from './static-registry-ledger.js';
import {
  createConfiguredStaticRegistry,
  loadStaticOperatorRegistrations,
  type StaticRegistryWiringEnv,
  staticRegistryConfigured,
} from './static-registry-wiring.js';
import { installedStaticRuntime } from './static-runtime-contract.js';

import { loadRegistration } from './trusted-publisher.js';
import {
  exactRecoveryReceipt,
  type RecoveryEvidence,
  recoveryPolicy,
  repeatIsFresh,
} from './trusted-recovery.js';
import type { ReleaseEvidence, ReleaseReceipt, ReleaseState } from './trusted-release.js';

export interface GameRecord extends Record<string, string | null> {
  id: string;
  name: string;
  repo: string;
  ownerId: string | null;
  state: string;
  createdAt: string | null;
}

export type CreationStep = 'pending' | 'done' | 'already' | 'failed';
export type CreationState = 'running' | 'failed' | 'complete';

export type ReleaseAcquisitionResult =
  | { status: 'ACQUIRED'; attemptId: string; leaseExpiresAt: number }
  | { status: 'IN_FLIGHT'; attemptId: string; leaseExpiresAt: number }
  | { status: 'CONFLICT'; existingPhase: string }
  | { status: 'RECOVERY_REQUIRED'; attemptId: string | null; sha: string | null }
  | { status: 'COMPLETED'; receipt: ReleaseReceipt };

export interface CreationRecord extends Record<string, string | number | null> {
  creationId: string;
  gameId: string;
  name: string;
  template: string;
  description: string | null;
  category: string | null;
  ownerId: string;
  state: CreationState;
  reserveStep: CreationStep;
  repoStep: CreationStep;
  scaffoldStep: CreationStep;
  ownerStep: CreationStep;
  repoId: number | null;
  error: string | null;
}

const creationColumns = `creation_id AS creationId, game_id AS gameId, name, template, description, category,
  owner_id AS ownerId, state, reserve_step AS reserveStep, repo_step AS repoStep,
  scaffold_step AS scaffoldStep, owner_step AS ownerStep, repo_id AS repoId, error`;

export class GameRegistry extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT NOT NULL,
      owner_id TEXT, state TEXT NOT NULL, created_at TEXT
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS creations (
      creation_id TEXT PRIMARY KEY, game_id TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL, template TEXT NOT NULL, owner_id TEXT NOT NULL,
      state TEXT NOT NULL, reserve_step TEXT NOT NULL, repo_step TEXT NOT NULL,
      scaffold_step TEXT NOT NULL, owner_step TEXT NOT NULL, repo_id INTEGER, error TEXT
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS trusted_releases (
      game_id TEXT PRIMARY KEY, phase TEXT NOT NULL, artifact_sha TEXT,
      deployment_id TEXT, deployed_at TEXT, error TEXT
    )`);
    const releaseColumns = ctx.storage.sql
      .exec<{ name: string }>('PRAGMA table_info(trusted_releases)')
      .toArray();
    if (!releaseColumns.some((column) => column.name === 'attempt_id'))
      ctx.storage.sql.exec('ALTER TABLE trusted_releases ADD COLUMN attempt_id TEXT');
    if (!releaseColumns.some((column) => column.name === 'lease_expires_at'))
      ctx.storage.sql.exec('ALTER TABLE trusted_releases ADD COLUMN lease_expires_at INTEGER');
    if (!releaseColumns.some((column) => column.name === 'pending_evidence'))
      ctx.storage.sql.exec('ALTER TABLE trusted_releases ADD COLUMN pending_evidence TEXT');
    if (!releaseColumns.some((column) => column.name === 'evidence'))
      ctx.storage.sql.exec('ALTER TABLE trusted_releases ADD COLUMN evidence TEXT');
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS trusted_release_history (
      game_id TEXT NOT NULL, source_sha TEXT NOT NULL, receipt TEXT NOT NULL,
      successor_attempt_id TEXT NOT NULL, PRIMARY KEY(game_id, source_sha)
    )`);
    // Additional successor links are immutable; the original history row and its
    // first successor stay intact when a reviewed unpublished retry is abandoned.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS trusted_release_retry_links (
      attempt_id TEXT PRIMARY KEY, game_id TEXT NOT NULL, predecessor_sha TEXT NOT NULL,
      successor_sha TEXT NOT NULL
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS trusted_release_abandonments (
      attempt_id TEXT PRIMARY KEY, game_id TEXT NOT NULL, failed_sha TEXT NOT NULL,
      owner_id TEXT NOT NULL, confirmation_digest TEXT NOT NULL, evidence TEXT NOT NULL,
      abandoned_at TEXT NOT NULL
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS legacy_game_adoptions (
      game_id TEXT PRIMARY KEY COLLATE NOCASE, authorization_id TEXT NOT NULL UNIQUE,
      owner_id TEXT NOT NULL, repo_id INTEGER NOT NULL, template TEXT NOT NULL,
      creation_id TEXT NOT NULL, confirmation_digest TEXT NOT NULL,
      evidence TEXT NOT NULL, adopted_at TEXT NOT NULL
    )`);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_audit (user_id TEXT NOT NULL, action TEXT NOT NULL, outcome TEXT NOT NULL, created_at TEXT NOT NULL)`,
    );
    for (const table of ['games', 'creations']) {
      const fields = ctx.storage.sql
        .exec<{ name: string }>(`PRAGMA table_info(${table})`)
        .toArray();
      for (const field of ['description', 'category']) {
        if (!fields.some((column) => column.name === field))
          ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${field} TEXT`);
      }
    }
    const columns = ctx.storage.sql
      .exec<{ name: string }>('PRAGMA table_info(mcp_audit)')
      .toArray();
    for (const name of ['game_id', 'paths', 'path_count', 'commit_sha']) {
      if (!columns.some((column) => column.name === name))
        ctx.storage.sql.exec(
          `ALTER TABLE mcp_audit ADD COLUMN ${name} ${name === 'path_count' ? 'INTEGER' : 'TEXT'}`,
        );
    }
  }

  // Lazy isolated static tables, only through explicitly named internal
  // RPCs and validated optional private R2/operator registration. No static
  // initialization from the legacy GameRegistry constructor or existing APIs.
  private staticLedger?: StaticRegistryLedger;
  private requireStaticLedger(initialize = false): StaticRegistryLedger {
    const env = this.env as unknown as StaticRegistryWiringEnv;
    const runtime = installedStaticRuntime();
    if (!staticRegistryConfigured(env, runtime)) throw Error('Static registry unavailable');
    this.staticLedger ??=
      createConfiguredStaticRegistry(this.ctx.storage, env, runtime, initialize) ?? undefined;
    if (!this.staticLedger) throw Error('Static registry unavailable');
    return this.staticLedger;
  }
  // Future trusted operator/creation path only; never an MCP/HTTP registration
  // action. Requires matching completed template-static ownership + policy.
  async staticRegisterReviewedGame(input: unknown) {
    const reg = staticArtifactRegistrationSchema.parse(input);
    const env = this.env as unknown as StaticRegistryWiringEnv;
    const approved = loadStaticOperatorRegistrations(env)?.get(reg.gameId);
    if (!approved || JSON.stringify(approved) !== JSON.stringify(reg))
      throw Error('Static registration unavailable');
    return this.requireStaticLedger(true).registerReviewedGame(reg);
  }
  async staticReadRegistration(gameId: string) {
    return this.requireStaticLedger().readRegistration(gameId);
  }
  async staticReleaseStatus(gameId: string) {
    return this.requireStaticLedger().status(gameId);
  }
  async staticClaimVerified(identity: StaticAdmissionIdentity) {
    return this.requireStaticLedger().claimVerified(identity);
  }
  async staticMarkRecoveryRequired(expected: StaticFenceRecord) {
    return this.requireStaticLedger().markRecoveryRequired(expected);
  }
  async staticReadFence(gameId: string) {
    return this.requireStaticLedger().read(gameId);
  }
  async staticHasActivated(gameId: string, sourceSha: string) {
    return this.requireStaticLedger().hasActivated(gameId, sourceSha);
  }
  async staticHasAnyActivation(gameId: string) {
    return this.requireStaticLedger().hasAnyActivation(gameId);
  }
  async staticCommitReceipt(expected: StaticFenceRecord, receipt: StaticDurableReceipt) {
    return this.requireStaticLedger().commitReceipt(expected, receipt);
  }

  /** Read actual registry rows, not the synthetic legacy catalog fallback. */
  async legacyAdoptionSnapshot(gameId: string): Promise<LegacySnapshot> {
    return this.readLegacyAdoptionSnapshot(gameId);
  }

  private readLegacyAdoptionSnapshot(gameId: string): LegacySnapshot {
    if (!knownLegacyGame(gameId)) throw new Error('Legacy adoption not available');
    const sql = this.ctx.storage.sql;
    const games = sql
      .exec<LegacyGameRow & Record<string, string | null>>(
        `SELECT id,name,repo,owner_id AS ownerId,state,created_at AS createdAt,description,category
       FROM games WHERE lower(id)=?`,
        gameId,
      )
      .toArray();
    const creations = sql
      .exec<LegacyCreationRow & Record<string, string | number | null>>(
        `SELECT ${creationColumns} FROM creations WHERE game_id=? COLLATE NOCASE`,
        gameId,
      )
      .toArray();
    const releases = sql
      .exec('SELECT game_id FROM trusted_releases WHERE lower(game_id)=?', gameId)
      .toArray();
    const audits = sql
      .exec<LegacyAdoptionAudit & Record<string, string | number>>(
        `SELECT game_id AS gameId,owner_id AS ownerId,authorization_id AS authorizationId,
       confirmation_digest AS confirmationDigest,creation_id AS creationId,repo_id AS repoId,template
       FROM legacy_game_adoptions WHERE game_id=? COLLATE NOCASE`,
        gameId,
      )
      .toArray();
    if (games.length > 1 || creations.length > 1 || audits.length > 1)
      throw new Error('Legacy adoption state changed');
    return {
      game: games[0] ?? null,
      creation: creations[0] ?? null,
      releaseExists: releases.length > 0,
      audit: audits[0] ?? null,
    };
  }

  /** Exact internal one-time CAS. No external I/O, repo/scaffold or provider mutation. */
  async adoptLegacyGame(
    evidence: LegacyAdoptionEvidence,
    confirmationDigest: string,
  ): Promise<{ status: 'ADOPTED' | 'ALREADY_ADOPTED'; creationId: string }> {
    const config = this.env as LegacyAdoptionConfig;
    const policy = loadLegacyAdoptionPolicy(config);
    if (
      !policy ||
      config.MCP_READ_ONLY === '1' ||
      evidence.gameId !== policy.gameId ||
      evidence.ownerId !== policy.ownerId ||
      evidence.authorizationId !== policy.authorizationId ||
      evidence.repoId !== policy.repoId ||
      evidence.template !== policy.template ||
      !validObservation(evidence.observedAt, policy, Date.now()) ||
      evidence.github.repoId !== policy.repoId ||
      evidence.github.repoOwnerId !== policy.repoOwnerId ||
      evidence.github.sourceSha !== policy.baseline.sourceSha ||
      evidence.github.adminMode !== policy.admin.mode ||
      evidence.github.adminLogin !== policy.admin.login ||
      evidence.github.adminUserId !== policy.admin.userId ||
      evidence.github.adminEvidenceDigest !== policy.admin.evidenceDigest ||
      legacyAdoptionCanonical(evidence.baseline) !== legacyAdoptionCanonical(policy.baseline) ||
      evidence.policyDigest !== (await legacyAdoptionDigest(policy)) ||
      !/^sha256:[a-f0-9]{64}$/.test(confirmationDigest) ||
      (await legacyAdoptionDigest(evidence)) !== confirmationDigest
    )
      throw new Error('Legacy adoption confirmation mismatch');
    const registration = loadRegistration(config, policy.gameId);
    if (
      !registration ||
      registration.repoId !== policy.repoId ||
      registration.repoOwnerId !== policy.repoOwnerId ||
      registration.target.routeId !== policy.baseline.routeId ||
      evidence.target.accountId !== registration.target.accountId ||
      evidence.target.workerName !== registration.target.workerName ||
      evidence.target.zoneId !== registration.target.zoneId ||
      evidence.target.routeId !== registration.target.routeId ||
      evidence.target.routePattern !== registration.target.routePattern ||
      (await legacyAdoptionDigest(registration.target)) !== policy.baseline.targetDigest ||
      (await legacyAdoptionDigest(registration)) !== evidence.registrationDigest
    )
      throw new Error('Legacy target registration changed');
    const known = knownLegacyGame(policy.gameId)!;
    return this.ctx.storage.transactionSync(() => {
      // Recheck expiry and exact rows after all asynchronous work.
      if (!validObservation(evidence.observedAt, policy, Date.now()))
        throw new Error('Legacy adoption confirmation expired');
      const current = this.readLegacyAdoptionSnapshot(policy.gameId);
      const state = adoptionState(current, policy);
      if (state === 'ALREADY_ADOPTED') {
        if (current.audit!.confirmationDigest !== confirmationDigest)
          throw new Error('Legacy adoption confirmation mismatch');
        return { status: 'ALREADY_ADOPTED' as const, creationId: current.audit!.creationId };
      }
      if (legacyAdoptionCanonical(current) !== legacyAdoptionCanonical(evidence.snapshot))
        throw new Error('Legacy adoption state changed');
      const sql = this.ctx.storage.sql;
      const g = current.game;
      const gameRows = g
        ? sql
            .exec(
              `UPDATE games SET owner_id=? WHERE id=? AND owner_id IS NULL AND repo=? RETURNING id`,
              policy.ownerId,
              g.id,
              known.repo,
            )
            .toArray()
        : sql
            .exec(
              `INSERT INTO games(id,name,repo,owner_id,state,created_at,description,category)
            VALUES(?,?,?,?,'ready',datetime('now'),NULL,NULL) RETURNING id`,
              known.id,
              known.name,
              known.repo,
              policy.ownerId,
            )
            .toArray();
      if (gameRows.length !== 1) throw new Error('Legacy ownership changed');
      const creationId = current.creation?.creationId ?? crypto.randomUUID();
      if (!current.creation) {
        const created = sql
          .exec(
            `INSERT INTO creations
          (creation_id,game_id,name,template,owner_id,state,reserve_step,repo_step,scaffold_step,owner_step,repo_id,error,description,category)
          VALUES(?,?,?,?,?,'complete','done','already','already','done',?,NULL,?,?) RETURNING creation_id`,
            creationId,
            known.id,
            g?.name ?? known.name,
            policy.template,
            policy.ownerId,
            policy.repoId,
            g?.description ?? null,
            g?.category ?? null,
          )
          .toArray();
        if (created.length !== 1) throw new Error('Legacy creation record changed');
      }
      sql.exec(
        `INSERT INTO legacy_game_adoptions
        (game_id,authorization_id,owner_id,repo_id,template,creation_id,confirmation_digest,evidence,adopted_at)
        VALUES(?,?,?,?,?,?,?,?,datetime('now'))`,
        policy.gameId,
        policy.authorizationId,
        policy.ownerId,
        policy.repoId,
        policy.template,
        creationId,
        confirmationDigest,
        legacyAdoptionCanonical(evidence),
      );
      sql.exec(
        `INSERT INTO mcp_audit (user_id,action,outcome,created_at,game_id,commit_sha)
        VALUES(?,'confirm_legacy_adoption','success',datetime('now'),?,?)`,
        policy.ownerId,
        policy.gameId,
        policy.baseline.sourceSha,
      );
      return { status: 'ADOPTED' as const, creationId };
    });
  }

  /** Atomically reserve a new id or claim a failed reservation belonging to this owner. */
  async reserveCreation(input: {
    gameId: string;
    name: string;
    template: string;
    description?: string;
    category?: string;
    ownerId: string;
  }): Promise<CreationRecord> {
    const rows = this.ctx.storage.sql
      .exec<CreationRecord>(
        `INSERT INTO creations
        (creation_id, game_id, name, template, description, category, owner_id, state, reserve_step, repo_step, scaffold_step, owner_step)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'running', 'done', 'pending', 'pending', 'pending'
       WHERE NOT EXISTS (SELECT 1 FROM games WHERE id = ? COLLATE NOCASE)
          OR EXISTS (SELECT 1 FROM creations WHERE game_id = ? COLLATE NOCASE
                     AND owner_id = ? AND state = 'failed')
       ON CONFLICT(game_id) DO UPDATE SET state = 'running', error = NULL
       WHERE creations.owner_id = excluded.owner_id AND creations.state = 'failed'
       RETURNING ${creationColumns}`,
        crypto.randomUUID(),
        input.gameId,
        input.name,
        input.template,
        input.description ?? null,
        input.category ?? null,
        input.ownerId,
        input.gameId,
        input.gameId,
        input.ownerId,
      )
      .toArray();
    if (!rows.length) throw new Error('Game ID is already reserved or recorded');
    return rows[0];
  }

  async startCreation(input: {
    gameId: string;
    name: string;
    template: string;
    description?: string;
    category?: string;
    ownerId: string;
  }): Promise<CreationRecord> {
    // Schedule first so a failed alarm write cannot leave a permanently running reservation.
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    return this.reserveCreation(input);
  }

  async alarm(): Promise<void> {
    const env = this.env as GitHubCredentialEnv & { MCP_READ_ONLY?: string };
    const installationToken = () => githubToken(env);
    const pending = this.ctx.storage.sql
      .exec<CreationRecord>(
        `SELECT ${creationColumns} FROM creations WHERE state = 'running' ORDER BY rowid`,
      )
      .toArray();
    for (const record of pending) {
      const repo = `progamestore-online/${record.gameId}`;
      await runCreation(record, {
        save: async (current) => this.updateCreation(current.creationId, current),
        findRepository: async (id) => {
          if (env.MCP_READ_ONLY === '1') throw new Error('MCP is read-only');
          return findGithubRepository(id, await installationToken());
        },
        createRepository: async (current) => {
          let status: number;
          try {
            status = (
              await fetch(`https://${current.gameId}.progamestore.online/`, { redirect: 'manual' })
            ).status;
          } catch {
            throw new Error('Unable to check game address');
          }
          if (![521, 522, 523, 530].includes(status))
            throw new Error('Game address already answers');
          return createRepositoryFromTemplate(
            current.gameId,
            current.template,
            current.creationId,
            await installationToken(),
          );
        },
        ensureScaffold: async (current) => {
          const repoToken = await githubToken(env, current.gameId, fetch, Date.now(), 'scaffold');
          if (current.repoId === null) throw new Error('Missing repository identity');
          return retryRepositoryInitialization(
            current.repoId,
            () => readGithubRepository(repo, repoToken),
            async () => {
              if (await hasCreationCommit(repo, current.creationId, repoToken)) return 'already';
              const paths = await listRepoFiles(repo, repoToken);
              const required = [
                'package.json',
                'web/package.json',
                'web/index.html',
                'web/src/App.tsx',
                'CLAUDE.md',
                'LICENSE',
              ];
              const source: Record<string, string> = {};
              for (const path of required) {
                const file = await readRepoFile(repo, path, repoToken);
                if (file.encoding !== 'utf-8') throw new Error('Template file is not UTF-8 text');
                source[path] = file.content;
              }
              const rendered = renderCreationFiles(
                source,
                current.gameId,
                current.name,
                current.template as Template,
              );
              if (!paths.includes('.github/workflows/ci.yml'))
                delete rendered['.github/workflows/ci.yml'];
              const changes = Object.entries(rendered).map(([path, content]) => ({
                path,
                content,
              }));
              if (current.repoId === null) throw new Error('Missing repository identity');
              await commitCreationFiles(
                repo,
                current.repoId,
                changes,
                repoToken,
                current.creationId,
              );
              return 'done';
            },
          );
        },
        ensureOwner: async (current) => {
          const identity = await readGithubRepository(
            repo,
            await githubToken(env, current.gameId, fetch, Date.now(), 'read'),
          );
          if (identity.id !== current.repoId) throw new Error('Repository identity changed');
          const rows = this.ctx.storage.sql
            .exec<GameRecord>(
              `INSERT INTO games(id, name, repo, owner_id, state, created_at, description, category)
             VALUES (?, ?, ?, ?, 'ready', ?, ?, ?) ON CONFLICT(id) DO NOTHING
             RETURNING id, name, repo, owner_id AS ownerId, state, created_at AS createdAt`,
              current.gameId,
              current.name,
              repo,
              current.ownerId,
              new Date().toISOString(),
              record.description,
              record.category,
            )
            .toArray();
          if (rows.length) return 'done';
          const existing = this.ctx.storage.sql
            .exec<GameRecord>(
              `SELECT id, name, repo, owner_id AS ownerId, state, created_at AS createdAt FROM games WHERE id = ?`,
              current.gameId,
            )
            .toArray()[0];
          if (!existing || existing.ownerId !== current.ownerId || existing.repo !== repo)
            throw new Error('Game ownership conflict');
          return 'already';
        },
      });
    }
  }

  async getCreation(creationId: string): Promise<CreationRecord | null> {
    return (
      this.ctx.storage.sql
        .exec<CreationRecord>(
          `SELECT ${creationColumns} FROM creations WHERE creation_id = ?`,
          creationId,
        )
        .toArray()[0] ?? null
    );
  }

  async updateCreation(
    creationId: string,
    update: {
      state: CreationState;
      reserveStep: CreationStep;
      repoStep: CreationStep;
      scaffoldStep: CreationStep;
      ownerStep: CreationStep;
      repoId: number | null;
      error: string | null;
    },
  ): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec(
        `UPDATE creations SET state = ?, reserve_step = ?, repo_step = ?, scaffold_step = ?,
       owner_step = ?, repo_id = ?, error = ? WHERE creation_id = ? RETURNING creation_id`,
        update.state,
        update.reserveStep,
        update.repoStep,
        update.scaffoldStep,
        update.ownerStep,
        update.repoId,
        update.error,
        creationId,
      )
      .toArray();
    if (!rows.length) throw new Error('Unknown creation');
  }

  private recoveryPredecessor(
    gameId: string,
    failedSha: string,
    attemptId: string,
  ): ReleaseReceipt | null {
    const rows = this.ctx.storage.sql
      .exec<{ sourceSha: string; receipt: string }>(
        `SELECT h.source_sha AS sourceSha, h.receipt FROM trusted_release_history h
      WHERE h.game_id = ? AND (h.successor_attempt_id = ? OR EXISTS (
        SELECT 1 FROM trusted_release_retry_links l WHERE l.attempt_id = ?
        AND l.game_id = h.game_id AND l.predecessor_sha = h.source_sha AND l.successor_sha = ?))`,
        gameId,
        attemptId,
        attemptId,
        failedSha,
      )
      .toArray();
    if (rows.length !== 1) return null;
    try {
      const receipt = JSON.parse(rows[0].receipt) as ReleaseReceipt;
      return receipt.sha === rows[0].sourceSha && receipt.sha !== failedSha && receipt.evidence
        ? receipt
        : null;
    } catch {
      return null;
    }
  }

  /** A restored current receipt may acquire a fresh successor only when all
   * prior successor links have exact immutable abandonment audits. */
  private restoredRecoveryFloor(
    gameId: string,
    ownerId: string,
    receipt: ReleaseReceipt,
  ): string | null | undefined {
    const sql = this.ctx.storage.sql;
    const history = sql
      .exec<{ receipt: string; attemptId: string }>(
        'SELECT receipt, successor_attempt_id AS attemptId FROM trusted_release_history WHERE game_id = ? AND source_sha = ?',
        gameId,
        receipt.sha,
      )
      .toArray()[0];
    if (!history) return undefined;
    if (history.receipt !== JSON.stringify(receipt)) return null;
    const retryLinks = sql
      .exec<{ attemptId: string; successorSha: string }>(
        'SELECT attempt_id AS attemptId, successor_sha AS successorSha FROM trusted_release_retry_links WHERE game_id = ? AND predecessor_sha = ? ORDER BY rowid',
        gameId,
        receipt.sha,
      )
      .toArray();
    let floor: string | null = null;
    for (const link of [{ attemptId: history.attemptId, successorSha: null }, ...retryLinks]) {
      const abandonment = sql
        .exec<{ evidence: string; failedSha: string; ownerId: string }>(
          'SELECT evidence, failed_sha AS failedSha, owner_id AS ownerId FROM trusted_release_abandonments WHERE attempt_id = ? AND game_id = ?',
          link.attemptId,
          gameId,
        )
        .toArray()[0];
      if (
        !abandonment ||
        abandonment.ownerId !== ownerId ||
        (link.successorSha !== null && link.successorSha !== abandonment.failedSha)
      )
        return null;
      try {
        const evidence = JSON.parse(abandonment.evidence) as RecoveryEvidence;
        if (
          evidence.gameId !== gameId ||
          evidence.ownerId !== ownerId ||
          evidence.attemptId !== link.attemptId ||
          evidence.failedSha !== abandonment.failedSha ||
          !evidence.repeat ||
          !exactRecoveryReceipt(evidence.repeat.priorReceipt, evidence.baseline) ||
          JSON.stringify(evidence.repeat.priorReceipt) !== history.receipt ||
          !/^[a-f0-9]{40}$/.test(evidence.repeat.currentMainSha) ||
          evidence.repeat.currentMainSha === evidence.failedSha ||
          evidence.repeat.currentMainSha === receipt.sha
        )
          return null;
        floor = evidence.repeat.currentMainSha;
      } catch {
        return null;
      }
    }
    return floor;
  }

  async getRelease(gameId: string): Promise<ReleaseState | null> {
    const row = this.ctx.storage.sql
      .exec<{
        gameId: string;
        ownerId: string;
        repo: string;
        template: string;
        repoId: number;
        phase: 'CREATED' | 'DEPLOYING' | 'DEPLOYED' | 'RECOVERY_REQUIRED';
        artifactSha: string | null;
        deploymentId: string | null;
        deployedAt: string | null;
        evidence: string | null;
        attemptId: string | null;
        leaseExpiresAt: number | null;
        pendingEvidence: string | null;
        priorReceipt: number;
        error: string | null;
      }>(
        `SELECT c.game_id AS gameId, c.owner_id AS ownerId, g.repo, c.template, c.repo_id AS repoId,
      COALESCE(r.phase, 'CREATED') AS phase, r.artifact_sha AS artifactSha,
      r.deployment_id AS deploymentId, r.deployed_at AS deployedAt, r.evidence, r.attempt_id AS attemptId, r.lease_expires_at AS leaseExpiresAt, r.pending_evidence AS pendingEvidence, r.error, EXISTS(SELECT 1 FROM trusted_release_history h WHERE h.game_id=c.game_id) AS priorReceipt
      FROM creations c JOIN games g ON g.id = c.game_id AND g.owner_id = c.owner_id
      LEFT JOIN trusted_releases r ON r.game_id = c.game_id
      WHERE c.game_id = ? AND c.owner_step IN ('done', 'already') AND c.repo_id IS NOT NULL`,
        gameId,
      )
      .toArray()[0];
    if (!row) return null;
    const receipt: ReleaseReceipt | null =
      row.phase === 'DEPLOYED' && row.artifactSha && row.deploymentId && row.deployedAt
        ? {
            sha: row.artifactSha,
            deploymentId: row.deploymentId,
            deployedAt: row.deployedAt,
            source: 'automatic',
            ...(row.evidence ? { evidence: JSON.parse(row.evidence) } : {}),
          }
        : null;
    return {
      ...row,
      receipt,
      hasPriorReceipt: row.priorReceipt === 1,
      ...(row.phase === 'RECOVERY_REQUIRED' && row.attemptId && row.artifactSha
        ? { recoveryPredecessor: this.recoveryPredecessor(gameId, row.artifactSha, row.attemptId) }
        : {}),
      ...(receipt
        ? { restoredRecoveryFloorSha: this.restoredRecoveryFloor(gameId, row.ownerId, receipt) }
        : {}),
      pendingEvidence: row.pendingEvidence ? JSON.parse(row.pendingEvidence) : null,
    };
  }

  async beginRelease(
    gameId: string,
    ownerId: string,
    sha: string,
    expectedPrevious?: ReleaseReceipt,
    expectedRecoveryFloorSha?: string | null,
  ): Promise<ReleaseAcquisitionResult> {
    const target = await this.getRelease(gameId);
    if (!target || target.ownerId !== ownerId) throw new Error('Release target not allowed');
    if (recoveryMaintenancePaused(this.env, gameId))
      return { status: 'CONFLICT', existingPhase: 'RECOVERY_MAINTENANCE' };
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (recoveryMaintenancePaused(this.env, gameId))
        return { status: 'CONFLICT', existingPhase: 'RECOVERY_MAINTENANCE' };
      // An explicitly abandoned unpublished source can never be blindly retried.
      if (
        sql
          .exec(
            'SELECT attempt_id FROM trusted_release_abandonments WHERE game_id = ? AND failed_sha = ? LIMIT 1',
            gameId,
            sha,
          )
          .toArray().length
      )
        return { status: 'CONFLICT', existingPhase: 'ABANDONED' };
      const current = sql
        .exec<{
          phase: string;
          sha: string | null;
          attemptId: string | null;
          leaseExpiresAt: number | null;
          deploymentId: string | null;
          deployedAt: string | null;
          evidence: string | null;
          now: number;
        }>(
          `SELECT phase, artifact_sha AS sha, attempt_id AS attemptId, lease_expires_at AS leaseExpiresAt, deployment_id AS deploymentId, deployed_at AS deployedAt, evidence, unixepoch('now') AS now FROM trusted_releases WHERE game_id = ?`,
          gameId,
        )
        .toArray()[0];
      if (current?.phase === 'RECOVERY_REQUIRED')
        return { status: 'RECOVERY_REQUIRED', attemptId: current.attemptId, sha: current.sha };
      if (
        current?.phase === 'DEPLOYING' &&
        (current.leaseExpiresAt === null ||
          current.leaseExpiresAt <= current.now ||
          !current.attemptId)
      ) {
        sql.exec(
          "UPDATE trusted_releases SET phase = 'RECOVERY_REQUIRED', error = 'Provider reconciliation required' WHERE game_id = ?",
          gameId,
        );
        return { status: 'RECOVERY_REQUIRED', attemptId: current.attemptId, sha: current.sha };
      }
      if (
        current?.phase === 'DEPLOYED' &&
        current.sha === sha &&
        current.deploymentId &&
        current.deployedAt
      ) {
        const receipt: ReleaseReceipt = {
          sha,
          deploymentId: current.deploymentId,
          deployedAt: current.deployedAt,
          source: 'automatic',
          ...(current.evidence ? { evidence: JSON.parse(current.evidence) } : {}),
        };
        if (this.restoredRecoveryFloor(gameId, ownerId, receipt) !== undefined)
          return { status: 'CONFLICT', existingPhase: 'HISTORICAL' };
        return { status: 'COMPLETED', receipt };
      }
      if (current?.phase === 'DEPLOYING' && current.sha !== sha)
        return { status: 'CONFLICT', existingPhase: current.phase };
      if (
        current?.phase === 'DEPLOYING' &&
        current.leaseExpiresAt !== null &&
        current.leaseExpiresAt > current.now &&
        current.attemptId
      )
        return {
          status: 'IN_FLIGHT',
          attemptId: current.attemptId,
          leaseExpiresAt: current.leaseExpiresAt,
        };
      // Only the production handler may transition a completed generation, using
      // the exact independently verified previous receipt read before this CAS.
      if (
        sql
          .exec(
            'SELECT source_sha FROM trusted_release_history WHERE game_id = ? AND source_sha = ?',
            gameId,
            sha,
          )
          .toArray().length
      )
        return { status: 'CONFLICT', existingPhase: 'HISTORICAL' };
      const attemptId = crypto.randomUUID();
      if (current?.phase === 'DEPLOYED') {
        if (
          !expectedPrevious?.evidence ||
          !current.evidence ||
          expectedPrevious.source !== 'automatic' ||
          expectedPrevious.sha !== current.sha ||
          expectedPrevious.deploymentId !== current.deploymentId ||
          expectedPrevious.deployedAt !== current.deployedAt ||
          JSON.stringify(expectedPrevious.evidence) !== current.evidence
        )
          return { status: 'CONFLICT', existingPhase: current.phase };
        const floor = this.restoredRecoveryFloor(gameId, ownerId, expectedPrevious);
        if (floor === null || floor !== expectedRecoveryFloorSha)
          return { status: 'CONFLICT', existingPhase: 'HISTORICAL' };
        if (floor === undefined) {
          sql.exec(
            'INSERT INTO trusted_release_history(game_id, source_sha, receipt, successor_attempt_id) VALUES (?, ?, ?, ?)',
            gameId,
            current.sha,
            JSON.stringify(expectedPrevious),
            attemptId,
          );
        } else {
          sql.exec(
            'INSERT INTO trusted_release_retry_links(attempt_id, game_id, predecessor_sha, successor_sha) VALUES (?, ?, ?, ?)',
            attemptId,
            gameId,
            current.sha,
            sha,
          );
        }
      } else if (
        expectedPrevious ||
        expectedRecoveryFloorSha !== undefined ||
        (current && current.phase !== 'CREATED')
      ) {
        return { status: 'CONFLICT', existingPhase: current?.phase ?? 'CREATED' };
      }
      const row = sql
        .exec<{ leaseExpiresAt: number }>(
          `INSERT INTO trusted_releases(game_id, phase, artifact_sha, attempt_id, lease_expires_at)
         VALUES (?, 'DEPLOYING', ?, ?, unixepoch('now') + 300)
         ON CONFLICT(game_id) DO UPDATE SET phase = 'DEPLOYING', artifact_sha = excluded.artifact_sha,
         attempt_id = excluded.attempt_id, lease_expires_at = excluded.lease_expires_at,
         deployment_id = NULL, deployed_at = NULL, evidence = NULL, pending_evidence = NULL, error = NULL RETURNING lease_expires_at AS leaseExpiresAt`,
          gameId,
          sha,
          attemptId,
        )
        .toArray()[0];
      if (!row) throw new Error('Release acquisition failed');
      return {
        status: 'ACQUIRED',
        attemptId,
        leaseExpiresAt: row.leaseExpiresAt,
      };
    });
  }

  /** Read the fence immediately before changing traffic; stale attempts cannot activate. */
  async assertReleaseAttempt(gameId: string, sha: string, attemptId: string): Promise<void> {
    if (recoveryMaintenancePaused(this.env, gameId))
      throw new Error('STALE_ATTEMPT: Game recovery maintenance');
    const rows = this.ctx.storage.sql
      .exec(
        "SELECT game_id FROM trusted_releases WHERE game_id = ? AND artifact_sha = ? AND attempt_id = ? AND phase = 'DEPLOYING' AND lease_expires_at > unixepoch('now')",
        gameId,
        sha,
        attemptId,
      )
      .toArray();
    if (rows.length !== 1) throw new Error('STALE_ATTEMPT: Release state changed');
  }

  /** Persist the authentic uploaded version immediately before activation, once per fence. */
  async recordReleaseVersion(
    gameId: string,
    sha: string,
    attemptId: string,
    evidence: ReleaseEvidence,
  ): Promise<void> {
    if (recoveryMaintenancePaused(this.env, gameId))
      throw new Error('STALE_ATTEMPT: Game recovery maintenance');
    const rows = this.ctx.storage.sql
      .exec(
        "UPDATE trusted_releases SET pending_evidence = ? WHERE game_id = ? AND artifact_sha = ? AND attempt_id = ? AND phase = 'DEPLOYING' AND lease_expires_at > unixepoch('now') AND pending_evidence IS NULL RETURNING game_id",
        JSON.stringify(evidence),
        gameId,
        sha,
        attemptId,
      )
      .toArray();
    if (rows.length !== 1) throw new Error('STALE_ATTEMPT: Release state changed');
  }

  /** Commit a readback-only reconciliation against the original version checkpoint. */
  async reconcileRelease(
    gameId: string,
    sha: string,
    attemptId: string,
    receipt: ReleaseReceipt,
  ): Promise<void> {
    if (recoveryMaintenancePaused(this.env, gameId))
      throw new Error('STALE_ATTEMPT: Game recovery maintenance');
    if (
      !receipt.evidence ||
      receipt.sha !== sha ||
      receipt.source !== 'automatic' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        receipt.deploymentId,
      ) ||
      receipt.evidence.versionId === receipt.deploymentId ||
      !Number.isFinite(Date.parse(receipt.deployedAt))
    )
      throw new Error('Invalid recovery receipt');
    const rows = this.ctx.storage.sql
      .exec(
        "UPDATE trusted_releases SET phase = 'DEPLOYED', deployment_id = ?, deployed_at = ?, evidence = pending_evidence, pending_evidence = NULL, error = NULL, lease_expires_at = NULL, attempt_id = NULL WHERE game_id = ? AND artifact_sha = ? AND attempt_id = ? AND phase = 'RECOVERY_REQUIRED' AND pending_evidence = ? RETURNING game_id",
        receipt.deploymentId,
        receipt.deployedAt,
        gameId,
        sha,
        attemptId,
        JSON.stringify(receipt.evidence),
      )
      .toArray();
    if (rows.length !== 1) throw new Error('STALE_ATTEMPT: Release state changed');
  }

  async finishRelease(
    gameId: string,
    sha: string,
    attemptId: string,
    receipt: ReleaseReceipt,
  ): Promise<void> {
    if (
      receipt.sha !== sha ||
      receipt.source !== 'automatic' ||
      !receipt.deploymentId ||
      !Number.isFinite(Date.parse(receipt.deployedAt))
    )
      throw new Error('Invalid release receipt');
    const rows = this.ctx.storage.sql
      .exec(
        `UPDATE trusted_releases SET phase = 'DEPLOYED', deployment_id = ?, deployed_at = ?, evidence = ?, pending_evidence = NULL, error = NULL, lease_expires_at = NULL, attempt_id = NULL
      WHERE game_id = ? AND phase = 'DEPLOYING' AND artifact_sha = ? AND attempt_id = ? AND lease_expires_at > unixepoch('now') AND (pending_evidence IS NULL AND ? IS NULL OR pending_evidence = ?) RETURNING game_id`,
        receipt.deploymentId,
        receipt.deployedAt,
        receipt.evidence ? JSON.stringify(receipt.evidence) : null,
        gameId,
        sha,
        attemptId,
        receipt.evidence ? JSON.stringify(receipt.evidence) : null,
        receipt.evidence ? JSON.stringify(receipt.evidence) : null,
      )
      .toArray();
    if (!rows.length) throw new Error('STALE_ATTEMPT: Release state changed');
  }

  async failRelease(gameId: string, sha: string, attemptId: string): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec(
        `UPDATE trusted_releases SET phase = 'RECOVERY_REQUIRED', error = 'Provider reconciliation required', lease_expires_at = NULL
      WHERE game_id = ? AND phase = 'DEPLOYING' AND artifact_sha = ? AND attempt_id = ? AND lease_expires_at > unixepoch('now') RETURNING game_id`,
        gameId,
        sha,
        attemptId,
      )
      .toArray();
    if (!rows.length) throw new Error('STALE_ATTEMPT: Release state changed');
  }

  /** Exact owner-verified unpublished attempt CAS and immutable audit. No provider I/O. */
  async abandonUnpublishedRelease(
    evidence: RecoveryEvidence,
    confirmationDigest: string,
  ): Promise<void> {
    const flags = this.env as {
      TRUSTED_PUBLISHER_ENABLED?: string;
      TRUSTED_PUBLISHER_RECOVERY_GAME_ID?: string;
      MCP_READ_ONLY?: string;
      TRUSTED_PUBLISHER_RECOVERY?: string;
    };
    const policy = recoveryPolicy(flags);
    if (
      !recoveryPublicationIsolated(flags, evidence.gameId) ||
      evidence.maintenanceGameId !== flags.TRUSTED_PUBLISHER_RECOVERY_GAME_ID ||
      flags.MCP_READ_ONLY === '1' ||
      !policy ||
      policy.gameId !== evidence.gameId ||
      policy.failedSha !== evidence.failedSha ||
      policy.releaseRunId !== evidence.releaseRunId ||
      policy.buildRunId !== evidence.buildRunId ||
      policy.artifactId !== evidence.artifactId ||
      policy.artifactDigest !== evidence.artifactDigest ||
      JSON.stringify(policy.baseline) !== JSON.stringify(evidence.baseline) ||
      Boolean(policy.repeat) !== Boolean(evidence.repeat) ||
      (policy.repeat &&
        (!evidence.repeat ||
          policy.repeat.currentMainSha !== evidence.repeat.currentMainSha ||
          policy.repeat.reviewedAt !== evidence.repeat.reviewedAt ||
          policy.repeat.expiresAt !== evidence.repeat.expiresAt ||
          !repeatIsFresh(policy.repeat, Date.now()) ||
          !exactRecoveryReceipt(evidence.repeat.priorReceipt, evidence.baseline))) ||
      !evidence.ownerId ||
      !/^[a-f0-9]{40}$/.test(evidence.failedSha) ||
      !/^[0-9a-f-]{36}$/i.test(evidence.attemptId) ||
      !/^sha256:[a-f0-9]{64}$/.test(confirmationDigest)
    )
      throw new Error('Recovery not allowed');
    const encoded = JSON.stringify(evidence);
    const hash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(encoded)),
    );
    if (
      `sha256:${Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')}` !==
      confirmationDigest
    )
      throw new Error('Recovery confirmation mismatch');
    if (evidence.gate.source === 'operator-attested') {
      const observed = Date.parse(evidence.gate.observedAt ?? '');
      if (!Number.isFinite(observed) || observed > Date.now() || Date.now() - observed > 5 * 60_000)
        throw new Error('Recovery attestation expired');
    } else if (evidence.gate.source !== 'app') throw new Error('Recovery gate unverified');
    this.ctx.storage.transactionSync(() => {
      if (
        !recoveryPublicationIsolated(flags, evidence.gameId) ||
        evidence.maintenanceGameId !== flags.TRUSTED_PUBLISHER_RECOVERY_GAME_ID
      )
        throw new Error('Recovery not allowed');
      const sql = this.ctx.storage.sql;
      const repeat = evidence.repeat;
      const prior = repeat
        ? this.recoveryPredecessor(evidence.gameId, evidence.failedSha, evidence.attemptId)
        : null;
      if (
        repeat &&
        (!prior ||
          JSON.stringify(prior) !== JSON.stringify(repeat.priorReceipt) ||
          !exactRecoveryReceipt(prior, evidence.baseline) ||
          !repeatIsFresh(repeat, Date.now()))
      )
        throw new Error('Recovery state changed');
      const rows =
        repeat && prior?.evidence
          ? sql
              .exec(
                `UPDATE trusted_releases SET phase = 'DEPLOYED', artifact_sha = ?, deployment_id = ?, deployed_at = ?, evidence = ?, attempt_id = NULL, error = NULL
          WHERE game_id = ? AND phase = 'RECOVERY_REQUIRED' AND attempt_id = ? AND artifact_sha = ?
          AND pending_evidence IS NULL AND evidence IS NULL AND deployment_id IS NULL AND deployed_at IS NULL AND lease_expires_at IS NULL
          AND error = 'Provider reconciliation required'
          AND EXISTS (SELECT 1 FROM creations c JOIN games g ON g.id = c.game_id AND g.owner_id = c.owner_id WHERE c.game_id = trusted_releases.game_id AND c.owner_id = ? AND c.owner_step IN ('done','already') AND c.repo_id IS NOT NULL)
          RETURNING game_id`,
                prior.sha,
                prior.deploymentId,
                prior.deployedAt,
                JSON.stringify(prior.evidence),
                evidence.gameId,
                evidence.attemptId,
                evidence.failedSha,
                evidence.ownerId,
              )
              .toArray()
          : sql
              .exec(
                `UPDATE trusted_releases SET phase = 'CREATED', artifact_sha = NULL, attempt_id = NULL, error = NULL
        WHERE game_id = ? AND phase = 'RECOVERY_REQUIRED' AND attempt_id = ? AND artifact_sha = ?
          AND pending_evidence IS NULL AND evidence IS NULL AND deployment_id IS NULL AND deployed_at IS NULL AND lease_expires_at IS NULL
          AND error = 'Provider reconciliation required'
          AND NOT EXISTS (SELECT 1 FROM trusted_release_history h WHERE h.game_id=trusted_releases.game_id)
          AND EXISTS (SELECT 1 FROM creations c JOIN games g ON g.id = c.game_id AND g.owner_id = c.owner_id WHERE c.game_id = trusted_releases.game_id AND c.owner_id = ? AND c.owner_step IN ('done','already') AND c.repo_id IS NOT NULL)
        RETURNING game_id`,
                evidence.gameId,
                evidence.attemptId,
                evidence.failedSha,
                evidence.ownerId,
              )
              .toArray();
      if (rows.length !== 1) throw new Error('Recovery state changed');
      // A duplicate or failed audit insert rolls the CAS back in the same transaction.
      sql
        .exec(
          `INSERT INTO trusted_release_abandonments(attempt_id,game_id,failed_sha,owner_id,confirmation_digest,evidence,abandoned_at) VALUES (?,?,?,?,?,?,datetime('now'))`,
          evidence.attemptId,
          evidence.gameId,
          evidence.failedSha,
          evidence.ownerId,
          confirmationDigest,
          encoded,
        )
        .toArray();
      if (
        repeat &&
        prior &&
        this.restoredRecoveryFloor(evidence.gameId, evidence.ownerId, prior) !==
          repeat.currentMainSha
      )
        throw new Error('Recovery state changed');
    });
  }

  async addAudit(
    userId: string,
    action: string,
    outcome: string,
    details?: { gameId?: string; paths?: string[]; sha?: string },
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      'INSERT INTO mcp_audit (user_id, action, outcome, created_at, game_id, paths, path_count, commit_sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      userId,
      action,
      outcome,
      new Date().toISOString(),
      details?.gameId ?? null,
      details?.paths ? JSON.stringify(details.paths.slice(0, 20)) : null,
      details?.paths?.length ?? null,
      details?.sha ?? null,
    );
  }

  async listAudit(userId: string): Promise<Array<Record<string, string | null>>> {
    return this.ctx.storage.sql
      .exec<Record<string, string | null>>(
        'SELECT action, outcome, created_at AS createdAt, game_id AS gameId, paths, path_count AS pathCount, commit_sha AS sha FROM mcp_audit WHERE user_id = ? ORDER BY rowid DESC LIMIT 100',
        userId,
      )
      .toArray();
  }

  async publishGame(id: string, ownerId: string, sha: string): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec(
        "UPDATE games SET state = 'published' WHERE id = ? AND owner_id = ? AND EXISTS (SELECT 1 FROM trusted_releases r WHERE r.game_id = games.id AND r.phase = 'DEPLOYED' AND r.artifact_sha = ? AND r.deployment_id IS NOT NULL AND r.deployed_at IS NOT NULL) RETURNING id",
        id,
        ownerId,
        sha,
      )
      .toArray();
    if (!rows.length) throw new Error('Game ownership required');
  }

  async listPublishedGames(): Promise<
    Array<{ id: string; name: string; description: string | null; category: string | null }>
  > {
    return this.ctx.storage.sql
      .exec<{ id: string; name: string; description: string | null; category: string | null }>(
        "SELECT id, name, description, category FROM games WHERE state = 'published' AND lower(id) NOT IN ('roblix', 'minecrast') ORDER BY id",
      )
      .toArray();
  }

  async listGames(): Promise<GameRecord[]> {
    return this.ctx.storage.sql
      .exec<GameRecord>(
        'SELECT id, name, repo, owner_id AS ownerId, state, created_at AS createdAt FROM games ORDER BY id',
      )
      .toArray();
  }
}
