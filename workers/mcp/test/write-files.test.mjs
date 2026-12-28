import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { writeFiles, deleteFile } = await import('../src/tools/game-files.ts');
const { audited } = await import('../src/tools/audit.ts');
const registry = {
  listGames: async () => [
    {
      id: 'owned',
      name: 'Owned',
      repo: 'progamestore-online/owned',
      ownerId: 'u',
      state: 'ready',
      createdAt: null,
    },
    {
      id: 'unowned',
      name: 'Unowned',
      repo: 'progamestore-online/unowned',
      ownerId: null,
      state: 'ready',
      createdAt: null,
    },
  ],
};

test('ownership, protected paths, confirmation and read-only are enforced', async () => {
  const file = (path) => [{ path, content: 'x', encoding: 'text' }];
  await assert.rejects(
    writeFiles(registry, 'other', 'owned', file('a'), undefined, 'token'),
    /ownership/,
  );
  await assert.rejects(
    writeFiles(registry, 'u', 'unowned', file('a'), undefined, 'token'),
    /ownership/,
  );
  for (const path of ['.github/a', '.GiThUb/a', '%2egithub/a', './.github/a', '%252e%2567ithub/a'])
    await assert.rejects(
      writeFiles(registry, 'u', 'owned', file(path), undefined, 'token'),
      /path/,
    );
  await assert.rejects(writeFiles(registry, 'u', 'owned', file('a'), '1', 'token'), /read-only/);
  await assert.rejects(
    deleteFile(registry, 'u', 'owned', 'a', false, false, undefined, 'token'),
    /Confirmation/,
  );
});

test('one commit updates multiple binary files and retries a moved branch', async () => {
  const original = globalThis.fetch;
  const calls = [];
  let update = 0;
  globalThis.fetch = async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, method: options.method, body });
    if (url.includes('/git/blobs')) return Response.json({ sha: 'blob' + calls.length });
    if (url.includes('/git/ref/'))
      return Response.json({ object: { sha: update ? 'new-head' : 'old-head' } });
    if (url.includes('/git/commits/') && options.method === 'GET')
      return Response.json({ tree: { sha: 'base' } });
    if (url.includes('/git/trees/base?'))
      return Response.json({ tree: [{ path: 'b', type: 'blob', mode: '100755' }] });
    if (url.endsWith('/git/trees')) return Response.json({ sha: 'tree' });
    if (url.endsWith('/git/commits')) return Response.json({ sha: 'commit' + update });
    if (url.includes('/git/refs/')) {
      if (!update++) return new Response('', { status: 422 });
      return Response.json({});
    }
    throw Error(url);
  };
  try {
    const bytes = Buffer.from([0, 255, 128]);
    const result = await writeFiles(
      registry,
      'u',
      'owned',
      [
        { path: 'a.bin', content: bytes.toString('base64'), encoding: 'base64' },
        { path: 'b', content: 'hello', encoding: 'text' },
      ],
      undefined,
      'token',
    );
    assert.equal(result.sha, 'commit1');
    assert.deepEqual(
      Buffer.from(calls.find((c) => c.url.includes('/git/blobs')).body.content, 'base64'),
      bytes,
    );
    assert.equal(calls.filter((c) => c.url.endsWith('/git/trees')).length, 2);
    const entries = calls.filter((c) => c.url.endsWith('/git/trees'))[1].body.tree;
    assert.equal(entries.length, 2);
    assert.deepEqual(
      entries.find((e) => e.path === 'b'),
      { path: 'b', mode: '100755', type: 'blob', content: 'hello' },
    );
    assert.equal(calls.filter((c) => c.url.includes('/git/blobs')).length, 1);
    assert.deepEqual(
      calls.filter((c) => c.url.endsWith('/git/commits')).map((c) => c.body.parents),
      [['old-head'], ['new-head']],
    );
    assert.ok(
      calls.filter((c) => c.url.includes('/git/refs/')).every((c) => c.body.force === false),
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('dry run performs no writes and audit contains no supplied secrets', async () => {
  const original = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = async (_url, options) => {
    if (options.method !== 'GET') writes++;
    return Response.json({ tree: [{ path: 'a', type: 'blob', mode: '100644' }] });
  };
  const entries = [];
  const store = { addAudit: async (...args) => entries.push(args) };
  try {
    assert.deepEqual(
      await audited(store, 'u', 'delete_file dry_run', () =>
        deleteFile(registry, 'u', 'owned', 'a', true, false, undefined, 'secret'),
      ),
      { dryRun: true },
    );
    await assert.rejects(
      audited(store, 'u', 'write_files', async () => {
        throw Error('secret');
      }),
    );
    assert.equal(writes, 0);
    assert.equal(JSON.stringify(entries).includes('secret'), false);
  } finally {
    globalThis.fetch = original;
  }
});

test('audit records bounded paths and commit without file contents', async () => {
  const entries = [];
  const store = { addAudit: async (...args) => entries.push(args) };
  const paths = Array.from({ length: 25 }, (_, i) => `file-${i}`);
  await audited(store, 'u', 'write_files', async () => ({ sha: 'commit' }), {
    gameId: 'owned',
    paths,
  });
  assert.deepEqual(entries[0][3], { gameId: 'owned', paths, sha: 'commit' });
});
