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
const { AssetCatalogue, assetDigest } = await import('../src/asset-catalogue.ts');
const { assetContentSchema, canonicalAssetJson } = await import('../src/asset-schema.ts');

function fixture(clock = Date.now) {
  const db = new DatabaseSync(':memory:');
  const storage = {
    sql: {
      exec(query, ...parameters) {
        const data = db.prepare(query).all(...parameters);
        return { toArray: () => data };
      },
    },
    transactionSync(work) {
      db.exec('BEGIN');
      try {
        const value = work();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return {
    db,
    ownerA: new AssetCatalogue(storage, async () => 'synthetic-owner-a-private-id', clock),
    ownerB: new AssetCatalogue(storage, async () => 'synthetic-owner-b-private-id', clock),
    // Two independent consumers share a catalogue, not a copy of its storage.
    consumerOne: new AssetCatalogue(storage),
    consumerTwo: new AssetCatalogue(storage),
  };
}

const object = {
  shape: 'box',
  at: [0, 0.5, 0],
  size: [2, 1, 3],
  color: '#3366aa',
  finish: 'metal',
};
const original = {
  schemaVersion: 1,
  provenance: { origin: 'creator-original', permission: 'pgs-reuse-permitted' },
  objects: [object],
};
const car = { ...original, type: 'vehicle', kind: 'Car' };
const venue = {
  ...original,
  type: 'venue',
  kind: 'Hotel lobby',
  theme: 'Victorian',
  background: '#ddeeff',
};

async function prepare(catalogue, content = car, assetId, expectedRevision = 0) {
  return catalogue.preparePublish({ content, ...(assetId ? { assetId } : {}), expectedRevision });
}

async function confirm(catalogue, plan) {
  return catalogue.confirmPublish({
    candidate: plan.candidate,
    expectedCandidateDigest: plan.expectedCandidateDigest,
    confirm: true,
  });
}

async function publish(catalogue, content = car, assetId, expectedRevision = 0) {
  return confirm(catalogue, await prepare(catalogue, content, assetId, expectedRevision));
}

const pin = (item) => ({ assetId: item.manifest.assetId, revision: item.manifest.revision });

test('two owners and consumers share one canonical catalogue with private ownership and no media', async () => {
  const { ownerA, ownerB, consumerOne, consumerTwo, db } = fixture();
  const a = await publish(ownerA, car);
  const b = await publish(ownerB, venue);
  assert.notEqual(a.manifest.assetId, b.manifest.assetId);
  assert.notEqual(a.manifest.creatorAlias, b.manifest.creatorAlias);
  assert.match(a.manifest.creatorAlias, /^Creator-[a-f0-9]{24}$/);
  assert.deepEqual(await consumerOne.get(pin(a)), await consumerTwo.get(pin(a)));
  assert.equal((await consumerTwo.get(pin(a))).digest, a.digest);
  assert.equal(a.digest, await assetDigest(a.manifest));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_versions').get().count, 2);
  const listing = await consumerOne.list({ type: 'vehicle', kind: 'Car' });
  assert.deepEqual(
    listing.assets.map((x) => x.assetId),
    [a.manifest.assetId],
  );
  assert.equal(listing.assets[0].title, 'Car');
  assert.equal('content' in listing.assets[0], false);
  assert.deepEqual(
    (await ownerA.listMine()).assets.map((x) => x.assetId),
    [a.manifest.assetId],
  );
  assert.deepEqual(
    (await ownerB.listMine()).assets.map((x) => x.assetId),
    [b.manifest.assetId],
  );
  const publicText = JSON.stringify([
    listing,
    await consumerOne.get(pin(a)),
    await ownerA.listMine(),
  ]);
  for (const privateField of [
    'synthetic-owner-a-private-id',
    'synthetic-owner-b-private-id',
    'owner_id',
    'candidate_digest',
  ])
    assert.equal(publicText.includes(privateField), false);
  await assert.rejects(
    consumerOne.preparePublish({ content: car, expectedRevision: 0 }),
    /Verified creator/,
  );
  await assert.rejects(consumerOne.listMine(), /Verified creator/);
});

test('explicit confirmation, candidate integrity, immutable version, retry and cross-owner denial', async () => {
  const { ownerA, ownerB, consumerOne, db } = fixture();
  const draft = await prepare(ownerA);
  assert.equal((await consumerOne.list()).assets.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_versions').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_owners').get().count, 0);
  await assert.rejects(confirm(ownerB, draft), /confirmation mismatch/);
  await assert.rejects(prepare(ownerB, car, draft.candidate.assetId), /Asset unavailable/);
  await assert.rejects(prepare(ownerA, car, draft.candidate.assetId), /Asset unavailable/);
  const forgedDigest = await assetDigest({
    purpose: 'pgs-shared-asset-publish-v1',
    owner: 'synthetic-owner-b-private-id',
    candidate: draft.candidate,
  });
  assert.notEqual(forgedDigest, draft.expectedCandidateDigest);
  const foreignPlan = { candidate: draft.candidate, expectedCandidateDigest: forgedDigest };
  await assert.rejects(confirm(ownerB, foreignPlan), /Creation intent unavailable/);
  const intent = db.prepare('SELECT * FROM shared_asset_creation_intents').get();
  assert.deepEqual(Object.keys(intent).sort(), [
    'asset_id',
    'candidate_digest',
    'expires_at',
    'owner_id',
  ]);
  assert.equal(intent.asset_id, draft.candidate.assetId);
  assert.equal(intent.candidate_digest, draft.expectedCandidateDigest);
  assert.equal(intent.owner_id, 'synthetic-owner-a-private-id');
  assert.equal(intent.expires_at, draft.expiresAt);
  assert.equal(JSON.stringify(await consumerOne.list()).includes(draft.candidate.assetId), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_versions').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_owners').get().count, 0);
  await assert.rejects(
    ownerA.confirmPublish({
      candidate: draft.candidate,
      expectedCandidateDigest: draft.expectedCandidateDigest,
      confirm: false,
    }),
  );
  await assert.rejects(
    ownerA.confirmPublish({
      candidate: { ...draft.candidate, content: { ...car, kind: 'Van' } },
      expectedCandidateDigest: draft.expectedCandidateDigest,
      confirm: true,
    }),
    /confirmation mismatch/,
  );
  const first = await confirm(ownerA, draft);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    0,
  );
  const repeated = await confirm(ownerA, draft);
  assert.equal(repeated.alreadyPublished, true);
  assert.deepEqual(repeated.manifest, first.manifest);
  assert.equal(repeated.digest, first.digest);
  await assert.rejects(confirm(ownerB, draft), /confirmation mismatch/);
  await assert.rejects(confirm(ownerB, foreignPlan), /Asset unavailable/);
  await assert.rejects(prepare(ownerB, car, first.manifest.assetId, 1), /Asset unavailable/);
  await assert.rejects(
    prepare(ownerA, { ...car, kind: 'Van' }, first.manifest.assetId, 0),
    /immutable/,
  );
  await assert.rejects(prepare(ownerA, venue, first.manifest.assetId, 1), /type is immutable/);
  const second = await publish(ownerA, { ...car, kind: 'Van' }, first.manifest.assetId, 1);
  assert.equal(second.manifest.revision, 2);
  assert.equal(second.manifest.creatorAlias, first.manifest.creatorAlias);
  assert.equal((await consumerOne.get(pin(first))).digest, first.digest);
  assert.equal((await consumerOne.list()).assets[0].revision, 2);
  assert.equal((await consumerOne.list({ kind: 'Car' })).assets.length, 0);
  assert.equal((await confirm(ownerA, draft)).alreadyPublished, true);
});

