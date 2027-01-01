import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { staticHostFetch } = await import('../src/static-host.ts');
const {
  staticAssetKey,
  staticGameSlug,
  staticManifestKey,
  staticManifestSchema,
  staticPointerKey,
  staticPointerSchema,
  staticRevisionBase,
  validStaticAssetPath,
} = await import('../src/static-host-contract.ts');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const origin = 'https://synthetic-static.progamestore.online';
const game = 'synthetic-static';
const before = 'a'.repeat(40);
const after = 'b'.repeat(40);
const notPublished = 'c'.repeat(40);
const ownerId = 'verified-owner';
const repoId = 1512345678;
const nav = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', Accept: 'text/html' };

function fixture() {
  const objects = new Map();
  const calls = [];
  // Model the R2 put({sha256}) boundary: the fake computes the digest from
  // bytes and refuses a mismatched supplied checksum. Test-only corruption can
  // bypass this helper via objects.set to exercise defensive read failures.
  function put(key, body, expectedChecksum = digest(Buffer.from(body))) {
    const bytes = Buffer.from(body);
    const actualChecksum = digest(bytes);
    assert.equal(expectedChecksum, actualChecksum, 'R2 verified checksum mismatch');
    const value = {
      key,
      size: bytes.length,
      checksums: { sha256: Uint8Array.from(Buffer.from(actualChecksum, 'hex')).buffer },
      // These intentionally hostile metadata fields must not become headers.
      httpMetadata: new Headers({
        'Set-Cookie': 'never=forward-this',
        'Content-Type': 'text/html',
        'Content-Encoding': 'gzip',
        'Access-Control-Allow-Origin': '*',
        'Service-Worker-Allowed': '/',
        'Cache-Control': 'private',
      }),
      customMetadata: { sha256: 'attacker-controlled' },
      bytes,
    };
    objects.set(key, value);
    return value;
  }
  function read(key) {
    const value = objects.get(key);
    if (!value) return null;
    return {
      ...value,
      body: new Response(Uint8Array.from(value.bytes)).body,
      arrayBuffer: async () => Uint8Array.from(value.bytes).buffer,
    };
  }
  const bucket = {
    get: async (...args) => {
      calls.push(['GET', ...args]);
      return read(args[0]);
    },
    head: async (...args) => {
      calls.push(['HEAD', ...args]);
      return objects.get(args[0]) ?? null;
    },
    put() {
      throw Error('host must never write');
    },
    delete() {
      throw Error('host must never delete');
    },
    list() {
      throw Error('host must never list');
    },
  };
  const env = { STATIC_HOST_ENABLED: 'true', STATIC_GAMES: bucket };
  function release(sha, options = {}) {
    const id = options.gameId ?? game;
    const html = `<!doctype html><script src="${staticRevisionBase(sha)}app.js"></script><h1>${sha}</h1>`;
    const contents = {
      'index.html': html,
      'pgs-release-proof.json': '{"proof":"reviewed"}',
      'pgs-build-id.txt': `${sha}\n`,
      'app.js': `console.log('${sha}');`,
      'assets/picture.png': Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
      'worker.js': 'self.onmessage = () => self.postMessage(1)',
    };
    const assets = Object.entries(contents).map(([path, bytes]) => {
      const value = put(staticAssetKey(id, sha, path), bytes, digest(Buffer.from(bytes)));
      return { path, size: value.size, sha256: digest(value.bytes) };
    });
    const manifest = {
      schema: 1,
      hostingMode: 'static-r2',
      gameId: id,
      ownerId,
      repoId,
      sourceSha: sha,
      artifactDigest: `sha256:${'f'.repeat(64)}`,
      navigation: 'spa',
      assets,
      ...options.manifest,
    };
    const manifestValue = put(staticManifestKey(id, sha), JSON.stringify(manifest));
    return { sha, manifestSha256: digest(manifestValue.bytes), manifest, contents };
  }
  function pointer(active, retained = [], overrides = {}) {
    const id = overrides.gameId ?? game;
    const value = {
      schema: 1,
      hostingMode: 'static-r2',
      gameId: id,
      ownerId,
      repoId,
      active: { sha: active.sha, manifestSha256: active.manifestSha256 },
      retained: retained.map((r) => ({ sha: r.sha, manifestSha256: r.manifestSha256 })),
      ...overrides,
    };
    put(staticPointerKey(id), JSON.stringify(value));
    return value;
  }
  const call = (path, opts, override = env, host = origin) =>
    staticHostFetch(new Request(host + path, opts), override);
  const latest = release(after);
  const old = release(before);
  const staged = release(notPublished);
  pointer(latest, [old]);
  return { env, call, calls, objects, put, release, pointer, latest, old, staged };
}

