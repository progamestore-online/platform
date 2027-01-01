import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') {
      return {
        url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
        shortCircuit: true,
      };
    }
    return specifier.startsWith('.') &&
      specifier.endsWith('.js') &&
      context.parentURL?.includes('/src/')
      ? next(`${specifier.slice(0, -3)}.ts`, context)
      : next(specifier, context);
  },
});
const { CommunityFeed } = await import('../src/community-feed.ts');
const { assetDigest } = await import('../src/asset-catalogue.ts');
const {
  assetPilotOptions,
  handleAssetCatalogue,
  privateAssetPilot,
  publicAssetGet,
  publicAssetList,
} = await import('../src/asset-catalogue-pilot.ts');
const { whoami } = await import('../src/identity.ts');
const { refuseRevokedGrant } = await import('../src/auth-handler.ts');

const owner = 'synthetic-verified-owner';
const foreign = 'synthetic-other-owner';
const base = 'https://mcp.progamestore.online/v1/assets';
const car = {
  type: 'vehicle',
  kind: 'Car',
  schemaVersion: 1,
  provenance: { origin: 'creator-original', permission: 'pgs-reuse-permitted' },
  objects: [{ shape: 'box', at: [0, 0.5, 0], size: [2, 1, 3], color: '#446688', finish: 'metal' }],
};
const game = {
  id: 'venue-studio',
  name: 'Venue Studio',
  repo: 'progamestore-online/venue-studio',
  ownerId: owner,
  state: 'ready',
  createdAt: null,
};
const prepare = { expectedRevision: 0, content: car };
const confirm = (plan) => ({
  candidate: plan.candidate,
  expectedCandidateDigest: plan.expectedCandidateDigest,
  confirm: true,
});
const fakeId = (name) => ({ name, equals: (other) => other?.name === name });
function memoryStorage() {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    storage: {
      sql: {
        exec(query, ...args) {
          if (args.length === 0 && /^\s*CREATE/i.test(query)) {
            db.exec(query);
            return { toArray: () => [] };
          }
          const data = db.prepare(query).all(...args);
          return { toArray: () => data, one: () => data[0] };
        },
      },
      transactionSync(fn) {
        db.exec('BEGIN');
        try {
          const result = fn();
          db.exec('COMMIT');
          return result;
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
    },
  };
}
function fixture() {
  const assetDb = memoryStorage();
  const postsDb = memoryStorage();
  const calls = [];
  const env = {
    ASSET_CATALOGUE_PILOT_ENABLED: '1',
    MCP_CREATOR_IDS: `${owner},${foreign}`,
    MCP_REGISTER_LIMIT: {
      async limit({ key }) {
        calls.push(['rate', key]);
        return { success: true };
      },
    },
    GAME_REGISTRY: {
      getByName(name) {
        calls.push(['registry', name]);
        return {
          async listGames() {
            return [game];
          },
        };
      },
    },
    COMMUNITY_FEED: {
      idFromName: fakeId,
      getByName(name) {
        calls.push(['object', name]);
        if (name === 'assets-v1') return assets;
        if (name === 'posts') return posts;
        throw new Error('Unexpected object');
      },
    },
  };
  const assets = new CommunityFeed({ id: fakeId('assets-v1'), storage: assetDb.storage }, env);
  const posts = new CommunityFeed({ id: fakeId('posts'), storage: postsDb.storage }, env);
  return {
    assets,
    posts,
    env,
    calls,
    assetDb: assetDb.db,
    postsDb: postsDb.db,
    options: () => assetPilotOptions(env),
  };
}
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
const tables = (db) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((row) => row.name);

async function publish(f, content = car) {
  const prepared = await privateAssetPilot(f.options(), owner, 'preparePublish', {
    expectedRevision: 0,
    content,
  });
  return privateAssetPilot(f.options(), owner, 'confirmPublish', confirm(prepared));
}

test('default disabled refuses public and private calls without touching catalogue, registry, limiter or audit', async () => {
  const f = fixture();
  delete f.env.ASSET_CATALOGUE_PILOT_ENABLED;
  const options = f.options();
  assert.equal(options.enabled, false);
  assert.equal((await handleAssetCatalogue(new Request(base), options)).status, 404);
  assert.equal(
    (await handleAssetCatalogue(new Request(base, { method: 'POST' }), options)).status,
    404,
  );
  const forged = new Request(`${base}?enabled=1&ASSET_CATALOGUE_PILOT_ENABLED=1`, {
    headers: {
      'X-Asset-Catalogue-Pilot-Enabled': '1',
      ASSET_CATALOGUE_PILOT_ENABLED: '1',
      Authorization: 'Bearer synthetic-fake',
      Cookie: 'pgs_token=synthetic-fake',
    },
  });
  assert.equal((await handleAssetCatalogue(forged, options)).status, 404);

  let audited = false;
  await assert.rejects(
    privateAssetPilot(options, owner, 'preparePublish', prepare, async (work) => {
      audited = true;
      return work();
    }),
    /pilot unavailable/,
  );
  await assert.rejects(publicAssetList(options, {}), /pilot unavailable/);
  assert.equal(audited, false);
  assert.deepEqual(f.calls, []);
  assert.throws(() => f.assets.assetCatalogueList({}), /object unavailable/);
  assert.equal(
    tables(f.assetDb).some((name) => name.startsWith('shared_')),
    false,
  );
});

test('logical object guard prevents asset writes or reads using posts storage; legacy posts still function', async () => {
  const f = fixture();
  assert.throws(() => f.posts.assetCatalogueList({}), /object unavailable/);
  assert.throws(() => f.posts.assetCataloguePreparePublish(owner, prepare), /object unavailable/);
  const story = {
    sourceId: 'synthetic-post',
    topic: 'drawing',
    text: 'A window',
    path: '/?drawing=synthetic-post',
  };
  await f.posts.add('canvas-club', 'Canvas Club', story);
  assert.equal((await f.posts.list({})).posts.length, 1);
  await publish(f);
  assert.equal(
    tables(f.postsDb).some((name) => name.startsWith('shared_')),
    false,
  );
  assert.equal(count(f.assetDb, 'shared_asset_versions'), 1);
  assert.equal(count(f.assetDb, 'community_posts'), 0);
  assert.ok(
    f.calls.filter(([name]) => name === 'object').every(([, name]) => name === 'assets-v1'),
  );
});

test('verified creator and exact real owning game required before any storage/audit/write limiter', async () => {
  const f = fixture();
  let audits = 0;
  const audit = async (work) => {
    audits++;
    return work();
  };
  await assert.rejects(
    privateAssetPilot(f.options(), foreign, 'preparePublish', prepare, audit),
    /ownership required/,
  );
  await assert.rejects(privateAssetPilot(f.options(), '', 'mine', {}), /Authentication required/);
  await assert.rejects(
    privateAssetPilot(f.options(), 'not-allowlisted', 'mine', {}),
    /not enabled/,
  );
  for (const record of [
    null,
    { ...game, repo: 'progamestore-online/other' },
    { ...game, state: 'unknown' },
    { ...game, ownerId: null },
  ]) {
    await assert.rejects(
      privateAssetPilot(
        { ...f.options(), game: async () => record },
        owner,
        'preparePublish',
        prepare,
        audit,
      ),
    );
  }
  assert.equal(audits, 0);
  assert.equal(
    f.calls.some(([name]) => name === 'rate' || name === 'object'),
    false,
  );
  assert.equal(
    tables(f.assetDb).some((name) => name.startsWith('shared_')),
    false,
  );
});

test('revoked or changed signed-in identity is not admitted by the existing auth boundary', async () => {
  const denied = await refuseRevokedGrant(
    { fetch: async () => new Response('', { status: 401 }) },
    { token: 'synthetic-revoked' },
  );
  assert.equal(denied.status, 401);
  await assert.rejects(
    whoami(
      { fetch: async () => Response.json({ id: foreign }) },
      'synthetic-session',
      owner,
      owner,
    ),
    /Invalid identity response/,
  );
  const good = await whoami(
    { fetch: async () => Response.json({ id: owner, name: 'Private profile' }) },
    'synthetic-session',
    owner,
    owner,
  );
  assert.equal(good.id, owner);
});

test('read-only, missing limiter and exhausted limiter deny preparation/confirm/retirement before audit or catalogue writes', async () => {
  const f = fixture();
  let audit = 0;
  const record = async (work) => {
    audit++;
    return work();
  };
  f.env.MCP_READ_ONLY = '1';
  await assert.rejects(
    privateAssetPilot(f.options(), owner, 'preparePublish', prepare, record),
    /read-only/,
  );
  await assert.rejects(
    privateAssetPilot(f.options(), owner, 'confirmPublish', {}, record),
    /read-only/,
  );
  await assert.rejects(
    privateAssetPilot(f.options(), owner, 'confirmRetire', {}, record),
    /read-only/,
  );
  delete f.env.MCP_READ_ONLY;
  delete f.env.MCP_REGISTER_LIMIT;
  await assert.rejects(
    privateAssetPilot(f.options(), owner, 'preparePublish', prepare, record),
    /guard unavailable/,
  );
  f.env.MCP_REGISTER_LIMIT = {
    async limit({ key }) {
      assert.equal(key.includes(owner), false);
      assert.match(key, /^shared-assets:sha256:[a-f0-9]{64}$/);
      return { success: false };
    },
  };
  await assert.rejects(
    privateAssetPilot(f.options(), owner, 'preparePublish', prepare, record),
    /write limit/,
  );
  assert.equal(audit, 0);
  assert.equal(
    tables(f.assetDb).some((name) => name.startsWith('shared_')),
    false,
  );
});

test('public route is GET only, strict bounded filters, immutable digest pin cache; no requester identity or private fields', async () => {
  const f = fixture();
  const first = await publish(f);
  const pin = `?id=${first.manifest.assetId}&revision=1`;
  const list = await handleAssetCatalogue(
    new Request(`${base}?type=vehicle&schemaVersion=1`),
    f.options(),
  );
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('Cache-Control'), 'no-store');
  assert.equal(list.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal((await list.json()).assets[0].assetId, first.manifest.assetId);
  const pinned = await handleAssetCatalogue(
    new Request(base + pin, {
      headers: { Cookie: 'fake-ignore', Authorization: 'Bearer synthetic-ignore' },
    }),
    f.options(),
  );
  assert.equal(pinned.status, 200);
  assert.equal(pinned.headers.get('ETag'), `"${first.digest}"`);
  assert.match(pinned.headers.get('Cache-Control'), /immutable/);
  assert.equal(pinned.headers.get('Access-Control-Allow-Credentials'), null);
  const body = await pinned.json();
  assert.equal(body.asset.digest, first.digest);
  assert.equal(JSON.stringify(body).includes(owner), false);
  const cached = await handleAssetCatalogue(
    new Request(base + pin, { headers: { 'If-None-Match': `"${first.digest}"` } }),
    f.options(),
  );
  assert.equal(cached.status, 304);
  for (const query of [
    '?type=vehicle&type=venue',
    '?ownerId=spoof',
    '?before=0',
    '?before=1e3',
    '?id=bad&revision=1',
    '?revision=1',
    '?schemaVersion=2',
    `${pin}&type=venue`,
  ]) {
    assert.equal((await handleAssetCatalogue(new Request(base + query), f.options())).status, 400);
  }
  for (const method of ['POST', 'DELETE', 'PUT', 'OPTIONS'])
    assert.equal(
      (await handleAssetCatalogue(new Request(base, { method }), f.options())).status,
      405,
    );
  assert.equal(count(f.assetDb, 'shared_asset_versions'), 1);
  const retire = await privateAssetPilot(f.options(), owner, 'prepareRetire', {
    assetId: first.manifest.assetId,
  });
  const { alreadyRetired, ...plan } = retire;
  assert.equal(alreadyRetired, false);
  await privateAssetPilot(f.options(), owner, 'confirmRetire', { ...plan, confirm: true });
  assert.equal((await publicAssetList(f.options(), {})).assets.length, 0);
  assert.equal(
    (await publicAssetGet(f.options(), { assetId: first.manifest.assetId, revision: 1 })).digest,
    first.digest,
  );
});

test('known reserved ID cannot reveal a private unconfirmed candidate or owner through list or pin', async () => {
  const f = fixture();
  const prepared = await privateAssetPilot(f.options(), owner, 'preparePublish', prepare);
  const exact = `${base}?id=${prepared.candidate.assetId}&revision=1`;
  const missing = await handleAssetCatalogue(new Request(exact), f.options());
  assert.equal(missing.status, 404);
  const missingText = await missing.text();
  assert.equal(missingText.includes(owner), false);
  assert.equal(missingText.includes(prepared.expectedCandidateDigest), false);
  assert.equal(missingText.includes(prepared.candidate.assetId), false);
  const list = await handleAssetCatalogue(new Request(base), f.options());
  assert.deepEqual(await list.json(), { assets: [], next: null });
  assert.equal(count(f.assetDb, 'shared_asset_creation_intents'), 1);
  assert.equal(count(f.assetDb, 'shared_asset_versions'), 0);
  const published = await privateAssetPilot(
    f.options(),
    owner,
    'confirmPublish',
    confirm(prepared),
  );
  const publicResponse = await handleAssetCatalogue(new Request(exact), f.options());
  assert.equal(publicResponse.status, 200);
  assert.equal((await publicResponse.json()).asset.digest, published.digest);
});

test('RPC response validation fails closed on extra owner field, changed ordered content or digest', async () => {
  const f = fixture();
  const first = await publish(f);
  const pin = { assetId: first.manifest.assetId, revision: 1 };
  let options = {
    ...f.options(),
    storage: () => ({
      assetCatalogueGet: async () => ({ ...first, ownerId: owner }),
    }),
  };
  await assert.rejects(publicAssetGet(options, pin), /Invalid shared asset request/);
  options = {
    ...f.options(),
    storage: () => ({
      assetCatalogueGet: async () => ({
        manifest: first.manifest,
        digest: `sha256:${'0'.repeat(64)}`,
      }),
    }),
  };
  await assert.rejects(publicAssetGet(options, pin), /Shared asset request unavailable/);
  const bad = { ...first.manifest, content: { ...car, kind: 'Van' } };
  const fakeDigest = await assetDigest(bad);
  options = {
    ...f.options(),
    storage: () => ({
      assetCatalogueConfirmPublish: async () => ({
        manifest: bad,
        digest: fakeDigest,
        alreadyPublished: false,
      }),
    }),
  };
  const candidate = { assetId: pin.assetId, expectedRevision: 0, content: car };
  await assert.rejects(
    privateAssetPilot(options, owner, 'confirmPublish', {
      candidate,
      expectedCandidateDigest: `sha256:${'0'.repeat(64)}`,
      confirm: true,
    }),
    /Shared asset request unavailable/,
  );
});

test('malformed or forged private input is rejected, and untrusted storage errors never echo private values', async () => {
  const f = fixture();
  await assert.rejects(
    privateAssetPilot(f.options(), owner, 'preparePublish', { ...prepare, ownerId: foreign }),
    /Invalid shared asset request/,
  );
  await assert.rejects(
    privateAssetPilot(f.options(), owner, 'confirmPublish', { confirm: false }),
    /Invalid shared asset request/,
  );
  await assert.rejects(
    privateAssetPilot(f.options(), owner, 'prepareRetire', { assetId: 'bogus' }),
    /Invalid shared asset request/,
  );
  const options = {
    ...f.options(),
    storage: () => ({
      assetCataloguePreparePublish: async () => {
        throw new Error(`internal SQL private ${owner}`);
      },
    }),
  };
  await assert.rejects(
    privateAssetPilot(options, owner, 'preparePublish', prepare),
    (error) => error.message === 'Shared asset request unavailable',
  );
  assert.equal(
    tables(f.assetDb).some((name) => name.startsWith('shared_')),
    false,
  );
});

test('actual MCP SDK emits strict candidate and confirmation tool schemas without a provider session', async () => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { prepareAssetInput, confirmAssetInput, assetPinInput } = await import(
    '../src/asset-catalogue-pilot.ts'
  );
  const server = new McpServer({ name: 'synthetic-asset-pilot', version: '1.0.0' });
  for (const [name, schema] of [
    ['prepare', prepareAssetInput],
    ['confirm', confirmAssetInput],
    ['get', assetPinInput],
  ]) {
    server.registerTool(name, { inputSchema: schema.shape }, async () => ({
      content: [{ type: 'text', text: 'synthetic' }],
    }));
  }
  const client = new Client({ name: 'synthetic-reader', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.listTools();
    assert.equal(result.tools.length, 3);
    const prepareSchema = result.tools.find((tool) => tool.name === 'prepare').inputSchema;
    assert.equal('ownerId' in prepareSchema.properties, false);
    assert.ok(prepareSchema.required.includes('content'));
    const confirmSchema = result.tools.find((tool) => tool.name === 'confirm').inputSchema;
    assert.ok(confirmSchema.required.includes('confirm'));
    assert.equal('ownerId' in confirmSchema.properties, false);
  } finally {
    await client.close();
    await server.close();
  }
});