test('bounded server creation intents expire, free quota and cannot be resurrected or forged', async () => {
  let now = 1_800_000_000_000;
  const { ownerA, ownerB, consumerOne, db } = fixture(() => now);
  const pending = [];
  for (let i = 0; i < 4; i++) pending.push(await prepare(ownerA));
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    4,
  );
  await assert.rejects(prepare(ownerA), /Creation intent limit/);
  const other = await prepare(ownerB);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    5,
  );
  const committed = await confirm(ownerA, pending[0]);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    4,
  );
  const additional = await prepare(ownerA);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    5,
  );
  // Exact expiry boundary is denied. No forged digest, existing ID proposal,
  // or later prepare call can resurrect an uncommitted expired reservation.
  now = additional.expiresAt;
  await assert.rejects(confirm(ownerA, pending[1]), /Creation intent unavailable or expired/);
  await assert.rejects(confirm(ownerB, other), /Creation intent unavailable or expired/);
  await assert.rejects(prepare(ownerA, car, pending[1].candidate.assetId), /Asset unavailable/);
  const renewed = await prepare(ownerA);
  assert.notEqual(renewed.candidate.assetId, pending[1].candidate.assetId);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    1,
  );
  await assert.rejects(confirm(ownerA, pending[1]), /Creation intent unavailable or expired/);
  await confirm(ownerA, renewed);
  assert.equal((await confirm(ownerA, pending[0])).alreadyPublished, true);
  assert.equal((await consumerOne.get(pin(committed))).digest, committed.digest);
  assert.equal((await consumerOne.list()).assets.length, 2);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    0,
  );
});

