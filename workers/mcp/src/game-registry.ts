import { DurableObject } from 'cloudflare:workers';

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

export interface CreationRecord extends Record<string, string | number | null> {
  creationId: string;
  gameId: string;
  name: string;
  template: string;
  ownerId: string;
  state: CreationState;
  reserveStep: CreationStep;
  repoStep: CreationStep;
  scaffoldStep: CreationStep;
  ownerStep: CreationStep;
  repoId: number | null;
  error: string | null;
}

const creationColumns = `creation_id AS creationId, game_id AS gameId, name, template,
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
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_audit (user_id TEXT NOT NULL, action TEXT NOT NULL, outcome TEXT NOT NULL, created_at TEXT NOT NULL)`,
    );
  }

  /** Atomically reserve a new id or claim a failed reservation belonging to this owner. */
  async reserveCreation(input: {
    gameId: string;
    name: string;
    template: string;
    ownerId: string;
  }): Promise<CreationRecord> {
    const rows = this.ctx.storage.sql
      .exec<CreationRecord>(
        `INSERT INTO creations
        (creation_id, game_id, name, template, owner_id, state, reserve_step, repo_step, scaffold_step, owner_step)
       SELECT ?, ?, ?, ?, ?, 'running', 'done', 'pending', 'pending', 'pending'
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
        input.ownerId,
        input.gameId,
        input.gameId,
        input.ownerId,
      )
      .toArray();
    if (!rows.length) throw new Error('Game ID is already reserved or recorded');
    return rows[0];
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

  async addAudit(userId: string, action: string, outcome: string): Promise<void> {
    this.ctx.storage.sql.exec(
      'INSERT INTO mcp_audit (user_id, action, outcome, created_at) VALUES (?, ?, ?, ?)',
      userId,
      action,
      outcome,
      new Date().toISOString(),
    );
  }

  async listAudit(userId: string): Promise<Array<Record<string, string | null>>> {
    return this.ctx.storage.sql
      .exec<Record<string, string | null>>(
        'SELECT action, outcome, created_at AS createdAt FROM mcp_audit WHERE user_id = ? ORDER BY rowid DESC LIMIT 100',
        userId,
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
