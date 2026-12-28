import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(s,c,n){return s.startsWith('.') && s.endsWith('.js') && c.parentURL?.includes('/src/') ? n(s.slice(0,-3)+'.ts',c) : n(s,c)}`)}`,
);
const { createRepositoryFromTemplate, readGithubRepository, commitCreationFiles } = await import(
  '../src/github.ts'
);
const repo = 'progamestore-online/new-game';
const marker = 'b98dbc5c-4d81-443c-bdae-a910598bd362';
const metadata = { id: 123, full_name: repo, description: `PGS creation ${marker}` };

async function withFake(handler, action) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    assert.ok(url.startsWith('https://api.github.com/'));
    const call = {
      path: url.slice('https://api.github.com/'.length),
      method: options.method,
      body: options.body && JSON.parse(options.body),
    };
    calls.push(call);
    return handler(call, calls);
  };
  try {
    await action(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('creates from an allowed template after checking all organization pages', async () => {
  await withFake(
    (call) => {
      if (call.path.endsWith('&page=1'))
        return Response.json(Array.from({ length: 100 }, (_, i) => ({ name: `other-${i}` })));
      if (call.path.endsWith('&page=2')) return Response.json([]);
      assert.equal(call.path, 'repos/progamestore-online/template-turn-based/generate');
      assert.equal(call.method, 'POST');
      assert.deepEqual(call.body, {
        owner: 'progamestore-online',
        name: 'new-game',
        description: `PGS creation ${marker}`,
        private: false,
        include_all_branches: false,
      });
      return Response.json(metadata);
    },
    async (calls) => {
      assert.deepEqual(
        await createRepositoryFromTemplate('new-game', 'template-turn-based', marker, 'token'),
        { id: 123, fullName: repo, description: metadata.description },
      );
      assert.equal(calls.length, 3);
    },
  );
});

test('existing or unreadable repositories are refused without a write', async () => {
  for (const response of [
    Response.json([{ name: 'NEW-GAME' }]),
    new Response('', { status: 403 }),
    Response.json({ bad: true }),
  ]) {
    await withFake(
      () => response,
      async (calls) => {
        await assert.rejects(
          createRepositoryFromTemplate('new-game', 'template-realtime', marker, 'token'),
        );
        assert.ok(calls.every((call) => call.method === 'GET'));
      },
    );
  }
  await withFake(
    () => {
      throw new Error('network');
    },
    async (calls) => {
      await assert.rejects(
        createRepositoryFromTemplate('new-game', 'template-realtime', marker, 'token'),
      );
      assert.ok(calls.every((call) => call.method === 'GET'));
    },
  );
  await withFake(
    () => {
      throw new Error('unexpected');
    },
    async (calls) => {
      await assert.rejects(
        createRepositoryFromTemplate('new-game', 'private-template', marker, 'token'),
        /template/,
      );
      await assert.rejects(
        createRepositoryFromTemplate('new-game', 'template-realtime', 'bad', 'token'),
        /creation ID/,
      );
      assert.equal(calls.length, 0);
    },
  );
});

test('reads and validates numeric repository identity; inaccessible is unknown', async () => {
  await withFake(
    () => Response.json(metadata),
    async () =>
      assert.deepEqual(await readGithubRepository(repo, 'token'), {
        id: 123,
        fullName: repo,
        description: metadata.description,
      }),
  );
  for (const body of [
    { ...metadata, id: '123' },
    { ...metadata, full_name: 'progamestore-online/other' },
    { ...metadata, description: 3 },
  ]) {
    await withFake(
      () => Response.json(body),
      async () => assert.rejects(readGithubRepository(repo, 'token'), /Invalid/),
    );
  }
  await withFake(
    () => new Response('', { status: 404 }),
    async () => assert.rejects(readGithubRepository(repo, 'token'), /404/),
  );
});

test('creates one commit with multiple UTF-8 files and deletion, checking identity before every write', async () => {
  let blobs = 0;
  await withFake(
    (call) => {
      if (call.path === `repos/${repo}`) return Response.json(metadata);
      if (call.path.endsWith('/git/blobs')) return Response.json({ sha: `blob${++blobs}` });
      if (call.path.includes('/git/ref/')) return Response.json({ object: { sha: 'parent' } });
      if (call.path.endsWith('/git/commits/parent'))
        return Response.json({ tree: { sha: 'base' } });
      if (call.path.endsWith('/git/trees')) return Response.json({ sha: 'tree' });
      if (call.path.endsWith('/git/commits')) return Response.json({ sha: 'commit' });
      if (call.path.includes('/git/refs/')) return Response.json({});
      throw Error(call.path);
    },
    async (calls) => {
      assert.equal(
        await commitCreationFiles(
          repo,
          123,
          [
            { path: 'one', content: 'héllo' },
            { path: 'two', content: 'two' },
            { path: '.github/workflows/ci.yml', content: null },
          ],
          'token',
        ),
        'commit',
      );
      for (let i = 0; i < calls.length; i++)
        if (calls[i].method !== 'GET') assert.equal(calls[i - 1].path, `repos/${repo}`);
      assert.equal(
        Buffer.from(
          calls.find((c) => c.path.endsWith('/git/blobs')).body.content,
          'base64',
        ).toString(),
        'héllo',
      );
      assert.deepEqual(
        calls
          .find((c) => c.path.endsWith('/git/trees'))
          .body.tree.map(({ path, sha }) => ({ path, sha })),
        [
          { path: 'one', sha: 'blob1' },
          { path: 'two', sha: 'blob2' },
          { path: '.github/workflows/ci.yml', sha: null },
        ],
      );
      assert.equal(
        calls.filter((c) => c.path.endsWith('/git/commits') && c.method === 'POST').length,
        1,
      );
      assert.equal(calls.at(-1).body.force, false);
    },
  );
});

test('a changed identity prevents further writes and invalid paths fail before access', async () => {
  let reads = 0;
  await withFake(
    (call) => {
      if (call.path === `repos/${repo}`)
        return Response.json({ ...metadata, id: ++reads === 1 ? 123 : 999 });
      if (call.path.endsWith('/git/blobs')) return Response.json({ sha: 'blob' });
      throw Error('unexpected');
    },
    async (calls) => {
      await assert.rejects(
        commitCreationFiles(
          repo,
          123,
          [
            { path: 'one', content: '1' },
            { path: 'two', content: '2' },
          ],
          'token',
        ),
        /identity changed/,
      );
      assert.equal(calls.filter((call) => call.method !== 'GET').length, 1);
    },
  );
  await withFake(
    () => {
      throw Error('unexpected');
    },
    async (calls) => {
      await assert.rejects(
        commitCreationFiles(repo, 123, [{ path: '../bad', content: 'x' }], 'token'),
        /path/,
      );
      assert.equal(calls.length, 0);
    },
  );
});

test('retries a branch conflict against the new parent without force', async () => {
  let updates = 0;
  await withFake(
    (call) => {
      if (call.path === `repos/${repo}`) return Response.json(metadata);
      if (call.path.endsWith('/git/blobs')) return Response.json({ sha: 'blob' });
      if (call.path.includes('/git/ref/'))
        return Response.json({ object: { sha: updates ? 'next-parent' : 'parent' } });
      if (call.path.includes('/git/commits/') && call.method === 'GET')
        return Response.json({ tree: { sha: 'base' } });
      if (call.path.endsWith('/git/trees')) return Response.json({ sha: 'tree' });
      if (call.path.endsWith('/git/commits')) return Response.json({ sha: `commit${updates}` });
      if (call.path.includes('/git/refs/'))
        return updates++ ? Response.json({}) : new Response('', { status: 422 });
      throw Error(call.path);
    },
    async (calls) => {
      assert.equal(
        await commitCreationFiles(repo, 123, [{ path: 'one', content: 'x' }], 'token'),
        'commit1',
      );
      assert.deepEqual(
        calls
          .filter((c) => c.path.endsWith('/git/commits') && c.method === 'POST')
          .map((c) => c.body.parents),
        [['parent'], ['next-parent']],
      );
      assert.ok(
        calls.filter((c) => c.path.includes('/git/refs/')).every((c) => c.body.force === false),
      );
    },
  );
});

test('creation commit marker permits recovery only after the marked commit appears', async () => {
  const { hasCreationCommit } = await import('../src/github.ts');
  await withFake(
    (call) => {
      assert.match(call.path, /commits\?sha=main/);
      return Response.json([
        { commit: { message: 'Unrelated' } },
        { commit: { message: `Initialize game\n\nPGS-Creation: ${marker}` } },
      ]);
    },
    async () => {
      assert.equal(await hasCreationCommit(repo, marker, 'token'), true);
      assert.equal(
        await hasCreationCommit(repo, 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', 'token'),
        false,
      );
    },
  );
  await withFake(
    () => new Response('', { status: 403 }),
    async () => {
      await assert.rejects(hasCreationCommit(repo, marker, 'token'), /403/);
    },
  );
});