test('dormant host disabled by default, rejects all writes and never touches bucket', async () => {
  const f = fixture();
  for (const override of [
    {},
    { STATIC_GAMES: f.env.STATIC_GAMES },
    { STATIC_HOST_ENABLED: 'true' },
  ]) {
    assert.equal((await f.call('/', undefined, override)).status, 503);
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const r = await f.call('/', { method });
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('Allow'), 'GET, HEAD');
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  }
  assert.deepEqual(f.calls, []);
});

test('exact one-level host only, reserves every independently checked direct game and service', async () => {
  const f = fixture();
  for (const id of [
    'auth',
    'admin',
    'mcp',
    'chess',
    'minecrast',
    'roblix',
    'pop-world',
    'checkers',
    'pong',
    'influenca',
    'jade-arena',
    'meme-garden',
    'canvas-club',
    'kpop-world',
    'venue-studio',
    'www',
    'storefront',
  ]) {
    assert.equal(staticGameSlug(`${id}.progamestore.online`), null);
    assert.equal(
      (await f.call('/', undefined, f.env, `https://${id}.progamestore.online`)).status,
      404,
    );
  }
  for (const host of [
    'https://progamestore.online',
    'https://nested.synthetic-static.progamestore.online',
    'https://synthetic-static.progamestore.online.attacker.test',
    'http://synthetic-static.progamestore.online',
    'https://synthetic-static.progamestore.online:8080',
    'https://synthetic-static.progamestore.online.',
  ]) {
    assert.equal((await f.call('/', undefined, f.env, host)).status, 404, host);
  }
  assert.equal((await f.call('/', { headers: { Host: 'auth.progamestore.online' } })).status, 404);
  assert.equal(
    (
      await f.call('/', undefined, {
        ...f.env,
        STATIC_RESERVED_HOSTS: JSON.stringify([new URL(origin).hostname]),
      })
    ).status,
    404,
  );
  assert.equal(
    (await f.call('/', undefined, { ...f.env, STATIC_RESERVED_HOSTS: '["*.progamestore.online"]' }))
      .status,
    503,
  );
  assert.deepEqual(f.calls, []);
  assert.equal(
    (await f.call('/', undefined, f.env, 'https://unknown-game.progamestore.online')).status,
    404,
  );
  assert.deepEqual(f.calls, [['GET', 'games/unknown-game/active.json']]);
});

