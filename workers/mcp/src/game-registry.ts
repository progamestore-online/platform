import { DurableObject } from 'cloudflare:workers';

export interface GameRecord extends Record<string, string | null> {
  id: string;
  name: string;
  repo: string;
  ownerId: string | null;
  state: string;
  createdAt: string | null;
}

export class GameRegistry extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT NOT NULL,
      owner_id TEXT, state TEXT NOT NULL, created_at TEXT
    )`);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS mcp_audit (user_id TEXT NOT NULL, action TEXT NOT NULL, outcome TEXT NOT NULL, created_at TEXT NOT NULL)`,
    );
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
