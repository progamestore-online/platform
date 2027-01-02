import assert from 'node:assert/strict';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(s,c,n){
  return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c);
}`)}`,
);
const { CuratedCommunityStore, CuratedConflict } = await import('../src/curated-community.ts');

const manifest = {
  topics: {
    pets: {
      patterns: { greeting: { slots: { animal: { cat: 'cat' } }, template: 'Hello {animal}!' } },
      artIds: ['cat'],
      animationIds: ['bounce'],
      characterIds: ['avatar'],
    },
  },
};
const recipe = {
  version: 1,
  topicId: 'pets',
  patternId: 'greeting',
  slots: { animal: 'cat' },
  artId: 'cat',
  animationId: 'bounce',
  characterId: 'avatar',
};
const capability = 'a'.repeat(64);
const intent = 'c'.repeat(64);
const presets = () => ({
  influenca: {
    gameId: 'influenca',
    approved: true,
    detailRoute: '/?post=synthetic',
    recipes: manifest,
  },
});

function fixture() {
  const db = new DatabaseSync(':memory:');
  let now = 1000;
  const storage = {
    sql: {
      exec(sql, ...args) {
        const rows = db.prepare(sql).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync(work) {
      db.exec('BEGIN');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const sources = presets();
  let allowed = true;
  return {
    db,
    storage,
    sources,
    revoke: () => {
      allowed = false;
    },
    advance: (time) => {
      now = time;
    },
    store: new CuratedCommunityStore(
      storage,
      sources,
      () => allowed,
      () => now,
    ),
  };
}
const input = {
  source: 'influenca',
  gameId: 'influenca',
  audience: 'child',
  expiresAt: 5000,
  recipe,
};

test('transactional creation survives reinstantiation, retries safely and stores only a capability hash', async () => {
  const { db, storage, store } = fixture();
  const id = await store.put(input, capability, intent);
  assert.match(id, /^cc-[a-f0-9]{32}$/);
  assert.equal(
    await new CuratedCommunityStore(
      storage,
      presets(),
      () => true,
      () => 1000,
    ).put(input, capability, intent),
    id,
  );
  await assert.rejects(store.put({ ...input, audience: 'general' }, capability, intent));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM curated_entries_v1').get().count, 1);
  assert.notEqual(
    db.prepare('SELECT capability_hash FROM curated_entries_v1').get().capability_hash,
    capability,
  );
  assert.equal(store.detail(id).id, id);
  assert.equal(await store.remove(id, 'b'.repeat(64)), false);
  assert.equal(await store.remove(id, capability), true);
  assert.equal(await store.remove(id, capability), false);
  await assert.rejects(store.put(input, capability, intent));
});

test('rejects untrusted fields, unknown presets, mismatched source and unbounded expiry', async () => {
  const { store, db } = fixture();
  for (const value of [
    { ...input, text: 'arbitrary' },
    { ...input, mediaUrl: 'https://example.invalid' },
    { ...input, eligible: true },
    { ...input, author: 'someone' },
    { ...input, audience: undefined },
    { ...input, source: 'canvas-club' },
    { ...input, expiresAt: 1000 },
    { ...input, expiresAt: 1000 + 366 * 86400000 },
    { ...input, recipe: { ...recipe, artId: 'unknown' } },
  ])
    await assert.rejects(store.put(value, capability, intent));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM curated_entries_v1').get().count, 0);
});

test('expiry fails closed and cannot be extended with a retry', async () => {
  const { store, advance } = fixture();
  const id = await store.put(input, capability, intent);
  advance(5000);
  assert.equal(store.detail(id), null);
  assert.deepEqual(store.list(), []);
  await assert.rejects(store.put({ ...input, expiresAt: 6000 }, capability, intent));
});

test('distinct intents coexist and changed payload conflicts', async () => {
  const { store } = fixture();
  const first = await store.put(input, capability, intent);
  const second = await store.put(input, capability, 'd'.repeat(64));
  assert.notEqual(first, second);
  assert.equal(store.list().length, 2);
  await assert.rejects(
    store.put({ ...input, audience: 'general' }, capability, intent),
    CuratedConflict,
  );
});

test('trusted approval and revocation are checked on every read', async () => {
  const { store, sources, revoke } = fixture();
  const id = await store.put(input, capability, intent);
  assert.equal(store.detail(id).sourceRoute, '/?post=synthetic');
  sources.influenca.approved = false;
  assert.deepEqual(store.list(), []);
  sources.influenca.approved = true;
  sources.influenca.revoked = true;
  assert.equal(store.detail(id), null);
  sources.influenca.revoked = false;
  revoke();
  assert.equal(store.detail(id), null);
  assert.equal(store.detail('cc-' + '0'.repeat(32)), null);
});

test('route templates are not returned as exact routes', async () => {
  const { store, sources } = fixture();
  const id = await store.put(input, capability, intent);
  sources.influenca.detailRoute = '/?drawing={id}';
  assert.equal(store.detail(id).sourceRoute, undefined);
});

test('curated listing skips more than 100 newer unapproved records', async () => {
  const { store, storage, sources } = fixture();
  const visible = await store.put(input, capability, intent);
  for (let i = 0; i < 101; i++)
    await store.put(input, capability, (i + 1).toString(16).padStart(64, '0'));
  const approved = new CuratedCommunityStore(
    storage,
    sources,
    (id) => id === visible,
    () => 1000,
  );
  assert.deepEqual(
    approved.listPage().posts.map((post) => post.id),
    [visible],
  );
  assert.equal(approved.listPage().next, null);
});

test('universal timestamp is fixed at creation and historical entries are withheld', async () => {
  const { store, db, advance } = fixture();
  const id = await store.put(input, capability, intent);
  assert.equal(store.universalDetail(id).publicationTimestamp, '1970-01-01T00:00:01.000Z');
  advance(2000);
  assert.equal(await store.put(input, capability, intent), id);
  assert.equal(store.universalDetail(id).publicationTimestamp, '1970-01-01T00:00:01.000Z');
  db.prepare('DELETE FROM curated_publication_v1 WHERE source_id = ?').run(id);
  assert.equal(store.universalDetail(id), null);
  assert.equal(store.detail(id).id, id);
  assert.equal(await store.put(input, capability, intent), id);
  assert.equal(store.universalDetail(id), null);
});