test('first publication rolls back alias, asset, version and reservation consumption on SQL failure', async () => {
  const { ownerA, consumerOne, db } = fixture();
  const draft = await prepare(ownerA);
  db.exec(`CREATE TRIGGER synthetic_insert_failure BEFORE INSERT ON shared_asset_versions
    BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END`);
  await assert.rejects(confirm(ownerA, draft), /synthetic storage failure/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_owners').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_assets').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_versions').get().count, 0);
  const intent = db.prepare('SELECT candidate_digest FROM shared_asset_creation_intents').get();
  assert.equal(intent.candidate_digest, draft.expectedCandidateDigest);
  assert.equal((await consumerOne.list()).assets.length, 0);
  db.exec('DROP TRIGGER synthetic_insert_failure');
  const result = await confirm(ownerA, draft);
  assert.equal((await consumerOne.get(pin(result))).digest, result.digest);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    0,
  );
});

test('global pending creation quota is bounded and expired reservations are pruned', async () => {
  let now = 1_800_000_000_000;
  const { ownerA, consumerOne, db } = fixture(() => now);
  await consumerOne.list();
  const insert = db.prepare(
    'INSERT INTO shared_asset_creation_intents (asset_id, owner_id, candidate_digest, expires_at) VALUES (?,?,?,?)',
  );
  for (let i = 0; i < 256; i++) {
    insert.run(
      `asset-${i.toString(16).padStart(32, '0')}`,
      `synthetic-other-owner-${i}`,
      `sha256:${'a'.repeat(64)}`,
      now + 100,
    );
  }
  await assert.rejects(prepare(ownerA), /Creation intent limit/);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    256,
  );
  now += 100;
  await prepare(ownerA);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM shared_asset_creation_intents').get().count,
    1,
  );
  assert.equal((await consumerOne.list()).assets.length, 0);
});

test('concurrent first publications share an alias; competing updates permit only one revision', async () => {
  const { ownerA, db } = fixture();
  const [one, two] = await Promise.all([publish(ownerA), publish(ownerA, venue)]);
  assert.equal(one.manifest.creatorAlias, two.manifest.creatorAlias);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_owners').get().count, 1);
  const p = await prepare(ownerA, { ...car, kind: 'Van' }, one.manifest.assetId, 1);
  const q = await prepare(ownerA, { ...car, kind: 'Scooter' }, one.manifest.assetId, 1);
  const results = await Promise.allSettled([confirm(ownerA, p), confirm(ownerA, q)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /immutable/);
  assert.equal(
    db
      .prepare('SELECT COUNT(*) AS count FROM shared_asset_versions WHERE asset_id=?')
      .get(one.manifest.assetId).count,
    2,
  );
});

test('retirement is owned, CAS confirmed and idempotent; old pins remain publicly resolvable', async () => {
  const { ownerA, ownerB, consumerTwo } = fixture();
  const first = await publish(ownerA);
  const oldRetire = await ownerA.prepareRetire({ assetId: first.manifest.assetId });
  await assert.rejects(
    ownerB.prepareRetire({ assetId: first.manifest.assetId }),
    /Asset unavailable/,
  );
  const second = await publish(ownerA, { ...car, kind: 'Van' }, first.manifest.assetId, 1);
  const retirement = await ownerA.prepareRetire({ assetId: first.manifest.assetId });
  const input = ({ alreadyRetired, ...rest }) => ({ ...rest, confirm: true });
  await assert.rejects(ownerA.confirmRetire(input(oldRetire)), /changed/);
  await assert.rejects(ownerB.confirmRetire(input(retirement)), /Asset unavailable/);
  assert.equal((await ownerA.confirmRetire(input(retirement))).alreadyRetired, false);
  assert.equal((await ownerA.confirmRetire(input(retirement))).alreadyRetired, true);
  assert.equal((await consumerTwo.list()).assets.length, 0);
  assert.equal((await ownerA.listMine()).assets[0].retired, true);
  assert.equal((await consumerTwo.get(pin(first))).digest, first.digest);
  assert.equal((await consumerTwo.get(pin(second))).digest, second.digest);
  await assert.rejects(prepare(ownerA, car, first.manifest.assetId, 2), /retired/);
  assert.equal(await consumerTwo.get({ assetId: first.manifest.assetId, revision: 3 }), null);
});

test('strict schemas reject identity overrides, arbitrary URLs/scripts, illegal geometry and unverified licenses', async () => {
  const { ownerA } = fixture();
  assert.equal(assetContentSchema.safeParse(venue).success, true);
  for (const invalid of [
    { ...car, ownerId: 'spoofed' },
    { ...car, title: '<script>evil()</script>' },
    { ...car, uri: 'https://example.invalid/model.glb' },
    { ...car, provenance: { origin: 'unknown-third-party', permission: 'pgs-reuse-permitted' } },
    { ...car, schemaVersion: 2 },
    { ...car, objects: [{ ...object, script: 'test()' }] },
    { ...car, objects: [{ ...object, at: [Infinity, 0, 0] }] },
    { ...car, objects: [{ ...object, size: [0, 1, 1] }] },
    {
      ...car,
      objects: [
        { ...object, shape: 'mesh', vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], triangles: [0, 1, 3] },
      ],
    },
    {
      ...car,
      objects: [{ ...object, vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], triangles: [0, 1, 2] }],
    },
    {
      ...venue,
      lighting: Array(7).fill({ at: [0, 0, 0], color: '#ffffff', intensity: 1, distance: 2 }),
    },
    { ...car, objects: Array(241).fill(object) },
  ])
    assert.equal(assetContentSchema.safeParse(invalid).success, false);
  await assert.rejects(
    ownerA.preparePublish({ content: car, expectedRevision: 0, ownerId: 'spoofed' }),
  );
  await assert.rejects(
    ownerA.preparePublish({ content: car, expectedRevision: 0, creatorAlias: 'private-profile' }),
  );
});

