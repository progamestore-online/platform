import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { parseArtifactManifest, assetContentType } = await import('../src/artifact-manifest.ts');
const { uploadCloudflareAssets } = await import('../src/cloudflare-assets.ts');

const target = { accountId: 'a'.repeat(32), workerName: 'test-worker' };
const encoder = new TextEncoder();
async function fixture() {
  return parseArtifactManifest(
    new Map([
      ['modules/main.js', encoder.encode('export default {}')],
      ['assets/index.html', encoder.encode('<h1>Hi</h1>')],
      ['assets/picture.svg', encoder.encode('<svg/>')],
      ['assets/art.webp', new Uint8Array([82, 73, 70, 70])],
      ['assets/font.woff2', new Uint8Array([1, 2, 3])],
      ['assets/heroes/Knight.glb', new Uint8Array([103, 108, 84, 70, 2, 0, 0, 0])],
    ]),
  );
}
test('artifact manifest distinguishes bounded modules and static assets', async () => {
  const result = await fixture();
  assert.equal(result.modules.length, 1);
  assert.equal(result.assets.length, 5);
  assert.equal(result.assets[4].contentType, 'model/gltf-binary');
  assert.deepEqual(result.assets[4].bytes, new Uint8Array([103, 108, 84, 70, 2, 0, 0, 0]));
  assert.match(result.assets[1].sha256, /^[a-f0-9]{64}$/);
  for (const path of [
    'assets/../bad.svg',
    'modules/image.svg',
    'modules/hero.glb',
    'assets/file.exe',
    'other/main.js',
  ]) {
    await assert.rejects(parseArtifactManifest(new Map([[path, encoder.encode('x')]])));
  }
});
test('MIME allowlist rejects inherited, unknown and extensionless types and keeps valid case-insensitive assets', async () => {
  for (const name of [
    'file.constructor',
    'file.__proto__',
    'file.unknown',
    'file.toString',
    'js',
    '.js',
  ]) {
    assert.equal(assetContentType(name), undefined, name);
    for (const prefix of ['assets/', 'modules/']) {
      await assert.rejects(
        parseArtifactManifest(new Map([[prefix + name, encoder.encode('x')]])),
        /Invalid artifact type/,
      );
    }
  }
  // The media migration has its own reviewed policy; this narrow fix does
  // not open up additional file types or alter existing module restrictions.
  for (const name of ['sound.mp3', 'blob.bin']) {
    assert.equal(assetContentType(name), undefined);
    await assert.rejects(
      parseArtifactManifest(new Map([[`assets/${name}`, encoder.encode('x')]])),
      /Invalid artifact type/,
    );
  }
  assert.equal(assetContentType('a/PICTURE.PNG'), 'image/png');
  assert.equal(assetContentType('a/hero.GLB'), 'model/gltf-binary');
  const parsed = await parseArtifactManifest(
    new Map([
      ['modules/MAIN.JS', encoder.encode('export default {}')],
      ['assets/PICTURE.PNG', new Uint8Array([1, 2, 3])],
      ['assets/Hero.GLB', new Uint8Array([1, 2, 3])],
    ]),
  );
  assert.equal(parsed.modules[0].contentType, 'text/javascript');
  assert.deepEqual(
    parsed.assets.map((asset) => asset.contentType),
    ['image/png', 'model/gltf-binary'],
  );
  await assert.rejects(
    parseArtifactManifest(new Map([['modules/PICTURE.PNG', new Uint8Array([1])]])),
    /Invalid artifact type/,
  );
});

test('complete manifest and requested buckets use documented upload protocol', async () => {
  const { assets } = await fixture();
  let calls = 0;
  const fetcher = async (url, init) => {
    calls++;
    if (calls === 1) {
      assert.match(url, /assets-upload-session$/);
      assert.equal(init.headers.Authorization, 'Bearer API_TOKEN');
      const manifest = JSON.parse(init.body).manifest;
      assert.deepEqual(Object.keys(manifest), [
        '/index.html',
        '/picture.svg',
        '/art.webp',
        '/font.woff2',
        '/heroes/Knight.glb',
      ]);
      const hashes = Object.values(manifest).map((entry) => entry.hash);
      assert.ok(hashes.every((hash) => /^[a-f0-9]{32}$/.test(hash)));
      return Response.json({
        success: true,
        result: { jwt: 'UPLOAD_TOKEN', buckets: [[hashes[4]], [hashes[1]]] },
      });
    }
    assert.match(url, /assets\/upload\?base64=true$/);
    assert.equal(init.headers.Authorization, 'Bearer UPLOAD_TOKEN');
    assert.equal([...init.body.keys()].length, 1);
    if (calls === 2) {
      const part = [...init.body.values()][0];
      assert.equal(part.type, 'model/gltf-binary');
      assert.equal(await part.text(), 'Z2xURgIAAAA=');
    }
    return Response.json(
      { success: true, result: calls === 3 ? { jwt: 'COMPLETION_TOKEN' } : {} },
      { status: calls === 3 ? 201 : 202 },
    );
  };
  assert.equal(
    await uploadCloudflareAssets(target, 'API_TOKEN', assets, fetcher),
    'COMPLETION_TOKEN',
  );
  assert.equal(calls, 3);
});
test('no buckets returns session completion token and malformed buckets fail closed', async () => {
  const { assets } = await fixture();
  assert.equal(
    await uploadCloudflareAssets(target, 'token', assets, async () =>
      Response.json({ success: true, result: { jwt: 'COMPLETE', buckets: [] } }),
    ),
    'COMPLETE',
  );
  await assert.rejects(
    uploadCloudflareAssets(target, 'token', assets, async () =>
      Response.json({ success: true, result: { jwt: 'UPLOAD', buckets: [['deadbeef']] } }),
    ),
  );
  assets[0].bytes[0] ^= 1;
  await assert.rejects(
    uploadCloudflareAssets(target, 'token', assets, async () => {
      throw Error('unexpected request');
    }),
  );
});
