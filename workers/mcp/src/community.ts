import { z } from 'zod';

const slug = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const sourceId = /^[a-zA-Z0-9_-]{1,80}$/;
const path = z
  .string()
  .max(1024)
  .refine(
    (value) =>
      /^\/(?!\/)/.test(value) &&
      !value.includes('\\') &&
      [...value].every((character) => character.charCodeAt(0) > 32),
  );
const postInput = z
  .object({
    sourceId: z.string().regex(sourceId),
    topic: z.string().regex(slug),
    text: z.string().trim().min(1).max(500),
    author: z.string().trim().min(1).max(48).optional(),
    path,
    previewPath: path.optional(),
  })
  .strict();
const influencaInput = postInput.omit({ path: true });
const influencaGame = 'influenca';

export const communityPath = '/v1/community/posts';
export type ShareInput = z.infer<typeof postInput>;
export type CommunityPost = Omit<ShareInput, 'path' | 'previewPath'> & {
  schemaVersion: 1;
  id: number;
  game: string;
  gameName: string;
  url?: string;
  previewUrl?: string;
  postedAt: string;
};

export interface CommunityStorage {
  get(game: string, sourceId: string): Promise<CommunityPost | null>;
  list(filter: {
    game?: string;
    topic?: string;
    before?: number;
    excludeSourceId?: string;
  }): Promise<{
    posts: CommunityPost[];
    next: number | null;
  }>;
  add(game: string, gameName: string, post: ShareInput): Promise<CommunityPost | null>;
  remove(game: string, id: string): Promise<void>;
}

export interface CommunityOptions {
  writers?: string;
  disabled?: boolean;
  game(id: string): Promise<{ name: string; state: string } | null>;
  storage: CommunityStorage;
}

export type CommunityWriteResult = { ok: true } | { ok: false; retry: boolean };

/** Match a public display name in the newest source page; names are not identities. */
export async function creatorCommunityPosts(
  options: CommunityOptions,
  authorName: string,
  source: string,
  limit = 20,
  audience?: 'child',
) {
  if (
    !['canvas-club', 'influenca'].includes(source) ||
    typeof authorName !== 'string' ||
    !authorName.trim() ||
    authorName.length > 48 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 24
  )
    throw new Error('Invalid community author, source or limit');
  if (audience === 'child') return [];
  const page = await options.storage.list({ game: source });
  return page.posts
    .filter((post) => post.game === source && post.author === authorName)
    .slice(0, limit);
}

async function registeredGame(options: CommunityOptions, game: string) {
  const record = await options.game(game);
  return record && ['ready', 'published', 'unknown'].includes(record.state) ? record : null;
}

export async function influencaCommunityStatus(
  options: CommunityOptions,
): Promise<{ ok: boolean }> {
  if (options.disabled) return { ok: false };
  try {
    return { ok: Boolean(await registeredGame(options, influencaGame)) };
  } catch {
    return { ok: false };
  }
}

async function writeFromInfluenca(
  options: CommunityOptions,
  write: (gameName: string) => Promise<unknown>,
): Promise<CommunityWriteResult> {
  if (options.disabled) return { ok: false, retry: true };
  try {
    const record = await registeredGame(options, influencaGame);
    if (!record) return { ok: false, retry: false };
    await write(record.name);
    return { ok: true };
  } catch {
    return { ok: false, retry: true };
  }
}

export async function publishInfluencaPost(
  entry: unknown,
  options: CommunityOptions,
): Promise<CommunityWriteResult> {
  const parsed = influencaInput.safeParse(entry);
  if (!parsed.success) return { ok: false, retry: false };
  const post = { ...parsed.data, path: `/?post=${parsed.data.sourceId}` };
  // The storage's tombstone also acknowledges delayed retries without republishing.
  return writeFromInfluenca(options, (name) => options.storage.add(influencaGame, name, post));
}

export async function removeInfluencaPost(
  id: unknown,
  options: CommunityOptions,
): Promise<CommunityWriteResult> {
  if (typeof id !== 'string' || !sourceId.test(id)) return { ok: false, retry: false };
  return writeFromInfluenca(options, () => options.storage.remove(influencaGame, id));
}

function response(value: unknown, status = 200, publicRead = false) {
  return Response.json(value, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(publicRead ? { 'Access-Control-Allow-Origin': '*' } : {}),
    },
  });
}