test('stable HTML and marker are no-store; verified generation only serves exact bytes with platform headers', async () => {
  const f = fixture();
  const html = await f.call('/', {
    headers: { Cookie: 'private-user', Authorization: 'private-token' },
  });
  assert.equal(html.status, 200);
  assert.equal(await html.text(), f.latest.contents['index.html']);
  assert.equal(html.headers.get('Cache-Control'), 'no-store');
  const marker = await f.call('/pgs-build-id.txt?sha=ignore-this');
  assert.equal(await marker.text(), `${after}\n`);
  assert.equal(marker.headers.get('Cache-Control'), 'no-store');
  const script = await f.call(`/_pgs/r/${after}/app.js`, {
    headers: { Cookie: 'private-user', Authorization: 'private-token' },
  });
  assert.equal(script.status, 200);
  assert.equal(await script.text(), f.latest.contents['app.js']);
  assert.equal(script.headers.get('Content-Type'), 'text/javascript');
  assert.equal(script.headers.get('ETag'), `"${digest(f.latest.contents['app.js'])}"`);
  assert.equal(script.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  for (const forbidden of [
    'Set-Cookie',
    'Access-Control-Allow-Origin',
    'Access-Control-Allow-Credentials',
    'Content-Encoding',
    'Service-Worker-Allowed',
    'Location',
  ])
    assert.equal(script.headers.get(forbidden), null);
  assert.equal(script.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
  assert.equal(script.headers.get('X-Content-Type-Options'), 'nosniff');
  const worker = await f.call(`/_pgs/r/${after}/worker.js`);
  for (const r of [html, script, worker]) {
    const policy = r.headers.get('Content-Security-Policy');
    for (const directive of [
      "default-src 'none'",
      "connect-src 'self'",
      "worker-src 'self'",
      "frame-src 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
    ])
      assert.ok(policy.includes(directive), directive);
    assert.ok(!policy.includes('https://') && !policy.includes("'unsafe-eval'"));
  }
  assert.ok(f.calls.every((c) => c.length === 2 && c[1].startsWith(`games/${game}/`)));
});

test('HEAD reads metadata only; conditional immutable GET and whole binary response are bounded', async () => {
  const f = fixture();
  const url = `/_pgs/r/${after}/assets/picture.png`;
  const binary = await f.call(url, { headers: { Range: 'bytes=0-1' } });
  assert.equal(binary.status, 200); // full response, not an unverified range
  assert.deepEqual(
    new Uint8Array(await binary.arrayBuffer()),
    f.latest.contents['assets/picture.png'],
  );
  assert.equal(binary.headers.get('Content-Type'), 'image/png');
  assert.equal(binary.headers.get('Content-Length'), '4');
  f.calls.length = 0;
  const head = await f.call(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('Content-Length'), '4');
  assert.deepEqual(f.calls.at(-1), ['HEAD', staticAssetKey(game, after, 'assets/picture.png')]);
  const conditional = await f.call(url, {
    headers: { 'If-None-Match': binary.headers.get('ETag') },
  });
  assert.equal(conditional.status, 304);
  assert.equal(await conditional.text(), '');
  assert.equal(conditional.headers.get('Content-Length'), null);
});

test('active pointer selects only active/retained, never private staging or other tenant', async () => {
  const f = fixture();
  const old = await f.call(`/_pgs/r/${before}/app.js`);
  assert.equal(await old.text(), f.old.contents['app.js']);
  f.calls.length = 0;
  const staged = await f.call(`/_pgs/r/${notPublished}/app.js`);
  assert.equal(staged.status, 404);
  assert.deepEqual(f.calls, [['GET', staticPointerKey(game)]]);
  const other = f.release(after, { gameId: 'other-static' });
  f.pointer(other, [], { gameId: 'other-static' });
  f.calls.length = 0;
  const wrongTenant = await f.call(
    `/_pgs/r/${before}/app.js`,
    undefined,
    f.env,
    'https://other-static.progamestore.online',
  );
  assert.equal(wrongTenant.status, 404);
  assert.deepEqual(f.calls, [['GET', staticPointerKey('other-static')]]);
  f.pointer(f.old, [f.latest]); // rollback only through simulated trusted pointer
  assert.equal(await (await f.call('/pgs-build-id.txt')).text(), `${before}\n`);
  assert.equal(await (await f.call(`/_pgs/r/${after}/app.js`)).text(), f.latest.contents['app.js']);
});

test('strict safe decoding blocks API/internal paths, traversal separators and ambiguous names', async () => {
  const f = fixture();
  for (const path of [
    '/api',
    '/api/private',
    '/%61pi/private',
    '/API/a',
    '/_pgs',
    '/_PGS/r/x',
    '/_pgs/active.json',
    `/_pgs/r/${after}/api/private.js`,
    `/_pgs/r/${after}/%2fother.js`,
    `/_pgs/r/${after}/%252e%252e/private.js`,
    `/_pgs/r/${after}/a%5cb.js`,
    `/_pgs/r/${after}/%00.js`,
    `/_pgs/r/${after}/%zz.js`,
    `/_pgs/r/${after}/%E9.js`,
    `/_pgs/r/${after}/assets//picture.png`,
    `/_pgs/r/${after}/app.js.map`,
    `/_pgs/r/${after}/.env`,
  ])
    assert.equal((await f.call(path, { headers: nav })).status, 404, path);
  assert.deepEqual(f.calls, []);
  for (const p of [
    '../secret.js',
    '.env',
    '/absolute.js',
    'a\\b.js',
    'a//b.js',
    'api/secret.js',
    'source.map',
    '_pgs/active.json',
    'asset.exe',
    'x.constructor',
    'x.__proto__',
    'x.unknown',
  ]) {
    assert.equal(validStaticAssetPath(p), false, p);
    assert.throws(() => staticAssetKey(game, after, p));
  }
  assert.throws(() => staticPointerKey('../other-static'));
  assert.throws(() => staticManifestKey(game, '../other-static'));
  assert.equal((await f.call(`/_pgs/r/${after}/%61pp.js`)).status, 200);
  // WHATWG URL parsing removes dot segments before this handler can see them;
  // the request cannot escape the independently derived game prefix.
  f.calls.length = 0;
  await f.call(`/_pgs/r/${after}/../../../../games/other-static/active.json`);
  assert.ok(f.calls.every(([, key]) => key.startsWith(`games/${game}/`)));
});

test('SPA fallback is document navigation only, never JS/API, generation misses, or files-only games', async () => {
  const f = fixture();
  for (const path of ['/dress-up', '/dress-up/']) {
    const r = await f.call(path, { headers: nav });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), f.latest.contents['index.html']);
    assert.equal(r.headers.get('Cache-Control'), 'no-store');
  }
  for (const headers of [
    { Accept: 'text/html' },
    { ...nav, 'Sec-Fetch-Dest': 'script' },
    { ...nav, Accept: 'application/json' },
    { ...nav, Accept: 'text/html;q=0, application/json' },
    { ...nav, 'Sec-Fetch-Mode': 'cors' },
  ])
    assert.equal((await f.call('/dress-up', { headers })).status, 404);
  for (const path of ['/app.js', '/missing.png', '/api/player', `/_pgs/r/${after}/missing`]) {
    assert.equal((await f.call(path, { headers: nav })).status, 404);
  }
  const files = f.release('d'.repeat(40), { manifest: { navigation: 'files' } });
  f.pointer(files);
  assert.equal((await f.call('/dress-up', { headers: nav })).status, 404);
  assert.equal((await f.call('/')).status, 200);
});

