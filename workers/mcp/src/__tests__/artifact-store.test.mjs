import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { VerifiedArtifactStore, ArtifactStoreError } = await import('../artifact-store.ts');
const { parseArtifactManifest } = await import('../artifact-manifest.ts');
const { CloudflareWorkerProvider } = await import('../trusted-release.ts');

export class InMemoryArtifactStore extends VerifiedArtifactStore {
  constructor() {
    const records = new Map();
    super({
      async create(id, record) {
        if (records.has(id)) return false;
        records.set(id, structuredClone(record));
        return true;
      },
      async get(id) {
        return records.has(id) ? structuredClone(records.get(id)) : null;
      },
    });
    this.records = records;
  }
}
function zip(entries) {
  const locals = [],
    central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const filename = Buffer.from(name),
      data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(filename.length, 28);
    dir.writeUInt32LE(offset, 42);
    const item = Buffer.concat([local, filename, data]);
    locals.push(item);
    central.push(Buffer.concat([dir, filename]));
    offset += item.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}
const entries = [
  ['modules/main.js', 'export default {}'],
  ...[
    'svg',
    'webp',
    'woff',
    'woff2',
    'ttf',
    'otf',
    'png',
    'jpg',
    'jpeg',
    'gif',
    'ico',
    'js',
    'css',
    'html',
  ].map((ext) => [`assets/a.${ext}`, `file-${ext}`]),
];
const archive = zip(entries);
async function manifest() {
  const parsed = await parseArtifactManifest(
    new Map(entries.map(([name, data]) => [name, new TextEncoder().encode(data)])),
  );
  return parsed.assets.map((f) => ({
    path: f.path,
    size: f.bytes.length,
    sha256: f.sha256,
    contentType: f.contentType,
  }));
}
const hasCode = (code) => (error) => error instanceof ArtifactStoreError && error.code === code;
test('round trips exact archive and complete typed asset manifest with copies', async () => {
  const store = new InMemoryArtifactStore(),
    assets = await manifest();
  await store.save('attempt-1', archive, assets);
  const loaded = await store.load('attempt-1');
  assert.deepEqual(loaded.archive, archive);
  assert.equal(loaded.manifest.length, 14);
  assert.equal(
    loaded.manifest.find((x) => x.path === 'a.svg').sha256,
    createHash('sha256').update('file-svg').digest('hex'),
  );
  loaded.archive[0] = 0;
  loaded.manifest[0].path = 'modified';
  assert.deepEqual((await store.load('attempt-1')).archive, archive);
  await assert.rejects(store.save('attempt-1', archive, assets), hasCode('CONFLICT'));
});
test('rejects missing, changed, or mismatched archive and manifest', async () => {
  const store = new InMemoryArtifactStore(),
    assets = await manifest();
  await assert.rejects(store.load('absent'), hasCode('MISSING'));
  await assert.rejects(store.save('wrong', archive, assets.slice(1)), hasCode('INTEGRITY'));
  await store.save('attempt-2', archive, assets);
  const saved = structuredClone(store.records.get('attempt-2'));
  store.records.get('attempt-2').archive[0] ^= 1;
  await assert.rejects(store.load('attempt-2'), hasCode('INTEGRITY'));
  store.records.set('attempt-2', structuredClone(saved));
  store.records.get('attempt-2').manifest[0].size++;
  await assert.rejects(store.load('attempt-2'), hasCode('INTEGRITY'));
});
test('registered binding entrypoint, routing and compatibility mismatches fail closed', async () => {
  const target = {
    accountId: 'a'.repeat(32),
    workerName: 'game',
    zoneId: 'b'.repeat(32),
    routePattern: 'game.example/*',
    bindings: ['ASSETS', 'COMMUNITY'],
    bindingResources: [
      { name: 'ASSETS', type: 'assets' },
      {
        name: 'COMMUNITY',
        type: 'service',
        service: 'service',
        environment: 'production',
        entrypoint: 'Community',
      },
    ],
    mainModule: 'main.js',
    compatibilityDate: '2025-01-01',
    compatibilityFlags: [],
    assetConfig: {
      html_handling: 'auto-trailing-slash',
      not_found_handling: 'single-page-application',
      run_worker_first: false,
    },
  };
  const provider = new CloudflareWorkerProvider('unused', target, async () => {
    throw Error('unexpected fetch');
  });
  assert.equal((await provider.verifyTarget(target)).ok, true);
  for (const changed of [
    {
      ...target,
      bindingResources: [
        target.bindingResources[0],
        { ...target.bindingResources[1], entrypoint: 'Wrong' },
      ],
    },
    { ...target, assetConfig: { ...target.assetConfig, run_worker_first: true } },
    { ...target, compatibilityDate: '2025-01-02' },
    { ...target, compatibilityFlags: ['nodejs_compat'] },
  ])
    assert.equal((await provider.verifyTarget(changed)).ok, false);
});
