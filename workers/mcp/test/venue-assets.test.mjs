import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { publishVenueAsset, venueAssetSchema, venueAssetGuide } = await import(
  '../src/tools/venue-assets.ts'
);
const asset = venueAssetGuide.shapeExamples.asset;
const owner = 'owner-user',
  current = 'a'.repeat(40),
  next = 'b'.repeat(40);
const registry = {
  listGames: async () => [
    {
      id: 'influenca',
      repo: 'progamestore-online/influenca',
      ownerId: owner,
      name: 'Influenca',
      state: 'ready',
      createdAt: null,
    },
  ],
};
test('venue asset contract rejects wrong versions, injection, nonfinite geometry and oversize scenes', () => {
  assert.ok(venueAssetSchema.safeParse(asset).success);
  for (const a of [
    { ...asset, schema: 2 },
    { ...asset, id: ['venue-victorian-lobby'] },
    { ...asset, script: 'evil' },
    { ...asset, objects: [{ ...asset.objects[0], url: 'https://example.com' }] },
    { ...asset, objects: [{ ...asset.objects[0], at: [0, 1000, 0] }] },
    {
      ...asset,
      objects: [
        {
          ...asset.objects[0],
          shape: 'mesh',
          vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0],
          triangles: [0, 1, 999],
        },
      ],
    },
  ])
    assert.equal(venueAssetSchema.safeParse(a).success, false);
});
test('venue publication is owner-only, dry-run first, immutable, and compare-and-swap', async () => {
  const original = globalThis.fetch,
    calls = [];
  let manifest = { schema: 1, assets: [] },
    sha = current;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, method: options.method });
    if (url.includes('/git/trees/HEAD'))
      return Response.json({
        tree: [{ path: 'public/creator-venues.json', type: 'blob', mode: '100644' }],
      });
    if (url.includes('/contents/public/creator-venues.json') && options.method === 'GET') {
      const content = JSON.stringify(manifest);
      return Response.json({
        type: 'file',
        sha,
        encoding: 'base64',
        content: Buffer.from(content).toString('base64'),
        size: Buffer.byteLength(content),
      });
    }
    if (url.includes('/contents/public/creator-venues.json') && options.method === 'PUT') {
      const body = JSON.parse(options.body);
      assert.equal(body.sha, sha);
      assert.equal(body.branch, 'main');
      manifest = JSON.parse(Buffer.from(body.content, 'base64').toString());
      sha = next;
      return Response.json({ commit: { sha: next } });
    }
    throw new Error(url);
  };
  const publish = (user, params, readOnly) =>
    publishVenueAsset(
      registry,
      user,
      { game_id: 'influenca', asset, dry_run: true, ...params },
      readOnly,
      'fake-token',
    );
  try {
    await assert.rejects(publish('other', {}), /ownership/);
    await assert.rejects(publish(owner, { dry_run: false }), /Confirmation/);
    await assert.rejects(publish(owner, {}, '1'), /read-only/);
    const plan = await publish(owner, {});
    assert.equal(plan.manifest_sha, current);
    assert.ok(!calls.some((c) => c.method === 'PUT'));
    await assert.rejects(
      publish(owner, { dry_run: false, confirm: true, expected_manifest_sha: 'c'.repeat(40) }),
      /Catalogue changed/,
    );
    const result = await publish(owner, {
      dry_run: false,
      confirm: true,
      expected_manifest_sha: current,
    });
    assert.equal(result.sha, next);
    assert.equal(result.release_pending, true);
    assert.equal(manifest.assets.length, 1);
    assert.equal(
      (await publish(owner, { dry_run: false, confirm: true, expected_manifest_sha: next }))
        .already_published,
      true,
    );
    await assert.rejects(
      publish(owner, { asset: { ...asset, background: '#000000' } }),
      /immutable/,
    );
    await assert.rejects(publish(owner, { asset: { ...asset, revision: 3 } }), /next revision/);
    const p2 = await publish(owner, { asset: { ...asset, revision: 2 } });
    assert.equal(p2.revision, 2);
    assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
  } finally {
    globalThis.fetch = original;
  }
});
