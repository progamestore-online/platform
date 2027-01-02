import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  buildCompositeCursor,
  pageCuratedRows,
  parseCompositeCursor,
} from '../src/curated-pagination.ts';

test('composite cursor encoding validates version, shape, and bounds', () => {
  const cursor = buildCompositeCursor(1, 10, 20, 30);
  assert.deepEqual(parseCompositeCursor(cursor), {
    v: 1,
    gen: 10,
    curatedOffset: 20,
    generalOffset: 30,
  });
  assert.equal(parseCompositeCursor('invalid'), null);
  assert.equal(
    parseCompositeCursor(
      btoa(JSON.stringify({ v: 2, gen: 1, curatedOffset: 0, generalOffset: 0 })),
    ),
    null,
  );
  assert.equal(
    parseCompositeCursor(
      btoa(JSON.stringify({ v: 1, gen: -1, curatedOffset: 0, generalOffset: 0 })),
    ),
    null,
  );
  assert.equal(
    parseCompositeCursor(
      btoa(JSON.stringify({ v: 1, gen: 1, curatedOffset: 0, generalOffset: 0, extra: true })),
    ),
    null,
  );
  assert.throws(() => buildCompositeCursor(2, 1, 0, 0));
});

function fixture(count, eligible) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE posts (id INTEGER PRIMARY KEY, approved INTEGER NOT NULL)');
  const insert = db.prepare('INSERT INTO posts VALUES (?, ?)');
  for (let i = 1; i <= count; i++) insert.run(i, Number(eligible(i)));
  let reads = 0;
  return {
    page: (before) =>
      pageCuratedRows(
        before,
        (cursor, limit) => {
          reads++;
          return db
            .prepare(
              'SELECT id AS scan_id, approved FROM posts WHERE id < ? ORDER BY id DESC LIMIT ?',
            )
            .all(cursor ?? Number.MAX_SAFE_INTEGER, limit);
        },
        (row) => (row.approved ? row.scan_id : null),
      ),
    reads: () => reads,
    insert: (id, approved) => insert.run(id, Number(approved)),
  };
}
test('older eligible posts are visible beyond 100 newer ineligible records', () => {
  const f = fixture(155, (id) => id < 5);
  assert.deepEqual(f.page(), { posts: [4, 3, 2, 1], next: null });
});
test('bounded empty page can continue to older records', () => {
  const f = fixture(601, (id) => id === 1);
  const page = f.page();
  assert.equal(f.reads(), 5);
  assert.deepEqual(page, { posts: [], next: 102 });
  assert.deepEqual(f.page(page.next), { posts: [1], next: null });
});
test('keyset continuation cannot skip or repeat posts when newer posts arrive', () => {
  const f = fixture(230, (id) => id % 2 === 0);
  const page = f.page();
  assert.equal(page.posts.length, 100);
  f.insert(231, true);
  const second = f.page(page.next);
  assert.deepEqual(
    [...page.posts, ...second.posts],
    Array.from({ length: 115 }, (_, i) => 230 - 2 * i),
  );
  assert.equal(second.next, null);
});
test('exactly full terminal page has no next cursor', () => {
  const f = fixture(100, () => true);
  assert.equal(f.page().next, null);
});
