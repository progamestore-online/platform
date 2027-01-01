import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    return specifier.startsWith('.') &&
      specifier.endsWith('.js') &&
      context.parentURL?.includes('/src/')
      ? next(`${specifier.slice(0, -3)}.ts`, context)
      : next(specifier, context);
  },
});
const { AssetCatalogue } = await import('../src/asset-catalogue.ts');
const { handleAssetCatalogue } = await import('../src/asset-catalogue-pilot.ts');
const { createSharedAssetCatalogueClient, sharedAssetPin } = await import(
  '../../../packages/games-sdk/src/assets.ts'
);

test('public SDK accepts actual platform-produced exact pins across revisions and retirement; disabled server stops cache use', async () => {
  const db = new DatabaseSync(':memory:');
  const storage = {
    sql: {
      exec(query, ...args) {
        const data = db.prepare(query).all(...args);
        return { toArray: () => data };
      },
    },
    transactionSync(work) {
      db.exec('BEGIN');
      try {
        const out = work();
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  const owner = 'synthetic-private-owner-id';
  const catalogue = new AssetCatalogue(storage, async () => owner);
  const content = {
    schemaVersion: 1,
    type: 'venue',
    theme: 'Art Deco',
    kind: 'Café',
    background: '#E8C5AA',
    provenance: { origin: 'creator-original', permission: 'pgs-reuse-permitted' },
    objects: [
      {
        shape: 'box',
        at: [0, 0, 0],
        size: [10, 0.1, 10],
        rotation: [0, 5, 0],
        color: '#ABCDEf',
        finish: 'marble',
      },
      {
        shape: 'mesh',
        at: [0, 1, 0],
        size: [1, 1, 1],
        color: '#aabbcc',
        finish: 'metal',
        vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0],
        triangles: [0, 1, 2],
      },
    ],
    lighting: [{ at: [0, 3, 0], color: '#ffffff', intensity: 3, distance: 8 }],
  };
  async function publish(input) {
    const plan = await catalogue.preparePublish(input);
    return catalogue.confirmPublish({
      candidate: plan.candidate,
      expectedCandidateDigest: plan.expectedCandidateDigest,
      confirm: true,
    });
  }
  const first = await publish({ expectedRevision: 0, content });
  const options = {
    enabled: true,
    storage: () => ({
      assetCatalogueList: (input) => catalogue.list(input),
      assetCatalogueGet: (input) => catalogue.get(input),
    }),
  };
  let network = true;
  const sdk = createSharedAssetCatalogueClient({ enabled: true }, async (url, init) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.method, 'GET');
    if (!network) throw new Error('synthetic offline');
    return handleAssetCatalogue(new Request(url, init), options);
  });
  const listing = await sdk.list({ type: 'venue' });
  assert.equal(listing.status, 'ok');
  const publicSummary = listing.value.assets[0];
  const pin = sharedAssetPin(publicSummary);
  assert.equal(pin.assetId, first.manifest.assetId);
  assert.equal(pin.digest, first.digest);
  assert.equal(JSON.stringify(listing).includes(owner), false);
  assert.deepEqual(await sdk.get(pin), {
    status: 'ok',
    value: { manifest: first.manifest, digest: first.digest },
  });
  const second = await publish({
    assetId: pin.assetId,
    expectedRevision: 1,
    content: { ...content, background: '#123456' },
  });
  assert.equal((await sdk.list()).value.assets[0].revision, 2);
  const plan = await catalogue.prepareRetire({ assetId: pin.assetId });
  const { alreadyRetired, ...exact } = plan;
  assert.equal(alreadyRetired, false);
  await catalogue.confirmRetire({ ...exact, confirm: true });
  assert.deepEqual((await sdk.list()).value, { assets: [], next: null });
  assert.equal((await sdk.get(pin)).value.digest, first.digest);
  assert.equal(
    (await sdk.get({ ...pin, revision: 2, digest: second.digest })).value.digest,
    second.digest,
  );
  network = false;
  assert.equal((await sdk.get(pin)).status, 'cached');
  network = true;
  options.enabled = false;
  assert.equal((await sdk.get(pin)).status, 'not-found');
  network = false;
  assert.equal((await sdk.get(pin)).status, 'unavailable');
});