test('aggregate vertex, face and serialized mobile budgets are enforced independently', () => {
  const mesh = {
    ...object,
    shape: 'mesh',
    vertices: Array(12000).fill(0.12345678901234566),
    triangles: Array(18000).fill(3999),
  };
  const smallMesh = { ...mesh, vertices: Array(9).fill(0), triangles: [0, 1, 2] };
  assert.equal(assetContentSchema.safeParse({ ...car, objects: [smallMesh] }).success, true);
  const vertexOver = assetContentSchema.safeParse({
    ...car,
    objects: Array(3).fill({ ...mesh, triangles: [0, 1, 2] }),
  });
  assert.equal(vertexOver.success, false);
  assert.ok(vertexOver.error.issues.some((i) => i.message === 'Mesh budget exceeded'));
  const facesOver = assetContentSchema.safeParse({
    ...car,
    objects: Array(2).fill({ ...smallMesh, triangles: Array(24000).fill(2) }),
  });
  assert.equal(facesOver.success, false);
  assert.ok(facesOver.error.issues.some((i) => i.message === 'Mesh budget exceeded'));
  const byteOver = assetContentSchema.safeParse({ ...car, objects: [mesh, mesh] });
  assert.equal(byteOver.success, false);
  assert.ok(
    byteOver.error.issues.some((i) => i.message === 'Asset exceeds serialized byte budget'),
  );
  assert.ok(!byteOver.error.issues.some((i) => i.message === 'Mesh budget exceeded'));
});

test('public and owner pages bound results and respect filtering; per-owner quota does not block another creator', async () => {
  const { ownerA, ownerB, consumerOne, db } = fixture();
  const all = [];
  for (let i = 0; i < 40; i++) all.push(await publish(ownerA));
  const page = await consumerOne.list({ type: 'vehicle' });
  assert.equal(page.assets.length, 24);
  assert.ok(page.next);
  const next = await consumerOne.list({ type: 'vehicle', before: page.next });
  assert.equal(next.assets.length, 16);
  assert.equal(next.next, null);
  const ids = [...page.assets, ...next.assets].map((x) => x.assetId);
  assert.equal(new Set(ids).size, 40);
  assert.equal((await ownerA.listMine()).assets.length, 24);
  await assert.rejects(prepare(ownerA), /revision limit/);
  await assert.rejects(prepare(ownerA, car, all[0].manifest.assetId, 1), /revision limit/);
  await publish(ownerB);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM shared_asset_versions').get().count, 41);
  await assert.rejects(consumerOne.list({ type: 'vehicle', before: -1 }));
  await assert.rejects(consumerOne.list({ ownerId: 'spoofed' }));
});

test('canonical hash is key-order independent and corrupted durable rows fail closed', async () => {
  const { ownerA, consumerOne, db } = fixture();
  assert.equal(canonicalAssetJson({ b: 1, a: ['x', 3] }), '{"a":["x",3],"b":1}');
  assert.equal(await assetDigest({ a: 1, b: 2 }), await assetDigest({ b: 2, a: 1 }));
  const result = await publish(ownerA);
  db.prepare('UPDATE shared_asset_versions SET digest=? WHERE asset_id=?').run(
    `sha256:${'0'.repeat(64)}`,
    result.manifest.assetId,
  );
  await assert.rejects(consumerOne.get(pin(result)), /integrity/);
  await assert.rejects(consumerOne.list(), /integrity/);
});
