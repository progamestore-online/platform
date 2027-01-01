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
  ['assets/pgs-build-id.txt', `${'c'.repeat(40)}\n`],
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
  assert.equal(loaded.manifest.length, 15);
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

test('verified Cloudflare transport uploads and validates real response identifiers and public content', async () => {
  const target = {
    accountId: 'a'.repeat(32),
    zoneId: 'b'.repeat(32),
    workerName: 'promy-game',
    routePattern: 'my-game.progamestore.online/*',
    routeId: 'route-1',
    bindings: ['ASSETS'],
    bindingResources: [{ name: 'ASSETS', type: 'assets' }],
    mainModule: 'main.js',
    compatibilityDate: '2025-01-01',
    compatibilityFlags: [],
    assetConfig: { html_handling: 'none', not_found_handling: 'none', run_worker_first: false },
  };
  const versionId = '11111111-1111-4111-8111-111111111111';
  const deploymentId = '22222222-2222-4222-8222-222222222222';
  const sourceSha = 'c'.repeat(40);
  const digest = `sha256:${createHash('sha256').update(archive).digest('hex')}`;
  const store = new InMemoryArtifactStore();
  await store.save('attempt', archive, await manifest());
  const attempt = async (failure) => {
    let writes = 0;
    const fetcher = async (url, init = {}) => {
      const path = String(url);
      if (path.endsWith('/settings'))
        return Response.json({ success: true, result: { bindings: target.bindingResources } });
      if (path.endsWith('/workers/routes'))
        return Response.json({
          success: true,
          result: [{ id: target.routeId, pattern: target.routePattern, script: target.workerName }],
        });
      if (path.endsWith('/workers/routes/route-1'))
        return Response.json({
          success: true,
          result: { id: target.routeId, pattern: target.routePattern, script: target.workerName },
        });
      if (path.endsWith('/assets-upload-session')) {
        writes++;
        return Response.json({
          success: true,
          result: { jwt: failure === 'missing-token' ? '' : 'completion', buckets: [] },
        });
      }
      if (path.endsWith('/versions') && init.method === 'POST') {
        writes++;
        const metadata = JSON.parse(await init.body.get('metadata').text());
        assert.equal(metadata.assets.jwt, 'completion');
        assert.deepEqual(metadata.bindings, target.bindingResources);
        assert.equal(await init.body.get('main.js').text(), 'export default {}');
        if (failure === 'expired-token') return new Response('', { status: 401 });
        return Response.json({
          success: true,
          result: failure === 'missing-version' ? {} : { id: versionId },
        });
      }
      if (path.endsWith('/deployments') && init.method === 'POST') {
        writes++;
        assert.deepEqual(JSON.parse(init.body), {
          strategy: 'percentage',
          versions: [{ version_id: versionId, percentage: 100 }],
        });
        return Response.json({ success: true, result: { id: deploymentId } });
      }
      if (path.endsWith(`/versions/${versionId}`))
        return Response.json({ success: true, result: { id: versionId } });
      if (path.endsWith('/deployments'))
        return Response.json({
          success: true,
          result: {
            deployments: [
              {
                id: deploymentId,
                strategy: 'percentage',
                versions: [
                  {
                    version_id: failure === 'wrong-version' ? deploymentId : versionId,
                    percentage: 100,
                  },
                ],
              },
            ],
          },
        });
      if (path.endsWith('/pgs-build-id.txt'))
        return new Response(failure === 'wrong-marker' ? 'd'.repeat(40) : `${sourceSha}\n`);
      if (path.endsWith('/a.svg'))
        return new Response(failure === 'wrong-asset' ? 'wrong' : 'file-svg');
      throw new Error(`Unexpected request ${path}`);
    };
    const provider = new CloudflareWorkerProvider('api-token', target, fetcher, {
      maxWaitMs: 60,
      initialDelayMs: 2,
    });
    const call = () =>
      provider.publishVerified(
        store,
        'attempt',
        failure === 'wrong-digest' ? `sha256:${'0'.repeat(64)}` : digest,
        sourceSha,
        { path: 'a.svg', previousSha256: null },
      );
    if (failure) {
      await assert.rejects(call());
      if (failure === 'wrong-digest') assert.equal(writes, 0);
    } else assert.deepEqual(await call(), { versionId, deploymentId, routeId: target.routeId });
  };
  await attempt(null);
  for (const failure of [
    'wrong-digest',
    'missing-token',
    'expired-token',
    'missing-version',
    'wrong-version',
    'wrong-marker',
    'wrong-asset',
  ])
    await attempt(failure);
});
