import { DurableObject } from 'cloudflare:workers';
import { renderCreationFiles, runCreation } from './creation.js';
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
import type { Template } from './scaffold.js';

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
          const identity = await readGithubRepository(repo, repoToken);
          if (identity.id !== current.repoId) throw new Error('Repository identity changed');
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
          const changes = Object.entries(rendered).map(([path, content]) => ({ path, content }));
          if (current.repoId === null) throw new Error('Missing repository identity');
          await commitCreationFiles(repo, current.repoId, changes, repoToken, current.creationId);
          return 'done';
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

  async publishGame(id: string, ownerId: string): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec(
        "UPDATE games SET state = 'published' WHERE id = ? AND owner_id = ? RETURNING id",
        id,
        ownerId,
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
