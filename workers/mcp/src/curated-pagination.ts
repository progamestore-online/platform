// Scan ineligible rows without letting them consume the visible page.
const batchSize = 100;
const scanBudget = 500;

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
      if (posts.length === batchSize)
        return { posts, next: i + 1 < rows.length ? cursor : null };
    }
    if (rows.length <= batchSize) return { posts, next: null };
  }
  // A partially filled (even empty) page may have more eligible records.
  return { posts, next: cursor ?? null };
}
