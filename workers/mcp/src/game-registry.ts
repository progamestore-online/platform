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
  }

  async listGames(): Promise<GameRecord[]> {
    return this.ctx.storage.sql
      .exec<GameRecord>(
        'SELECT id, name, repo, owner_id AS ownerId, state, created_at AS createdAt FROM games ORDER BY id',
      )
      .toArray();
  }
}
