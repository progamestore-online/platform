/** Sources with a verified exact public route. */
export const SUPPORTED_COMMUNITY_SOURCES = ['canvas-club', 'influenca'] as const;

/** Return only supported exact source routes. This does not assess eligibility. */
export function publicCommunityUrl(
  game: string,
  sourceId: string,
  path: string,
): string | undefined {
  const key = game === 'canvas-club' ? 'drawing' : game === 'influenca' ? 'post' : null;
  if (!key || !/^[A-Za-z0-9_-]{1,80}$/.test(sourceId)) return undefined;
  if (
    game === 'canvas-club' &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sourceId)
  )
    return undefined;
  const origin = `https://${game}.progamestore.online`;
  try {
    const url = new URL(path, origin);
    let count = 0;
    url.searchParams.forEach(() => {
      count++;
    });
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.hash ||
      count !== 1 ||
      url.searchParams.get(key) !== sourceId
    )
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}