test('corrupt/missing pointer, mismatched manifest digest/identity and bad marker fail closed', async () => {
  const f = fixture();
  const key = staticPointerKey(game);
  for (const value of ['{broken', 'x'.repeat(17 * 1024)]) {
    f.put(key, value);
    assert.equal((await f.call('/')).status, 503);
  }
  for (const overrides of [
    { hostingMode: 'stateful' },
    { active: { sha: after, manifestSha256: '0'.repeat(64) } },
    { ownerId: 'different-owner' },
    { repoId: 99999999 },
    { retained: [{ sha: after, manifestSha256: f.latest.manifestSha256 }] },
  ]) {
    f.pointer(f.latest, [], overrides);
    assert.equal((await f.call('/')).status, 503);
  }
  f.pointer(f.latest);
  f.put(staticManifestKey(game, after), '{}');
  assert.equal((await f.call('/')).status, 503);
  const malformed = f.release('e'.repeat(40), { manifest: { sourceSha: before } });
  f.pointer(malformed);
  assert.equal((await f.call('/')).status, 503);
  const wrongMarker = f.release('f'.repeat(40));
  wrongMarker.manifest.assets.find((a) => a.path === 'pgs-build-id.txt').sha256 = '0'.repeat(64);
  const v = f.put(staticManifestKey(game, wrongMarker.sha), JSON.stringify(wrongMarker.manifest));
  wrongMarker.manifestSha256 = digest(v.bytes);
  f.pointer(wrongMarker);
  assert.equal((await f.call('/')).status, 503);
  f.objects.delete(key);
  assert.equal((await f.call('/')).status, 404);
});

