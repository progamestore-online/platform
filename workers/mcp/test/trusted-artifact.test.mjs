import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { extractArtifact, fetchTrustedArtifact } from '../src/trusted-artifact.ts';

const sha = 'a'.repeat(40);
const bytes = new TextEncoder().encode('test artifact');
const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const policy = {
  repo: 'progamestore-online/my-game',
  repoId: 123,
  workflowPath: '.github/workflows/release.yml',
};
const request = { runId: 7, sha, artifactName: 'bundle' };

function zip(name, count = 1, content = Buffer.from('export default 1')) {
  const filename = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(filename.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(filename.length, 28);
  const body = Buffer.concat([local, filename, content]);
  const directory = Buffer.concat([central, filename]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(body.length, 16);
  const archive = Buffer.concat([body, directory, end]);
  return archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength);
}

test('extract rejects traversal', async () =>
  assert.rejects(extractArtifact(zip('../evil.js'), policy)));
test('extract rejects more than 500 entries', async () =>
  assert.rejects(extractArtifact(zip('index.js', 501), policy)));
test('extract rejects disallowed extensions', async () =>
  assert.rejects(extractArtifact(zip('evil.exe'), policy)));
test('extract accepts a safe module', async () =>
  assert.equal(
    new TextDecoder().decode((await extractArtifact(zip('index.mjs'), policy)).get('index.mjs')),
    'export default 1',
  ));

// Minimal GLB 2.0 container with a padded JSON chunk and exact binary header.
test('extract preserves binary GLB hero assets without accepting arbitrary binaries', async () => {
  const json = Buffer.from('{"asset":{"version":"2.0"}}  ');
  const glb = Buffer.alloc(20 + json.length);
  glb.write('glTF');
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(json.length, 12);
  glb.write('JSON', 16);
  json.copy(glb, 20);
  const path = 'assets/heroes/Knight.glb';
  const files = await extractArtifact(zip(path, 1, glb), policy);
  assert.deepEqual(Buffer.from(files.get(path)), glb);
  await assert.rejects(extractArtifact(zip('assets/heroes/Knight.bin', 1, glb), policy));
});

function mock(changes = {}) {
  return async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/repos/progamestore-online/my-game')
      return Response.json({
        id: changes.repoId ?? 123,
        full_name: policy.repo,
        default_branch: 'main',
      });
    if (path.endsWith('/commits/main')) return Response.json({ sha });
    if (path.endsWith('/actions/runs/7'))
      return Response.json({
        id: 7,
        path: policy.workflowPath,
        event: 'push',
        status: 'completed',
        conclusion: changes.conclusion ?? 'success',
        head_sha: sha,
        head_branch: 'main',
        repository: { id: 123 },
        head_repository: { id: 123 },
      });
    if (path.endsWith('/actions/runs/7/artifacts'))
      return Response.json({
        total_count: 1,
        artifacts: [
          {
            id: 42,
            name: 'bundle',
            expired: false,
            size_in_bytes: bytes.length,
            digest: changes.digest ?? digest,
            workflow_run: changes.artifactRun ?? {
              id: 7,
              repository_id: 123,
              head_repository_id: 123,
              head_branch: 'main',
              head_sha: sha,
            },
          },
        ],
      });
    if (path.endsWith('/actions/artifacts/42/zip'))
      return new Response(null, {
        status: 302,
        headers: { location: 'https://objects.githubusercontent.com/bundle' },
      });
    if (url === 'https://objects.githubusercontent.com/bundle') {
      assert.equal(init.headers, undefined);
      return new Response(bytes);
    }
    throw new Error('Unexpected request');
  };
}

test('authenticates metadata and digest without forwarding credentials to the download host', async () => {
  const result = await fetchTrustedArtifact(policy, request, 'fake-token', mock());
  assert.equal(result.ok, true);
  assert.equal(result.digest, digest);
});

test('rejects mismatched repository, run result and digest', async () => {
  for (const changes of [
    { repoId: 99 },
    { conclusion: 'failure' },
    { digest: `sha256:${'0'.repeat(64)}` },
  ]) {
    assert.equal(
      (await fetchTrustedArtifact(policy, request, 'fake-token', mock(changes))).ok,
      false,
    );
  }
});

