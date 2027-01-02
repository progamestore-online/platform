/** Opt-in, offline contract. Callers must supply trusted, current approval and source data. */
export type CommunityAudience = 'general' | 'child';
export type SourceAction = 'like' | 'follow' | 'save' | 'comment';
export interface CommunityCharacter {
  /** Public content object ID within this source, never a player identifier. */
  id: string;
  label: string;
  route: string;
}
export interface UniversalCommunityPost {
  game: string;
  sourceId: string;
  kind: string;
  topic: string;
  /** Immutable UTC timestamp, supplied by the trusted source. */
  publishedAt: string;
  route: string;
  character?: CommunityCharacter;
}
export interface CommunitySourceAdapter {
  game: string;
  audiences: readonly CommunityAudience[];
  kinds: readonly string[];
  /** Exact URL validators must bind the URL to the supplied public content ID. */
  postRoute: (id: string, url: string) => boolean;
  characterRoute?: (id: string, url: string) => boolean;
  actions: readonly SourceAction[];
}
export interface UniversalFilter {
  audience: CommunityAudience;
  games?: readonly string[];
  topic?: string;
  kind?: string;
  character?: { game: string; id: string };
}
const idPattern = /^[A-Za-z0-9_-]{1,80}$/;
const gamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Registry entries are supplied by trusted application code, never by a post. */
export function createCommunityRegistry(adapters: readonly CommunitySourceAdapter[]) {
  const registry = new Map<string, CommunitySourceAdapter>();
  for (const adapter of adapters) {
    if (!gamePattern.test(adapter.game) || registry.has(adapter.game))
      throw new Error('Invalid source registry');
    registry.set(adapter.game, adapter);
  }
  return registry as ReadonlyMap<string, CommunitySourceAdapter>;
}

function safeHttps(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash;
  } catch {
    return false;
  }
}
function route(
  check: ((id: string, url: string) => boolean) | undefined,
  id: string,
  url: string,
): boolean {
  try {
    return !!check && idPattern.test(id) && safeHttps(url) && check(id, url) === true;
  } catch {
    return false;
  }
}
/** Returns only navigational actions; writes remain in the source application. */
export function communityCardLinks(post: UniversalCommunityPost, adapter: CommunitySourceAdapter) {
  if (post.game !== adapter.game || !route(adapter.postRoute, post.sourceId, post.route))
    return null;
  const character = post.character;
  return {
    post: post.route,
    character:
      character && route(adapter.characterRoute, character.id, character.route)
        ? character.route
        : null,
    actions: adapter.actions.map((action) => ({ action, url: post.route })),
  };
}

/** A bounded snapshot reader, not a network endpoint or an approval authority. */
export function listUniversalCommunity(
  posts: readonly UniversalCommunityPost[],
  registry: ReadonlyMap<string, CommunitySourceAdapter>,
  approved: (post: UniversalCommunityPost, audience: CommunityAudience) => boolean,
  filter: UniversalFilter,
  options: { limit?: number; cursor?: string } = {},
) {
  const limit = options.limit ?? 24;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !['general', 'child'].includes(filter.audience)
  )
    throw new Error('Invalid community filter');
  // Bind cursors to the complete filter so they cannot be reused for a different query.
  const binding = JSON.stringify([
    filter.audience,
    [...(filter.games ?? [])].sort(),
    filter.topic ?? null,
    filter.kind ?? null,
    filter.character?.game ?? null,
    filter.character?.id ?? null,
  ]);
  let boundary: string[] | undefined;
  if (options.cursor) {
    try {
      const decoded: unknown = JSON.parse(decodeURIComponent(options.cursor));
      if (
        !Array.isArray(decoded) ||
        decoded.length !== 5 ||
        decoded.some((v) => typeof v !== 'string') ||
        decoded[0] !== '1' ||
        decoded[1] !== binding
      )
        throw new Error();
      boundary = decoded.slice(2) as string[];
    } catch {
      throw new Error('Invalid community cursor');
    }
  }
  const key = (p: UniversalCommunityPost) => [p.publishedAt, p.game, p.sourceId];
  const compare = (a: string[], b: string[]) =>
    a[0] !== b[0]
      ? a[0]! < b[0]!
        ? -1
        : 1
      : a[1] !== b[1]
        ? a[1]! < b[1]!
          ? -1
          : 1
        : a[2] === b[2]
          ? 0
          : a[2]! < b[2]!
            ? -1
            : 1;
  // A canonical ID must identify one immutable snapshot. Do not select a
  // winner based on input order when sources supply conflicting snapshots.
  const snapshots = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const post of posts) {
    const id = JSON.stringify([post.game, post.sourceId]);
    const snapshot = JSON.stringify([
      post.kind,
      post.topic,
      post.publishedAt,
      post.route,
      post.character?.id ?? null,
      post.character?.label ?? null,
      post.character?.route ?? null,
    ]);
    if (snapshots.has(id) && snapshots.get(id) !== snapshot) conflicts.add(id);
    else snapshots.set(id, snapshot);
  }
  const seen = new Set<string>();
  const eligible = posts
    .filter((post) => {
      const adapter = registry.get(post.game);
      if (
        conflicts.has(JSON.stringify([post.game, post.sourceId])) ||
        !adapter ||
        !adapter.audiences.includes(filter.audience) ||
        !adapter.kinds.includes(post.kind) ||
        !communityCardLinks(post, adapter)
      )
        return false;
      if (
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(post.publishedAt) ||
        !Number.isFinite(Date.parse(post.publishedAt))
      )
        return false;
      if (
        (filter.games && !filter.games.includes(post.game)) ||
        (filter.topic && filter.topic !== post.topic) ||
        (filter.kind && filter.kind !== post.kind)
      )
        return false;
      if (
        filter.character &&
        (filter.character.game !== post.game ||
          filter.character.id !== post.character?.id ||
          !communityCardLinks(post, adapter)?.character)
      )
        return false;
      try {
        return approved(post, filter.audience) === true;
      } catch {
        return false;
      }
    })
    .sort((a, b) => compare(key(b), key(a)));
  const unique = eligible.filter((post) => {
    const id = JSON.stringify([post.game, post.sourceId]);
    if (seen.has(id)) return false;
    seen.add(id);
    return !boundary || compare(key(post), boundary) < 0;
  });
  const page = unique.slice(0, limit);
  const last = page.at(-1);
  return {
    posts: page.map((post): UniversalCommunityPost => {
      const links = communityCardLinks(post, registry.get(post.game)!);
      const character = post.character;
      return {
        game: post.game,
        sourceId: post.sourceId,
        kind: post.kind,
        topic: post.topic,
        publishedAt: post.publishedAt,
        route: post.route,
        ...(character && links?.character
          ? { character: { id: character.id, label: character.label, route: character.route } }
          : {}),
      };
    }),
    next:
      unique.length > limit && last
        ? encodeURIComponent(JSON.stringify(['1', binding, ...key(last)]))
        : null,
  };
}
