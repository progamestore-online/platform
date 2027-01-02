import { DurableObject } from 'cloudflare:workers';
import { AssetCatalogue } from './asset-catalogue.js';
import type { CommunityPost, CommunityStorage, ShareInput } from './community.js';
import { publicCommunityUrl } from './community-route.js';
import { CuratedCommunityStore, type CuratedManifest } from './curated-community.js';
import type { Env } from './tools/registration.js';

// No production presets or record approval provider have been authorized.
const APPROVED_SOURCES: CuratedManifest = {};
const pageSize = 24;

type Entry = {
  id: number;
  game: string;
  gameName: string;
  sourceId: string;
  topic: string;
  text: string;
  author: string | null;
  path: string;
  previewPath: string | null;
  postedAt: string;
  removed: number;
};
const columns =
  'id, game, game_name AS gameName, source_id AS sourceId, topic, text, author, path, preview_path AS previewPath, posted_at AS postedAt, removed';

// Canvas Club used to send the name from an artist's sign-in. Posts from that
// time keep their stored name, but it is never given out.
const SIGN_IN_NAMES_BEFORE: Partial<Record<string, string>> = {
  'canvas-club': '2027-01-02T12:00:00.000Z',
};

function publicAuthor({ game, author, postedAt }: Entry) {
  const before = SIGN_IN_NAMES_BEFORE[game];
  return author === null || (before && postedAt < before) ? undefined : author;
}

function publicPost(entry: Entry): CommunityPost {
  const origin = `https://${entry.game}.progamestore.online`;
  return {
    schemaVersion: 1,
    id: entry.id,
    game: entry.game,
    gameName: entry.gameName,
    sourceId: entry.sourceId,
    topic: entry.topic,
    text: entry.text,
    author: publicAuthor(entry),
    url: publicCommunityUrl(entry.game, entry.sourceId, entry.path),
    previewUrl: entry.previewPath ? origin + entry.previewPath : undefined,
    postedAt: entry.postedAt,
  };
}

