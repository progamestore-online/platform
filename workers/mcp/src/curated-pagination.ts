// Scan ineligible rows without letting them consume the visible page.
const batchSize = 100;
const scanBudget = 500;

type CompositeCursor = { v: number; gen: number; curatedOffset: number; generalOffset: number };

/** Encoding alone does not make offsets stable across mutations. */
export function buildCompositeCursor(
  v: number,
  gen: number,
  curatedOffset: number,
  generalOffset: number,
): string {
  const value = { v, gen, curatedOffset, generalOffset };
  if (!validCompositeCursor(value)) throw new Error('Invalid community cursor');
  return btoa(JSON.stringify(value));
}

function validCompositeCursor(value: unknown): value is CompositeCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const cursor = value as Record<string, unknown>;
  return (
    Object.keys(cursor).sort().join(',') === 'curatedOffset,gen,generalOffset,v' &&
    cursor.v === 1 &&
    [cursor.gen, cursor.curatedOffset, cursor.generalOffset].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
    )
  );
}

export function parseCompositeCursor(cursor: string | null | undefined): CompositeCursor | null {
  if (!cursor || cursor.length > 512) return null;
  try {
    const decoded = atob(cursor);
    if (btoa(decoded) !== cursor) return null;
    const value: unknown = JSON.parse(decoded);
    return validCompositeCursor(value) ? value : null;
  } catch {
    return null;
  }
}

export function pageCuratedRows<Row extends { scan_id: number }, Post>(
  before: number | undefined,
  readBatch: (before: number | undefined, limit: number) => Row[],
  resolve: (row: Row) => Post | null,
): { posts: Post[]; next: number | null } {
  const posts: Post[] = [];
  let cursor = before;
  for (let scanned = 0; scanned < scanBudget; scanned += batchSize) {
    const rows = readBatch(cursor, batchSize + 1);
    const count = Math.min(batchSize, rows.length);
    for (let i = 0; i < count; i++) {
      const row = rows[i]!;
      cursor = row.scan_id;
      const post = resolve(row);
      if (post !== null) posts.push(post);
      if (posts.length === batchSize) return { posts, next: i + 1 < rows.length ? cursor : null };
    }
    if (rows.length <= batchSize) return { posts, next: null };
  }
  // A partially filled (even empty) page may have more eligible records.
  return { posts, next: cursor ?? null };
}
