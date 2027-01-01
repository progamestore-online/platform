const endpoint = 'https://mcp.progamestore.online/v1/community/posts';

/** Sources with a verified exact public route; Meme Garden is not yet supported. */
export const SUPPORTED_COMMUNITY_SOURCES = ['canvas-club', 'influenca'] as const;
export type CommunitySource = (typeof SUPPORTED_COMMUNITY_SOURCES)[number];

export interface CommunityPost {
  /** Public representation version; absent when reading an older server. */
  schemaVersion?: 1;
  id: number;
  game: string;
  gameName: string;
  sourceId: string;
  topic: string;
  text: string;
  author?: string;
  /** Reserved for an approved public creator identifier; not currently populated. */
  creatorId?: string;
  url?: string;
  previewUrl?: string;
  postedAt: string;
}

export interface CommunityFilter {
  game?: string;
  topic?: string;
  /** Child readers must request this mode; it is empty until trusted approval is available. */
  audience?: 'child';
  relatedTo?: string;
}
export interface CommunityPage {
  posts: CommunityPost[];
  next: number | null;
}

/** Match public display names in the newest page. Names do not identify a unique creator. */
export async function getCreatorPosts(
  authorName: string,
  source: CommunitySource,
  options: { limit?: number; audience?: 'child' } = {},
): Promise<CommunityPost[]> {
  const limit = options.limit ?? 20;
  if (
    !SUPPORTED_COMMUNITY_SOURCES.some((item) => item === source) ||
    typeof authorName !== 'string' ||
    !authorName.trim() ||
    authorName.length > 48 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 24
  )
    throw new Error('Invalid community author, source or limit');
  const page = await listCommunityPosts({
    game: source,
    ...(options.audience ? { audience: options.audience } : {}),
  });
  return page.posts
    .filter((post) => post.game === source && post.author === authorName)
    .slice(0, limit);
}

/** Read related public posts using a canonical `game:sourceId` key. */
export async function getRelatedCommunityPosts(
  postId: string,
  limit = 24,
  audience?: 'child',
): Promise<CommunityPost[]> {
  const match = /^([a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?):([A-Za-z0-9_-]{1,80})$/.exec(postId);
  if (!match || !Number.isInteger(limit) || limit < 1 || limit > 24)
    throw new Error('Invalid community post or limit');
  const game = match[1];
  const relatedTo = match[2];
  if (!game || !relatedTo) throw new Error('Invalid community post or limit');
  if (!SUPPORTED_COMMUNITY_SOURCES.some((source) => source === game))
    throw new Error('Unsupported community source');
  const page = await listCommunityPosts({ game, relatedTo, ...(audience ? { audience } : {}) });
  return page.posts.filter((post) => post.game === game).slice(0, limit);
}

/** Look up a public post by its stable game and source identifiers. */
export async function getCommunityPost(
  game: string,
  sourceId: string,
  signal?: AbortSignal,
  audience?: 'child',
): Promise<CommunityPost | null> {
  const url = new URL(endpoint);
  url.searchParams.set('game', game);
  url.searchParams.set('id', sourceId);
  if (audience) url.searchParams.set('audience', audience);
  const response = await fetch(url, { signal: signal ?? null, credentials: 'omit' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Community post unavailable');
  return (await response.json()).post;
}

/**
 * Validate a known exact source route before using it as an ordinary anchor.
 * This checks URL shape only; it does not establish public eligibility or
 * guarantee that the source has not removed the post.
 */
export function communityPostUrl(
  post: Pick<CommunityPost, 'game' | 'sourceId' | 'url'>,
): string | null {
  const key = post.game === 'canvas-club' ? 'drawing' : post.game === 'influenca' ? 'post' : null;
  if (!key || !post.url || !/^[A-Za-z0-9_-]{1,80}$/.test(post.sourceId)) return null;
  if (
    post.game === 'canvas-club' &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(post.sourceId)
  )
    return null;
  try {
    const url = new URL(post.url);
    let parameterCount = 0;
    url.searchParams.forEach(() => {
      parameterCount++;
    });
    if (
      url.origin !== `https://${post.game}.progamestore.online` ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.hash ||
      parameterCount !== 1 ||
      url.searchParams.get(key) !== post.sourceId
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Read the newest page, or use the prior page's next cursor to read older posts. */
export async function listCommunityPosts(
  filter: CommunityFilter = {},
  options: { before?: number; signal?: AbortSignal } = {},
): Promise<CommunityPage> {
  const url = new URL(endpoint);
  if (filter.game) url.searchParams.set('game', filter.game);
  if (filter.topic) url.searchParams.set('topic', filter.topic);
  if (filter.audience) url.searchParams.set('audience', filter.audience);
  if (filter.relatedTo) url.searchParams.set('relatedTo', filter.relatedTo);
  if (options.before !== undefined) url.searchParams.set('before', String(options.before));
  const response = await fetch(url, { signal: options.signal ?? null, credentials: 'omit' });
  if (!response.ok) throw new Error('Community feed unavailable');
  return response.json();
}

/** Deliver the latest matching page periodically, including when posts are removed. */
export function subscribeToCommunity(
  filter: CommunityFilter,
  onPage: (page: CommunityPage) => void,
  onError?: (error: unknown) => void,
): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    try {
      const page = await listCommunityPosts(filter, { signal: controller.signal });
      if (!controller.signal.aborted) onPage(page);
    } catch (error) {
      if (!controller.signal.aborted) onError?.(error);
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(refresh, 15000);
    }
  }
  void refresh();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