export class CommunityFeed extends DurableObject implements CommunityStorage {
  private readonly curated: CuratedCommunityStore;
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.curated = new CuratedCommunityStore(ctx.storage, APPROVED_SOURCES, () => false);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS community_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game TEXT NOT NULL, game_name TEXT NOT NULL, source_id TEXT NOT NULL,
      topic TEXT NOT NULL, text TEXT NOT NULL, author TEXT, path TEXT NOT NULL,
      preview_path TEXT, posted_at TEXT NOT NULL, removed INTEGER NOT NULL DEFAULT 0,
      UNIQUE (game, source_id)
    );
    CREATE INDEX IF NOT EXISTS community_game ON community_posts (removed, game, id);
    CREATE INDEX IF NOT EXISTS community_topic ON community_posts (removed, topic, id);`);
  }

  // There is no authenticated curated ingress yet. Do not accept writes until one exists.
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const headers = { 'Cache-Control': 'no-store' };
    if (request.method === 'GET' && path === '/curated/list') {
      const raw = url.searchParams.get('before');
      const before = raw === null ? undefined : Number(raw);
      if (raw !== null && (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(before)))
        return Response.json({ error: 'Invalid cursor' }, { status: 400, headers });
      return Response.json(this.curated.listPage(before), { headers });
    }
    if (request.method === 'GET' && path.startsWith('/curated/detail/')) {
      const post = this.curated.detail(path.slice('/curated/detail/'.length));
      return post
        ? Response.json({ post }, { headers })
        : Response.json({ error: 'Post unavailable' }, { status: 404, headers });
    }
    if (path === '/curated/publish' || path === '/curated/remove')
      return Response.json({ error: 'Curated ingress unavailable' }, { status: 503, headers });
    return Response.json({ error: 'Not found' }, { status: 404, headers });
  }

  // Dedicated logical object in the existing namespace, never posts
  // storage. No public RPC chooses this object or a subject.
  private assets(subject?: string) {
    const bindings = this.env as unknown as Partial<Env>;
    const namespace = bindings.COMMUNITY_FEED;
    if (
      bindings.ASSET_CATALOGUE_PILOT_ENABLED !== '1' ||
      !namespace ||
      !this.ctx.id?.equals(namespace.idFromName('assets-v1'))
    )
      throw new Error('Asset catalogue object unavailable');
    return new AssetCatalogue(
      this.ctx.storage,
      subject === undefined ? undefined : async () => subject,
    );
  }

  assetCatalogueList(input: unknown) {
    return this.assets().list(input);
  }
  assetCatalogueGet(input: unknown) {
    return this.assets().get(input);
  }
  assetCatalogueMine(verifiedSubject: string, input: unknown) {
    return this.assets(verifiedSubject).listMine(input);
  }
  assetCataloguePreparePublish(verifiedSubject: string, input: unknown) {
    return this.assets(verifiedSubject).preparePublish(input);
  }
  assetCatalogueConfirmPublish(verifiedSubject: string, input: unknown) {
    return this.assets(verifiedSubject).confirmPublish(input);
  }
  assetCataloguePrepareRetire(verifiedSubject: string, input: unknown) {
    return this.assets(verifiedSubject).prepareRetire(input);
  }
  assetCatalogueConfirmRetire(verifiedSubject: string, input: unknown) {
    return this.assets(verifiedSubject).confirmRetire(input);
  }

  async list({
    game,
    topic,
    before,
    excludeSourceId,
  }: {
    game?: string;
    topic?: string;
    before?: number;
    excludeSourceId?: string;
  }) {
    const filters = ['removed = 0'];
    const args: (string | number)[] = [];
    if (game) {
      filters.push('game = ?');
      args.push(game);
    }
    if (topic) {
      filters.push('topic = ?');
      args.push(topic);
    }
    if (excludeSourceId) {
      filters.push('source_id != ?');
      args.push(excludeSourceId);
    }
    if (before !== undefined) {
      filters.push('id < ?');
      args.push(before);
    }
    const rows = this.ctx.storage.sql
      .exec<Entry>(
        `SELECT ${columns} FROM community_posts WHERE ${filters.join(' AND ')} ORDER BY id DESC LIMIT ?`,
        ...args,
        pageSize + 1,
      )
      .toArray();
    const page = rows.slice(0, pageSize);
    return {
      posts: page.map(publicPost),
      next: rows.length > pageSize ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async get(game: string, sourceId: string) {
    const rows = this.ctx.storage.sql
      .exec<Entry>(
        `SELECT ${columns} FROM community_posts WHERE game = ? AND source_id = ? AND removed = 0`,
        game,
        sourceId,
      )
      .toArray();
    return rows.length ? publicPost(rows[0]) : null;
  }

  async add(game: string, gameName: string, post: ShareInput) {
    const sql = this.ctx.storage.sql;
    sql.exec(
      `INSERT INTO community_posts (game, game_name, source_id, topic, text, author, path, preview_path, posted_at)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (game, source_id) DO NOTHING`,
      game,
      gameName,
      post.sourceId,
      post.topic,
      post.text,
      post.author ?? null,
      post.path,
      post.previewPath ?? null,
      new Date().toISOString(),
    );
    const row = sql
      .exec<Entry>(
        `SELECT ${columns} FROM community_posts WHERE game = ? AND source_id = ?`,
        game,
        post.sourceId,
      )
      .one();
    return row.removed ? null : publicPost(row);
  }

  async remove(game: string, id: string) {
    // A deletion can arrive before a delayed retry of the original post.
    this.ctx.storage.sql.exec(
      `INSERT INTO community_posts (game, game_name, source_id, topic, text, path, posted_at, removed)
       VALUES (?, '', ?, '', '', '', '', 1)
       ON CONFLICT (game, source_id) DO UPDATE SET removed = 1, text = '', author = NULL, path = '', preview_path = NULL`,
      game,
      id,
    );
  }
}
