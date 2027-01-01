const endpoint = 'https://mcp.progamestore.online/v1/community/posts';

export interface CommunityPost {
  id: number;
  game: string;
  gameName: string;
  sourceId: string;
  topic: string;
  text: string;
  author?: string;
  url: string;
  previewUrl?: string;
  postedAt: string;
}

export interface CommunityFilter {
  game?: string;
  topic?: string;
}
export interface CommunityPage {
  posts: CommunityPost[];
  next: number | null;
}

/** Read the newest page, or use the prior page's next cursor to read older posts. */
export async function listCommunityPosts(
  filter: CommunityFilter = {},
  options: { before?: number; signal?: AbortSignal } = {},
): Promise<CommunityPage> {
  const url = new URL(endpoint);
  if (filter.game) url.searchParams.set('game', filter.game);
  if (filter.topic) url.searchParams.set('topic', filter.topic);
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
