import assert from 'node:assert/strict';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(s,c,n){
  if(s === 'cloudflare:workers') return {url:'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit:true};
  return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c);
}`)}`,
);
const { GameRegistry } = await import('../src/game-registry.ts');

function registry() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query, ...args) {
      return { toArray: () => db.prepare(query).all(...args) };
    },
  };
  // SQL executes immediately in Durable Objects, including schema statements.
  const eager = {
    exec(query, ...args) {
      const rows = sql.exec(query, ...args).toArray();
      return { toArray: () => rows };
    },
  };
  return { store: new GameRegistry({ storage: { sql: eager } }, {}), db };
}
const input = {
  gameId: 'new-game',
  name: 'New game',
  template: 'template-realtime',
  ownerId: 'owner',
};

test('reservation stores a random creation id and all step state', async () => {
  const { store } = registry();
  const first = await store.reserveCreation(input);
  assert.match(first.creationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(
    { ...first },
    {
      creationId: first.creationId,
      gameId: input.gameId,
      name: input.name,
      template: input.template,
      ownerId: input.ownerId,
      state: 'running',
      reserveStep: 'done',
      repoStep: 'pending',
      scaffoldStep: 'pending',
      ownerStep: 'pending',
      repoId: null,
      error: null,
    },
  );
  assert.deepEqual({ ...(await store.getCreation(first.creationId)) }, { ...first });
  assert.equal(await store.getCreation('unknown'), null);
  const second = await store.reserveCreation({ ...input, gameId: 'another-game' });
  assert.notEqual(first.creationId, second.creationId);
});

test('concurrent reservations have one winner; existing games and other owners are refused', async () => {
  const { store, db } = registry();
  const attempts = await Promise.allSettled([
    store.reserveCreation(input),
    store.reserveCreation({ ...input, gameId: 'NEW-GAME' }),
  ]);
  assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter((x) => x.status === 'rejected').length, 1);
  await assert.rejects(store.reserveCreation({ ...input, ownerId: 'other' }), /reserved/);
  db.prepare(
    "INSERT INTO games(id, name, repo, state) VALUES ('existing', 'Existing', 'repo', 'ready')",
  ).run();
  await assert.rejects(store.reserveCreation({ ...input, gameId: 'EXISTING' }), /recorded/);
});

test('only the same owner can resume a failed creation without losing progress', async () => {
  const { store, db } = registry();
  const record = await store.reserveCreation(input);
  await store.updateCreation(record.creationId, {
    state: 'failed',
    reserveStep: 'done',
    repoStep: 'done',
    scaffoldStep: 'failed',
    ownerStep: 'pending',
    repoId: 123,
    error: 'failed',
  });
  await assert.rejects(store.reserveCreation({ ...input, ownerId: 'other' }), /reserved/);
  db.prepare(
    "INSERT INTO games(id, name, repo, owner_id, state) VALUES ('new-game', 'New', 'progamestore-online/new-game', 'owner', 'ready')",
  ).run();
  const resumed = await store.reserveCreation({
    ...input,
    name: 'different',
    template: 'different',
  });
  assert.equal(resumed.creationId, record.creationId);
  assert.equal(resumed.name, input.name);
  assert.equal(resumed.template, input.template);
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.repoId, 123);
  assert.equal(resumed.scaffoldStep, 'failed');
  assert.equal(resumed.error, null);
  await assert.rejects(store.reserveCreation(input), /reserved/);
  await assert.rejects(
    store.updateCreation('missing', { ...resumed, state: 'failed' }),
    /Unknown creation/,
  );
});
