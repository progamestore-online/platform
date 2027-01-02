// Curated storage is inert until a trusted ingress and approval provider are wired.
import { z } from 'zod';
import {
  type MemeManifest,
  resolveMemeRecipe,
} from '../../../packages/games-sdk/src/meme-recipe.js';
import { pageCuratedRows } from './curated-pagination.js';

type Storage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;
export type CuratedManifest = Record<
  string,
  {
    gameId: string;
    approved: boolean;
    revoked?: boolean;
    detailRoute?: string;
    recipes: MemeManifest;
  }
>;
type Authority = (sourceId: string, gameId: string) => boolean;
type Row = {
  source_id: string;
  intent_hash: string;
  payload_hash: string;
  capability_hash: string;
  payload: string;
  expires_at: number;
  removed: number;
  retries: number;
};
const MAX_TTL = 365 * 24 * 60 * 60 * 1000;
const MAX_RETRIES = 100;
const token = z.string().regex(/^[a-f0-9]{64}$/);
const publicId = z.string().regex(/^cc-[a-f0-9]{32}$/);
const inputSchema = z.strictObject({
  source: z.string().regex(/^[a-z0-9-]{1,80}$/),
  gameId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  audience: z.enum(['general', 'child']),
  expiresAt: z.number().int().safe(),
  recipe: z.unknown(),
});
async function digest(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}
export class CuratedConflict extends Error {
  readonly status = 409;
}
export class CuratedCommunityStore {
  private readonly storage: Storage;
  private readonly manifest: CuratedManifest;
  private readonly authority: Authority;
  private readonly clock: () => number;
  constructor(
    storage: Storage,
    manifest: CuratedManifest,
    authority: Authority,
    clock: () => number = Date.now,
  ) {
    this.storage = storage;
    this.manifest = manifest;
    this.authority = authority;
    this.clock = clock;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS curated_entries_v1 (
      source_id TEXT PRIMARY KEY, intent_hash TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL,
      capability_hash TEXT NOT NULL, payload TEXT NOT NULL, expires_at INTEGER NOT NULL,
      removed INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0)`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS curated_publication_v1 (
      source_id TEXT PRIMARY KEY, publication_timestamp TEXT NOT NULL)`);
  }
  async put(input: unknown, capability: unknown, intent: unknown) {
    const parsed = inputSchema.parse(input);
    const secret = token.parse(capability);
    const key = token.parse(intent);
    const now = this.clock();
    if (!Number.isSafeInteger(now) || parsed.expiresAt <= now || parsed.expiresAt > now + MAX_TTL)
      throw new Error('Invalid expiry');
    const preset = Object.hasOwn(this.manifest, parsed.source)
      ? this.manifest[parsed.source]
      : undefined;
    if (!preset || preset.gameId !== parsed.gameId || !preset.approved || preset.revoked)
      throw new Error('Unapproved source');
    const resolved = resolveMemeRecipe(parsed.recipe, preset.recipes);
    if (!resolved) throw new Error('Invalid recipe');
    const payload = JSON.stringify({ ...parsed, recipe: resolved.recipe });
    const [intentHash, payloadHash, capabilityHash] = await Promise.all([
      digest(key),
      digest(payload),
      digest(secret),
    ]);
    return this.storage.transactionSync(() => {
      const row = this.storage.sql
        .exec<Row>('SELECT * FROM curated_entries_v1 WHERE intent_hash = ?', intentHash)
        .toArray()[0];
      if (row) {
        if (
          row.removed ||
          row.expires_at <= now ||
          row.payload_hash !== payloadHash ||
          row.capability_hash !== capabilityHash ||
          row.retries >= MAX_RETRIES
        )
          throw new CuratedConflict('Conflicting or expired retry');
        this.storage.sql.exec(
          'UPDATE curated_entries_v1 SET retries = retries + 1 WHERE source_id = ?',
          row.source_id,
        );
        return row.source_id;
      }
      const id = `cc-${crypto.randomUUID().replaceAll('-', '')}`;
      this.storage.sql.exec(
        'INSERT INTO curated_entries_v1 (source_id, intent_hash, payload_hash, capability_hash, payload, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        id,
        intentHash,
        payloadHash,
        capabilityHash,
        payload,
        parsed.expiresAt,
      );
      this.storage.sql.exec(
        'INSERT INTO curated_publication_v1 (source_id, publication_timestamp) VALUES (?, ?)',
        id,
        new Date(now).toISOString(),
      );
      return id;
    });
  }
  async remove(id: unknown, capability: unknown) {
    const parsed = publicId.safeParse(id);
    const secret = token.safeParse(capability);
    if (!parsed.success || !secret.success) return false;
    const hash = await digest(secret.data);
    return this.storage.transactionSync(() => {
      const row = this.storage.sql
        .exec<Row>(
          'SELECT * FROM curated_entries_v1 WHERE source_id = ? AND capability_hash = ? AND removed = 0',
          parsed.data,
          hash,
        )
        .toArray()[0];
      if (!row) return false;
      this.storage.sql.exec(
        "UPDATE curated_entries_v1 SET removed = 1, payload = '' WHERE source_id = ?",
        parsed.data,
      );
      return true;
    });
  }
  detail(id: unknown) {
    const parsed = publicId.safeParse(id);
    if (!parsed.success) return null;
    const row = this.storage.sql
      .exec<Row>('SELECT * FROM curated_entries_v1 WHERE source_id = ?', parsed.data)
      .toArray()[0];
    return row ? this.resolveRow(row) : null;
  }
  /** Chronological readers must not invent timestamps for historical entries. */
  universalDetail(id: unknown) {
    const post = this.detail(id);
    if (!post) return null;
    const timestamp = this.storage.sql
      .exec<{ publication_timestamp: string }>(
        'SELECT publication_timestamp FROM curated_publication_v1 WHERE source_id = ?',
        post.id,
      )
      .toArray()[0]?.publication_timestamp;
    if (!timestamp || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp)) return null;
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== timestamp) return null;
    return { ...post, publicationTimestamp: timestamp };
  }
  private resolveRow(row: Row) {
    if (row.removed || row.expires_at <= this.clock()) return null;
    try {
      const data = inputSchema.parse(JSON.parse(row.payload));
      const preset = Object.hasOwn(this.manifest, data.source)
        ? this.manifest[data.source]
        : undefined;
      if (
        !preset ||
        !preset.approved ||
        preset.revoked ||
        preset.gameId !== data.gameId ||
        !this.authority(row.source_id, data.gameId)
      )
        return null;
      const resolved = resolveMemeRecipe(data.recipe, preset.recipes);
      if (!resolved) return null;
      const route = preset.detailRoute;
      return {
        id: row.source_id,
        source: data.source,
        gameId: data.gameId,
        audience: data.audience,
        expiresAt: data.expiresAt,
        recipe: resolved.recipe,
        caption: resolved.caption,
        ...(route && /^\/(?!\/)[^\s\\{}]*$/.test(route) ? { sourceRoute: route } : {}),
      };
    } catch {
      return null;
    }
  }
  listPage(before?: number) {
    const now = this.clock();
    return pageCuratedRows(
      before,
      (cursor, limit) =>
        this.storage.sql
          .exec<Row & { scan_id: number }>(
            `SELECT rowid AS scan_id, * FROM curated_entries_v1
             WHERE removed = 0 AND expires_at > ?${cursor === undefined ? '' : ' AND rowid < ?'}
             ORDER BY rowid DESC LIMIT ?`,
            ...(cursor === undefined ? [now, limit] : [now, cursor, limit]),
          )
          .toArray(),
      (row) => this.resolveRow(row),
    );
  }
  list() {
    return this.listPage().posts;
  }
}