test('rejects API failure and untrusted redirects', async () => {
  assert.equal(
    (
      await fetchTrustedArtifact(policy, request, 'fake-token', async () => {
        throw Error('failure');
      })
    ).ok,
    false,
  );
  const base = mock();
  const redirect = async (url, init) =>
    String(url).includes('/actions/artifacts/42/zip')
      ? new Response(null, { status: 302, headers: { location: 'https://evil.example/archive' } })
      : base(url, init);
  assert.equal((await fetchTrustedArtifact(policy, request, 'fake-token', redirect)).ok, false);
});

test('artifact requests carry a timeout signal and failures remain closed', async () => {
  let calls = 0;
  const result = await fetchTrustedArtifact(policy, request, 'fake-token', async (_url, init) => {
    calls++;
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.redirect, 'error');
    throw new DOMException('Timed out', 'TimeoutError');
  });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
});

test('numbered artifact blob host requires exact operator registration and strips credentials', async () => {
  const allowed = 'productionresultssa31.blob.core.windows.net';
  const base = mock();
  for (const [host, registered, valid] of [
    [allowed, [allowed], true],
    [allowed, [], false],
    ['productionresultssa32.blob.core.windows.net', [allowed], false],
    ['other.blob.core.windows.net', ['other.blob.core.windows.net'], false],
    [allowed, ['*.blob.core.windows.net'], false],
    [allowed, [allowed, allowed], false],
    [`${allowed}.example.org`, [allowed], false],
  ]) {
    let downloadCalls = 0;
    const url = `https://${host}/archive?opaque-signed-query=example`;
    const fetcher = async (path, init) => {
      if (String(path).endsWith('/actions/artifacts/42/zip')) {
        assert.equal(init.headers.Authorization, 'Bearer fake-token');
        assert.equal(init.redirect, 'manual');
        return new Response(null, { status: 302, headers: { location: url } });
      }
      if (path === url) {
        downloadCalls++;
        assert.equal(init.headers, undefined);
        assert.equal(init.redirect, 'error');
        return new Response(bytes);
      }
      return base(path, init);
    };
    const result = await fetchTrustedArtifact(
      { ...policy, artifactRedirectHosts: registered },
      request,
      'fake-token',
      fetcher,
    );
    assert.equal(result.ok, valid, host);
    assert.equal(downloadCalls, valid ? 1 : 0, host);
  }
});

test('registered artifact blob redirects must use HTTPS with no embedded credentials or second redirect', async () => {
  const host = 'productionresultssa31.blob.core.windows.net';
  const base = mock();
  for (const [location, expectedCalls] of [
    [`http://${host}/archive`, 0],
    [`https://user:pass@${host}/archive`, 0],
    [`https://${host}:1234/archive`, 0],
    [`https://${host}/archive`, 1],
  ]) {
    let downloadCalls = 0;
    const fetcher = async (path, init) => {
      if (String(path).endsWith('/actions/artifacts/42/zip'))
        return new Response(null, { status: 302, headers: { location } });
      if (path === location) {
        downloadCalls++;
        assert.equal(init.headers, undefined);
        assert.equal(init.redirect, 'error');
        return new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example/archive' },
        });
      }
      return base(path, init);
    };
    const result = await fetchTrustedArtifact(
      { ...policy, artifactRedirectHosts: [host] },
      request,
      'fake-token',
      fetcher,
    );
    assert.equal(result.ok, false);
    assert.equal(downloadCalls, expectedCalls);
  }
});

