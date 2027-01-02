/** Offline merge contract: readers must seek exclusively below the supplied tuple. */
export type UniversalKey = { publicationTimestamp: string; sourceId: string; postId: string };
export type UniversalRecord = UniversalKey & { type: string; audience: string };
export type UniversalFilter = { source: string; audience: string; type?: string };
export type UniversalCapabilityRegistry = ReadonlyMap<string, readonly string[]>;
export type UniversalReader = (before: UniversalKey | null) => UniversalRecord | null;
export type UniversalReaderOptions = {
  general: UniversalReader;
  curated: UniversalReader;
  registry: UniversalCapabilityRegistry;
  eligible: (record: UniversalRecord, audience: string) => boolean;
  filter: UniversalFilter;
  limit?: number;
  scanLimit?: number;
  cursor?: string;
};

const identifier = /^[A-Za-z0-9_-]{1,80}$/;
function validKey(key: UniversalKey): boolean {
  if (
    !key ||
    typeof key !== 'object' ||
    !identifier.test(key.sourceId) ||
    !identifier.test(key.postId)
  )
    return false;
  const timestamp = key.publicationTimestamp;
  if (typeof timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp))
    return false;
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) && date.toISOString() === timestamp;
}
function compare(a: UniversalKey, b: UniversalKey): number {
  for (const key of ['publicationTimestamp', 'sourceId', 'postId'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return 0;
}
function keyOf(record: UniversalRecord): UniversalKey {
  return {
    publicationTimestamp: record.publicationTimestamp,
    sourceId: record.sourceId,
    postId: record.postId,
  };
}

/** Readers must return immutable, uniquely keyed snapshots in descending tuple order.
 * The same source/post identity must have the same timestamp in both stores.
 * The cursor contains only public identifiers and never carries prefetched content.
 */
export function readUniversalCommunity(options: UniversalReaderOptions): {
  posts: UniversalRecord[];
  next: string | null;
} {
  const { filter, registry, eligible, general, curated } = options;
  const limit = options.limit ?? 24;
  const scanLimit = options.scanLimit ?? 500;
  if (
    !filter ||
    !identifier.test(filter.source) ||
    !identifier.test(filter.audience) ||
    (filter.type !== undefined && !identifier.test(filter.type)) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(scanLimit) ||
    scanLimit < 1 ||
    scanLimit > 500
  )
    throw new Error('Invalid community filter');
  if (!registry.get(filter.source)?.includes(filter.audience)) return { posts: [], next: null };
  const binding = [filter.source, filter.audience, filter.type ?? null];
  let boundary: UniversalKey | null = null;
  if (options.cursor !== undefined) {
    try {
      if (options.cursor.length > 1024) throw new Error();
      const decoded: unknown = JSON.parse(decodeURIComponent(options.cursor));
      if (
        !Array.isArray(decoded) ||
        decoded.length !== 5 ||
        decoded[0] !== 1 ||
        JSON.stringify(decoded[1]) !== JSON.stringify(binding)
      )
        throw new Error();
      boundary = { publicationTimestamp: decoded[2], sourceId: decoded[3], postId: decoded[4] };
      if (!validKey(boundary)) throw new Error();
    } catch {
      throw new Error('Invalid community cursor');
    }
  }
  const posts: UniversalRecord[] = [];
  let hasMore = false;
  for (let scanned = 0; scanned < scanLimit; scanned++) {
    const a = general(boundary);
    const b = curated(boundary);
    for (const candidate of [a, b]) {
      if (candidate && (!validKey(candidate) || (boundary && compare(candidate, boundary) >= 0)))
        throw new Error('Invalid community reader ordering');
    }
    if (!a && !b) return { posts, next: null };
    const chosen = !a ? b! : !b ? a : compare(a, b) >= 0 ? a : b;
    boundary = keyOf(chosen);
    // Conflicting snapshots sharing a tuple are withheld rather than choosing a winner.
    const conflict =
      a && b && compare(a, b) === 0 && (a.type !== b.type || a.audience !== b.audience);
    let approved = false;
    try {
      approved = eligible(chosen, filter.audience) === true;
    } catch {
      /* fail closed */
    }
    if (
      !conflict &&
      chosen.sourceId === filter.source &&
      chosen.audience === filter.audience &&
      (!filter.type || chosen.type === filter.type) &&
      approved
    ) {
      posts.push({ ...boundary, type: chosen.type, audience: chosen.audience });
    }
    hasMore = true;
    if (posts.length === limit) break;
  }
  return {
    posts,
    next:
      hasMore && boundary
        ? encodeURIComponent(
            JSON.stringify([
              1,
              binding,
              boundary.publicationTimestamp,
              boundary.sourceId,
              boundary.postId,
            ]),
          )
        : null,
  };
}
