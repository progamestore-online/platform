import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent("export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}")}`,
);
const { observeWfpPrivateAssetBytes } = await import('../src/wfp-private-asset-readback.ts');
const { firstAssetManifest } = await import('../src/first-asset-proof.ts');
const { assetContentType } = await import('../src/artifact-manifest.ts');
const digest = (s) => createHash('sha256').update(s).digest('hex');

async function fixture(gameId = 'car-studio') {
  const sourceSha = 'b'.repeat(40);
  const files = new Map([
    ['index.html', '<html>studio</html>'],
    ['assets/app.js', 'export const fixture = 1;'],
    ['pgs-build-id.txt', `${sourceSha}\n`],
    ['pgs-release-proof.json', '{"schema":1}'],
  ]);
  const entries = [...files].map(([path, b]) => ({
    path,
    size: Buffer.byteLength(b),
    sha256: digest(b),
  }));
  const manifest = await firstAssetManifest(entries);
  const identity = {
    gameId,
    creationId: '4052496a-261c-41e7-8e12-51b6ac56a9cb',
    namespaceId: '6a9a432d-47cf-4fac-b89b-c81872e725d5',
    sourceSha,
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    scriptTag: 'c'.repeat(32),
    scriptEtag: 'provider-etag-1',
    assetManifestSha256: manifest.sha256,
    markerSha256: digest(files.get('pgs-build-id.txt')),
    proofSha256: digest(files.get('pgs-release-proof.json')),
    assets: entries,
  };
  const calls = [];
  let alter = (r) => r;
  const binding = {
    get(scriptName, args, options) {
      calls.push({ scriptName, args, options });
      return {
        async fetch(req) {
          calls.push(req);
          const path =
            new URL(req.url).pathname === '/' ? 'index.html' : new URL(req.url).pathname.slice(1);
          return alter(
            new Response(files.get(path), { headers: { 'content-type': assetContentType(path) } }),
            path,
          );
        },
      };
    },
  };
  return {
    identity,
    calls,
    files,
    binding,
    alter: (fn) => {
      alter = fn;
    },
  };
}

for (const game of ['car-studio', 'venue-studio']) {
  test(`${game}: byte observation uses exact creation-derived private binding and canonical routes`, async () => {
    const f = await fixture(game);
    const proof = await observeWfpPrivateAssetBytes(f.identity, f.binding);
    assert.equal(proof.state, 'PRIVATE_ASSET_BYTES_OBSERVED');
    assert.equal(proof.assetManifestSha256, f.identity.assetManifestSha256);
    assert.deepEqual(f.calls[0], {
      scriptName: 'pgs-4052496a261c41e78e1251b6ac56a9cb',
      args: {},
      options: { limits: { cpuMs: 50, subRequests: 20 } },
    });
    assert.equal(f.calls.length, 5);
    assert.deepEqual(
      f.calls
        .slice(1)
        .map((r) => new URL(r.url).pathname)
        .sort(),
      ['/', '/assets/app.js', '/pgs-build-id.txt', '/pgs-release-proof.json'],
    );
    for (const r of f.calls.slice(1)) {
      assert.equal(new URL(r.url).hostname, `${game}.progamestore.online`);
      assert.equal(r.method, 'GET');
      assert.equal(r.redirect, 'manual');
      assert.equal(r.headers.get('cookie'), null);
      assert.equal(r.headers.get('authorization'), null);
    }
  });
}
test('unknown game or mismatched manifest cannot trigger any dispatch', async () => {
  const f = await fixture('influenca');
  await assert.rejects(observeWfpPrivateAssetBytes(f.identity, f.binding));
  f.identity.gameId = 'car-studio';
  f.identity.assetManifestSha256 = 'z'.repeat(64);
  await assert.rejects(observeWfpPrivateAssetBytes(f.identity, f.binding));
  assert.equal(f.calls.length, 0);
});
test('unapproved route rejected before any dispatch even when manifest matches', async () => {
  const f = await fixture();
  f.identity.assets.push({ path: 'api/private.json', size: 0, sha256: digest('') });
  f.identity.assetManifestSha256 = (await firstAssetManifest(f.identity.assets)).sha256;
  await assert.rejects(observeWfpPrivateAssetBytes(f.identity, f.binding), /not admitted/);
  assert.equal(f.calls.length, 0);
});
test('missing marker, extra HTML, and source maps cannot be observed', async () => {
  for (const change of [
    (a) => a.filter((e) => e.path !== 'pgs-build-id.txt'),
    (a) => [...a, { path: 'other.html', size: 0, sha256: digest('') }],
    (a) => [...a, { path: 'app.js.map', size: 0, sha256: digest('') }],
  ]) {
    const f = await fixture();
    f.identity.assets = change(f.identity.assets);
    f.identity.assetManifestSha256 = (await firstAssetManifest(f.identity.assets)).sha256;
    await assert.rejects(observeWfpPrivateAssetBytes(f.identity, f.binding));
    assert.equal(f.calls.length, 0);
  }
});
const rejects = [
  [
    'redirect',
    () => new Response(null, { status: 302, headers: { location: 'https://other.example' } }),
  ],
  [
    'SPA fallback',
    () => new Response('<html>studio</html>', { headers: { 'content-type': 'text/html' } }),
  ],
  [
    'wrong bytes same type and size',
    () =>
      new Response('export const fixture = 9;', { headers: { 'content-type': 'text/javascript' } }),
  ],
  [
    'too long',
    () =>
      new Response('export const fixture = 1;bad', {
        headers: { 'content-type': 'text/javascript' },
      }),
  ],
  ['truncated', () => new Response('short', { headers: { 'content-type': 'text/javascript' } })],
  [
    'cookie',
    () =>
      new Response('export const fixture = 1;', {
        headers: { 'content-type': 'text/javascript', 'set-cookie': 'x=y' },
      }),
  ],
  [
    'partial range',
    () =>
      new Response('export const fixture = 1;', {
        status: 206,
        headers: { 'content-type': 'text/javascript', 'content-range': 'bytes 0-22/23' },
      }),
  ],
];
for (const [label, replacement] of rejects) {
  test(`fails closed: ${label}`, async () => {
    const f = await fixture();
    f.alter((r, path) => (path === 'assets/app.js' ? replacement() : r));
    await assert.rejects(observeWfpPrivateAssetBytes(f.identity, f.binding));
  });
}
test('exact marker must name the admitted source SHA, not merely match advertised digest', async () => {
  const f = await fixture();
  f.identity.sourceSha = 'd'.repeat(40);
  await assert.rejects(observeWfpPrivateAssetBytes(f.identity, f.binding), /marker mismatch/);
});

const { observeWfpPrivateAssetsWithProvider } = await import(
  '../src/wfp-private-asset-readback.ts'
);
function provider(f, drift = false) {
  const scope = {
    accountId: 'b'.repeat(32),
    namespaceName: 'pgs-games',
    namespaceId: f.identity.namespaceId,
  };
  const calls = [];
  let scriptReads = 0;
  async function fetcher(url, options) {
    calls.push({ url, options });
    const result = url.endsWith('/namespaces/pgs-games')
      ? {
          namespace_id: scope.namespaceId,
          namespace_name: scope.namespaceName,
          trusted_workers: false,
        }
      : {
          dispatch_namespace: scope.namespaceName,
          script: {
            id: `pgs-${f.identity.creationId.replaceAll('-', '')}`,
            tag: f.identity.scriptTag,
            etag: ++scriptReads === 2 && drift ? 'changed' : f.identity.scriptEtag,
            has_assets: true,
          },
        };
    return Response.json({ success: true, errors: [], result });
  }
  return { scope, calls, fetcher };
}
test('authenticated exact metadata is read before and after actual binding reads', async () => {
  const f = await fixture(),
    p = provider(f);
  const observation = await observeWfpPrivateAssetsWithProvider(
    f.identity,
    p.scope,
    'fixture-token',
    f.binding,
    p.fetcher,
  );
  assert.equal(observation.state, 'PRIVATE_ASSET_BYTES_OBSERVED');
  assert.equal(observation.providerMetadataMatched, true);
  assert.equal(p.calls.length, 4);
  for (const { url, options } of p.calls) {
    assert.equal(new URL(url).origin, 'https://api.cloudflare.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
  }
  assert.equal(
    f.calls.filter((c) => c instanceof Request).some((r) => r.headers.has('authorization')),
    false,
  );
});
test('post-observation script tag or etag drift blocks an observation', async () => {
  const f = await fixture(),
    p = provider(f, true);
  await assert.rejects(
    observeWfpPrivateAssetsWithProvider(f.identity, p.scope, 'fixture-token', f.binding, p.fetcher),
    /identity drift/,
  );
  assert.equal(p.calls.length, 4);
});
test('wrong namespace, provider failure and trusted namespace stop before private dispatch', async () => {
  const f = await fixture(),
    p = provider(f);
  await assert.rejects(
    observeWfpPrivateAssetsWithProvider(
      f.identity,
      { ...p.scope, namespaceId: '5e9a432d-47cf-4fac-b89b-c81872e725d5' },
      'fixture-token',
      f.binding,
      p.fetcher,
    ),
  );
  assert.equal(p.calls.length, 0);
  await assert.rejects(
    observeWfpPrivateAssetsWithProvider(
      f.identity,
      p.scope,
      'fixture-token',
      f.binding,
      async () => new Response('denied', { status: 403 }),
    ),
  );
  await assert.rejects(
    observeWfpPrivateAssetsWithProvider(f.identity, p.scope, 'fixture-token', f.binding, async () =>
      Response.json({
        success: true,
        errors: [],
        result: {
          namespace_id: p.scope.namespaceId,
          namespace_name: p.scope.namespaceName,
          trusted_workers: true,
        },
      }),
    ),
  );
  assert.equal(f.calls.length, 0);
});