test('explicit GitHub production-results pool opt-in accepts rotation only with exact artifact provenance', async () => {
  const exact = { ...request, artifactId: 42, expectedDigest: digest, maxBytes: 4 * 1024 * 1024 };
  const poolPolicy = { ...policy, allowGitHubArtifactStoragePool: true };
  for (const [host, valid] of [
    ['productionresultssa30.blob.core.windows.net', true],
    ['productionresultssa31.blob.core.windows.net', true],
    ['productionresultssa3.blob.core.windows.net', true],
    ['productionresultssa123.blob.core.windows.net', true],
    ['productionresultssa1234.blob.core.windows.net', false],
    ['productionresultssa.blob.core.windows.net', false],
    ['productionresultssa30.blob.core.windows.net.example.org', false],
    ['other.blob.core.windows.net', false],
    ['evilproductionresultssa30.blob.core.windows.net', false],
    ['productionresultssa30.blob.core.windows.net.', false],
  ]) {
    const location = `https://${host}/signed-artifact?opaque=example`;
    const base = mock();
    let downloads = 0;
    const fetcher = async (url, init) => {
      if (String(url).endsWith('/actions/artifacts/42/zip')) {
        assert.equal(
          url,
          'https://api.github.com/repos/progamestore-online/my-game/actions/artifacts/42/zip',
        );
        assert.equal(init.headers.Authorization, 'Bearer fake-token');
        assert.equal(init.redirect, 'manual');
        return new Response(null, { status: 302, headers: { location } });
      }
      if (url === location) {
        downloads++;
        assert.equal(init.headers, undefined);
        assert.equal(init.redirect, 'error');
        return new Response(bytes);
      }
      return base(url, init);
    };
    const result = await fetchTrustedArtifact(poolPolicy, exact, 'fake-token', fetcher);
    assert.equal(result.ok, valid, host);
    assert.equal(downloads, valid ? 1 : 0, host);
  }
  for (const invalid of [
    { ...exact, artifactId: undefined },
    { ...exact, expectedDigest: undefined },
    { ...exact, artifactId: 43 },
    { ...exact, expectedDigest: `sha256:${'0'.repeat(64)}` },
    { ...exact, maxBytes: NaN },
    { ...exact, maxBytes: 1 },
  ])
    assert.equal((await fetchTrustedArtifact(poolPolicy, invalid, 'fake-token', mock())).ok, false);
  for (const artifactRun of [
    null,
    { id: 8, repository_id: 123, head_repository_id: 123, head_branch: 'main', head_sha: sha },
    { id: 7, repository_id: 123, head_repository_id: 999, head_branch: 'main', head_sha: sha },
    {
      id: 7,
      repository_id: 123,
      head_repository_id: 123,
      head_branch: 'main',
      head_sha: 'b'.repeat(40),
    },
  ])
    assert.equal(
      (
        await fetchTrustedArtifact(
          poolPolicy,
          exact,
          'fake-token',
          mock({ artifactRun: artifactRun ?? {} }),
        )
      ).ok,
      false,
    );
});

test('opted-in storage pool never accepts a metadata redirect, non-302, second redirect, or changed bytes', async () => {
  const exact = { ...request, artifactId: 42, expectedDigest: digest, maxBytes: 4 * 1024 * 1024 };
  const poolPolicy = { ...policy, allowGitHubArtifactStoragePool: true };
  const location = 'https://productionresultssa30.blob.core.windows.net/artifact';
  for (const variant of [
    'metadata',
    'wrong-code',
    'http',
    'user-info',
    'custom-port',
    'secondary',
    'wrong-bytes',
  ]) {
    const base = mock();
    let calls = 0;
    const target =
      variant === 'http'
        ? location.replace('https:', 'http:')
        : variant === 'user-info'
          ? location.replace('https://', 'https://user:pass@')
          : variant === 'custom-port'
            ? location.replace('/artifact', ':1234/artifact')
            : location;
    const fetcher = async (url, init) => {
      if (
        variant === 'metadata' &&
        url === 'https://api.github.com/repos/progamestore-online/my-game'
      ) {
        assert.equal(init.redirect, 'error');
        return new Response(null, { status: 302, headers: { location } });
      }
      if (String(url).endsWith('/actions/artifacts/42/zip'))
        return new Response(null, {
          status: variant === 'wrong-code' ? 307 : 302,
          headers: { location: target },
        });
      if (url === target) {
        calls++;
        assert.equal(init.headers, undefined);
        assert.equal(init.redirect, 'error');
        if (variant === 'secondary')
          return new Response(null, {
            status: 302,
            headers: { location: 'https://productionresultssa31.blob.core.windows.net/other' },
          });
        return new Response(new Uint8Array(bytes.length));
      }
      return base(url, init);
    };
    assert.equal(
      (await fetchTrustedArtifact(poolPolicy, exact, 'fake-token', fetcher)).ok,
      false,
      variant,
    );
    assert.equal(calls, ['secondary', 'wrong-bytes'].includes(variant) ? 1 : 0, variant);
  }
});

test('supports webmanifest asset without admitting it as executable module', async () => {
  const path = 'assets/manifest.webmanifest';
  const data = Buffer.from('{"name":"Test"}');
  const files = await extractArtifact(zip(path, 1, data), policy);
  const { parseArtifactManifest } = await import('../src/artifact-manifest.ts');
  const { assets } = await parseArtifactManifest(files);
  assert.equal(assets[0].contentType, 'application/manifest+json');
  await assert.rejects(
    parseArtifactManifest(new Map([['modules/manifest.webmanifest', new Uint8Array(data)]])),
  );
});
