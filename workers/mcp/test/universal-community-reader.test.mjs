import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readUniversalCommunity } from '../src/universal-community-reader.ts';

const registry = new Map([
  ['alpha', ['general', 'child']],
  ['beta', ['general']],
]);
const filter = { source: 'alpha', audience: 'general' };
const record = (postId, second, extra = {}) => ({
  publicationTimestamp: `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`,
  sourceId: 'alpha',
  postId,
  type: 'art',
  audience: 'general',
  ...extra,
});
const key = (p) => [p.publicationTimestamp, p.sourceId, p.postId].join('|');
function fixture(generalRows, curatedRows, extra = {}) {
  const reader = (rows) => (before) =>
    rows
      .filter((row) => !before || key(row) < key(before))
      .sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0))[0] ?? null;
  return (options = {}) =>
    readUniversalCommunity({
      general: reader(generalRows),
      curated: reader(curatedRows),
      registry,
      filter,
      eligible: () => true,
      ...extra,
      ...options,
    });
}

test('ties sort deterministically and duplicate source-scoped identities merge once', () => {
  const a = record('same', 10);
  const run = fixture(
    [a, record('z', 10), record('same', 10, { sourceId: 'beta' })],
    [a, record('a', 10)],
  );
  assert.deepEqual(
    run().posts.map((p) => p.postId),
    ['z', 'same', 'a'],
  );
  assert.deepEqual(
    run({ filter: { ...filter, source: 'beta' } }).posts.map((p) => p.sourceId),
    ['beta'],
  );
});
test('continuation preserves prefetched items and ignores newer insertions', () => {
  const rows = [record('a', 9), record('c', 7)];
  const run = fixture(rows, [record('b', 8), record('d', 6)]);
  const first = run({ limit: 1 });
  rows.push(record('new', 11));
  const second = run({ limit: 1, cursor: first.next });
  const third = run({ limit: 2, cursor: second.next });
  assert.deepEqual(
    [...first.posts, ...second.posts, ...third.posts].map((p) => p.postId),
    ['a', 'b', 'c', 'd'],
  );
});
test('eligibility is rechecked and filters and approvals fail closed', () => {
  let withdrawn = false;
  const run = fixture(
    [
      record('a', 9),
      record('b', 8),
      record('c', 7, { type: 'video' }),
      record('d', 6, { audience: 'child' }),
    ],
    [],
    {
      eligible: (p) => !(withdrawn && p.postId === 'b'),
    },
  );
  const first = run({ limit: 1 });
  withdrawn = true;
  assert.deepEqual(
    run({ cursor: first.next }).posts.map((p) => p.postId),
    ['c'],
  );
  assert.deepEqual(
    run({ filter: { ...filter, type: 'video' } }).posts.map((p) => p.postId),
    ['c'],
  );
  assert.deepEqual(
    run({ filter: { ...filter, audience: 'child' } }).posts.map((p) => p.postId),
    ['d'],
  );
  assert.deepEqual(run({ filter: { ...filter, source: 'unknown' } }), { posts: [], next: null });
  assert.deepEqual(run({ filter: { source: 'beta', audience: 'child' } }), {
    posts: [],
    next: null,
  });
  assert.throws(() => run({ filter: { ...filter, type: 'video' }, cursor: first.next }), /cursor/);
});
test('bounded scan can return an empty page with a continuation', () => {
  const run = fixture([record('a', 9), record('b', 8), record('c', 7)], [], {
    eligible: (p) => p.postId === 'c',
  });
  const first = run({ scanLimit: 2 });
  assert.deepEqual(first.posts, []);
  assert.ok(first.next);
  assert.deepEqual(
    run({ cursor: first.next }).posts.map((p) => p.postId),
    ['c'],
  );
});
test('invalid cursor and conflicting snapshots fail closed', () => {
  const run = fixture([record('a', 9)], [record('a', 9, { type: 'video' })]);
  assert.deepEqual(run().posts, []);
  assert.throws(() => run({ cursor: 'invalid' }), /cursor/);
});