async function isWriter(game: string, config: string | undefined, authorization: string | null) {
  if (!config || !authorization?.startsWith('Bearer ')) return false;
  try {
    const keys: unknown = JSON.parse(config);
    if (!keys || typeof keys !== 'object' || !Object.hasOwn(keys, game)) return false;
    const secret = (keys as Record<string, unknown>)[game];
    if (typeof secret !== 'string' || secret.length < 32) return false;
    const encoder = new TextEncoder();
    const supplied = encoder.encode(authorization.slice(7));
    const expected = encoder.encode(secret);
    if (supplied.length !== expected.length) return false;
    const algorithm = { name: 'HMAC', hash: 'SHA-256' };
    const [candidate, current] = await Promise.all([
      crypto.subtle.importKey('raw', supplied, algorithm, false, ['sign']),
      crypto.subtle.importKey('raw', expected, algorithm, false, ['verify']),
    ]);
    const statement = encoder.encode('ProGameStore community writer');
    const signature = await crypto.subtle.sign('HMAC', candidate, statement);
    return await crypto.subtle.verify('HMAC', current, signature, statement);
  } catch {
    return false;
  }
}

export async function handleCommunity(request: Request, options: CommunityOptions) {
  const url = new URL(request.url);
  const game = url.searchParams.get('game') ?? undefined;
  if (request.method === 'GET') {
    const id = url.searchParams.get('id');
    const audience = url.searchParams.get('audience');
    if (audience !== null && audience !== 'child')
      return response({ error: 'Invalid audience' }, 400, true);
    // No trusted record-specific child approval and withdrawal authority is wired yet.
    if (audience === 'child')
      return id !== null
        ? response({ error: 'Post unavailable' }, 404, true)
        : response({ posts: [], next: null }, 200, true);
    if (id !== null) {
      if (!game || !slug.test(game) || !sourceId.test(id))
        return response({ error: 'Post unavailable' }, 404, true);
      try {
        const post = await options.storage.get(game, id);
        return post
          ? response({ post }, 200, true)
          : response({ error: 'Post unavailable' }, 404, true);
      } catch {
        return response({ error: 'Feed unavailable' }, 503, true);
      }
    }
    const topic = url.searchParams.get('topic') ?? undefined;
    const relatedTo = url.searchParams.get('relatedTo');
    const cursor = url.searchParams.get('before');
    const before = cursor ? Number(cursor) : undefined;
    if (
      (game !== undefined && !slug.test(game)) ||
      (topic !== undefined && !slug.test(topic)) ||
      (relatedTo !== null && (!game || !sourceId.test(relatedTo))) ||
      (cursor !== null && (!before || !Number.isSafeInteger(before) || before < 1))
    )
      return response({ error: 'Invalid feed filter' }, 400, true);
    try {
      if (relatedTo !== null && game && !(await options.storage.get(game, relatedTo)))
        return response({ error: 'Post unavailable' }, 404, true);
      const filter = {
        game,
        topic,
        before,
        ...(relatedTo === null ? {} : { excludeSourceId: relatedTo }),
      };
      return response(await options.storage.list(filter), 200, true);
    } catch {
      return response({ error: 'Feed unavailable' }, 503, true);
    }
  }

  if (request.method !== 'POST' && request.method !== 'DELETE') {
    return response({ error: 'Method not allowed' }, 405);
  }
  if (options.disabled) return response({ error: 'Publishing is disabled' }, 503);
  // This child-facing game must not use the general free-text publisher.
  // A curated, approved publication path has not yet been established.
  if (game === 'meme-garden' && request.method === 'POST') {
    return response({ error: 'Curated publishing is unavailable' }, 403);
  }
  if (
    !game ||
    !slug.test(game) ||
    !(await isWriter(game, options.writers, request.headers.get('Authorization')))
  ) {
    return response({ error: 'Game publisher authorization required' }, 403);
  }
  try {
    const record = await registeredGame(options, game);
    if (!record) {
      return response({ error: 'Game is not registered' }, 403);
    }
    if (request.method === 'DELETE') {
      const id = url.searchParams.get('id');
      if (!id || !sourceId.test(id)) return response({ error: 'Invalid post id' }, 400);
      await options.storage.remove(game, id);
      return response({ removed: true });
    }
    const input = postInput.safeParse(await request.json().catch(() => null));
    if (!input.success) return response({ error: 'Invalid post' }, 400);
    const saved = await options.storage.add(game, record.name, input.data);
    return saved
      ? response({ post: saved }, 201)
      : response({ error: 'This post has been removed' }, 409);
  } catch {
    return response({ error: 'Feed unavailable' }, 503);
  }
}
