import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { R2ArtifactStoreBackend } = await import('../r2-artifact-store.ts');
const digest = (data) => createHash('sha256').update(data).digest('hex');
const record = {
  archive: new Uint8Array([0, 1, 128, 255]),
  manifest: [{ path: 'art.svg', size: 6, sha256: digest('<svg/>'), contentType: 'image/svg+xml' }],
  archiveSha256: digest(Buffer.from([0, 1, 128, 255])),
  manifestSha256: digest('manifest'),
};
function bucketStub() {
  const objects = new Map();
  return {
    objects,
    async put(key, value, options) {
      assert.equal(options.onlyIf.get('If-None-Match'), '*');
      if (objects.has(key)) return null;
      objects.set(key, value);
      return { key };
    },
    async get(key) {
      const value = objects.get(key);
      return value === undefined
        ? null
        : {
            size: Buffer.byteLength(value),
            async json() {
              return JSON.parse(value);
            },
          };
    },
  };
}
test('R2 conditional creation and complete record round trip', async () => {
  const bucket = bucketStub(),
    store = new R2ArtifactStoreBackend(bucket);
  assert.equal(await store.get('missing'), null);
  assert.equal(await store.create('attempt-1', record), true);
  assert.equal(await store.create('attempt-1', record), false);
  assert.deepEqual(await store.get('attempt-1'), record);
  assert.ok(bucket.objects.has('artifact/attempt-1.json'));
});
test('conditional conflicts return false and other failures propagate', async () => {
  const store = new R2ArtifactStoreBackend({
    async put() {
      return null;
    },
  });
  assert.equal(await store.create('attempt-2', record), false);
  const error = new Error('network failed');
  const broken = new R2ArtifactStoreBackend({
    async put() {
      throw error;
    },
  });
  await assert.rejects(broken.create('attempt-2', record), (e) => e === error);
});
test('rejects invalid keys and corrupt records', async () => {
  const bucket = bucketStub(),
    store = new R2ArtifactStoreBackend(bucket);
  await assert.rejects(store.create('../bad', record), { code: 'INVALID' });
  bucket.objects.set('artifact/bad.json', '{');
  await assert.rejects(store.get('bad'), { code: 'INTEGRITY' });
});