test('provider checksum and size must match verified manifest, not R2 metadata claims', async () => {
  const f = fixture();
  const path = `/_pgs/r/${after}/app.js`;
  const key = staticAssetKey(game, after, 'app.js');
  const original = f.objects.get(key);
  for (const corruption of [
    { size: original.size + 1 },
    { checksums: {} },
    {
      checksums: { sha256: new Uint8Array(32).buffer },
      customMetadata: { sha256: digest(original.bytes) },
    },
    { key: staticAssetKey('other-static', after, 'app.js') },
  ]) {
    f.objects.set(key, { ...original, ...corruption });
    for (const method of ['GET', 'HEAD']) {
      const r = await f.call(path, { method });
      assert.equal(r.status, 503);
      assert.equal(r.headers.get('Cache-Control'), 'no-store');
      assert.ok(!(await r.text()).includes('console.log'));
    }
  }
  f.objects.delete(key);
  assert.equal((await f.call(path)).status, 503);
});

test('strict contract rejects duplicate, dangerous or oversized entries and unrelated metadata', () => {
  const f = fixture();
  const m = f.latest.manifest;
  assert.equal(staticManifestSchema.safeParse(m).success, true);
  for (const entries of [
    [...m.assets, m.assets[0]],
    m.assets.filter((a) => a.path !== 'index.html'),
    m.assets.filter((a) => a.path !== 'pgs-release-proof.json'),
    [...m.assets, { path: 'evil.map', size: 10, sha256: 'a'.repeat(64) }],
    [...m.assets, { path: 'evil.constructor', size: 10, sha256: 'a'.repeat(64) }],
    [...m.assets, { path: 'evil.__proto__', size: 10, sha256: 'a'.repeat(64) }],
    [...m.assets, { path: 'evil.unknown', size: 10, sha256: 'a'.repeat(64) }],
    [...m.assets, { path: 'too-big.png', size: 5 * 1024 * 1024 + 1, sha256: 'a'.repeat(64) }],
  ])
    assert.equal(staticManifestSchema.safeParse({ ...m, assets: entries }).success, false);
  assert.equal(staticManifestSchema.safeParse({ ...m, modules: [] }).success, false);
  const pointer = f.pointer(f.latest, [f.old]);
  assert.equal(staticPointerSchema.safeParse(pointer).success, true);
  assert.equal(
    staticPointerSchema.safeParse({ ...pointer, arbitraryPrefix: 'private' }).success,
    false,
  );
});

test('verified fake put cannot attach a claimed checksum to different bytes', () => {
  const f = fixture();
  const key = staticAssetKey(game, after, 'x.js');
  assert.throws(
    () => f.put(key, 'not the audited bytes', digest('audited bytes')),
    /verified checksum mismatch/,
  );
  assert.ok(!f.objects.has(key));
  const verified = f.put(key, 'audited bytes', digest('audited bytes'));
  assert.equal(Buffer.from(verified.checksums.sha256).toString('hex'), digest('audited bytes'));
});

test('service workers are only served within an explicit retained or active generation; root scope cannot be widened', async () => {
  const f = fixture();
  const request = {
    headers: { 'Sec-Fetch-Dest': 'serviceworker', 'Sec-Fetch-Mode': 'same-origin' },
  };
  assert.equal((await f.call('/worker.js', request)).status, 404);
  assert.equal((await f.call('/app.js', request)).status, 404);
  for (const file of ['/index.html', '/pgs-build-id.txt', '/pgs-release-proof.json']) {
    const r = await f.call(file, request);
    assert.equal(r.status, 200);
    assert.ok(!/javascript|wasm/.test(r.headers.get('Content-Type')));
    assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(r.headers.get('Service-Worker-Allowed'), null);
  }
  for (const revision of [after, before]) {
    const r = await f.call(`/_pgs/r/${revision}/worker.js`, request);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('Content-Type'), 'text/javascript');
    assert.equal(r.headers.get('Service-Worker-Allowed'), null);
    assert.ok(r.headers.get('Content-Security-Policy').includes("connect-src 'self'"));
  }
  assert.equal((await f.call(`/_pgs/r/${notPublished}/worker.js`, request)).status, 404);
});

test('inherited MIME map properties and unknown extensions never reach the private bucket', async () => {
  const f = fixture();
  for (const ext of ['constructor', '__proto__', 'unknown']) {
    assert.equal((await f.call(`/_pgs/r/${after}/evil.${ext}`)).status, 404);
    assert.equal(validStaticAssetPath(`evil.${ext}`), false);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(validStaticAssetPath('real.JS'), true);
});
