import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(
  `data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.includes('/src/')) {
      return next(specifier.slice(0, -3) + '.ts', context);
    }
    return next(specifier, context);
  }
`)}`,
);
const { templates, listGames, gameInfo } = await import('../src/tools/catalog.ts');
const { listFiles, readFile, searchFiles } = await import('../src/tools/game-files.ts');
const { toolResult } = await import('../src/tools/result.ts');
const registry = {
  listGames: async () => [
    {
      id: 'owned',
      name: 'Owned',
      repo: 'progamestore-online/owned',
      ownerId: 'u',
      state: null,
      createdAt: '2026-01-01',
    },
    {
      id: 'bad',
      name: 'Bad',
      repo: 'progamestore-online/platform',
      ownerId: 'u',
      state: 'ready',
      createdAt: null,
    },
  ],
};

test('catalog has the specified templates and fixed games; unreadable state is unknown', async () => {
  assert.deepEqual(templates, [
    'template-realtime',
    'template-turn-based',
    'template-3d-persistent',
  ]);
  const games = await listGames(registry);
  assert.deepEqual(
    games.slice(0, 5).map((g) => g.id),
    ['chess', 'checkers', 'pong', 'minecrast', 'roblix'],
  );
  assert.ok(games.slice(0, 5).every((g) => g.ownerId === null));
  assert.equal((await gameInfo(registry, 'owned')).state, 'unknown');
  await assert.rejects(gameInfo(registry, 'missing'), /Unknown game/);
});

test('adoptable K-pop and Pop World are not automatically inserted into the catalogue', async () => {
  const ids = ['kpop-world', 'pop-world'];
  const names = ['K-pop World', 'Pop World'];
  const empty = { listGames: async () => [] };
  assert.ok(!(await listGames(empty)).some((g) => ids.includes(g.id)));
  for (const id of ids) await assert.rejects(gameInfo(empty, id), /Unknown game/);
  const confirmed = {
    listGames: async () =>
      ids.map((id, index) => ({
        id,
        name: names[index],
        repo: `progamestore-online/${id}`,
        ownerId: 'synthetic-verified-owner',
        state: 'ready',
        createdAt: null,
      })),
  };
  assert.deepEqual(
    (await listGames(confirmed))
      .filter((g) => ids.includes(g.id))
      .map((g) => [g.id, g.name, g.ownerId]),
    [
      ['kpop-world', 'K-pop World', 'synthetic-verified-owner'],
      ['pop-world', 'Pop World', 'synthetic-verified-owner'],
    ],
  );
});

test('protected repositories, unknown games and traversal are refused before GitHub', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('unexpected request');
  };
  try {
    await assert.rejects(listFiles(registry, 'bad', 'token'), /Protected/);
    await assert.rejects(listFiles(registry, 'platform', 'token'), /Unknown/);
    await assert.rejects(readFile(registry, 'chess', '../auth', 'token'), /Invalid/);
    await assert.rejects(readFile(registry, 'chess', 'a/../../auth', 'token'), /Invalid/);
    await assert.rejects(listFiles(registry, 'chess'), /GITHUB_TOKEN/);
  } finally {
    globalThis.fetch = original;
  }
});

test('binary content round trips, search filters paths, and GitHub errors become tool errors', async () => {
  const original = globalThis.fetch;
  const bytes = Buffer.from([0, 255, 128, 10]);
  globalThis.fetch = async (url) =>
    url.includes('/git/trees/')
      ? Response.json({
          tree: [
            { path: 'assets/icon.bin', type: 'blob', mode: '100644' },
            { path: 'link', type: 'blob', mode: '120000' },
          ],
        })
      : Response.json({
          type: 'file',
          encoding: 'base64',
          size: bytes.length,
          content: bytes.toString('base64'),
        });
  try {
    const file = await readFile(registry, 'chess', 'assets/icon.bin', 'token');
    assert.deepEqual(Buffer.from(file.content, 'base64'), bytes);
    assert.equal(file.sizeLimit, 1024 * 1024);
    assert.deepEqual((await searchFiles(registry, 'chess', 'ICON', 'token')).pathMatches, [
      'assets/icon.bin',
    ]);
    await assert.rejects(readFile(registry, 'chess', 'link', 'token'), /not found/);
    globalThis.fetch = async () => new Response('', { status: 403 });
    const result = await toolResult(() => listFiles(registry, 'chess', 'token'));
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /403/);
  } finally {
    globalThis.fetch = original;
  }
});

test('text reads and bounded content searches report lines and limits', async () => {
  const original = globalThis.fetch;
  const text = 'first\nneedle here\n';
  globalThis.fetch = async (url) =>
    url.includes('/git/trees/')
      ? Response.json({
          tree: Array.from({ length: 51 }, (_, i) => ({
            path: `file${i}.txt`,
            type: 'blob',
            mode: '100644',
          })),
        })
      : Response.json({
          type: 'file',
          encoding: 'base64',
          size: Buffer.byteLength(text),
          content: Buffer.from(text).toString('base64'),
        });
  try {
    assert.equal((await readFile(registry, 'chess', 'file0.txt', 'token')).content, text);
    assert.equal((await readFile(registry, 'chess', 'file0.txt', 'token')).encoding, 'utf-8');
    const found = await searchFiles(registry, 'chess', 'needle', 'token');
    assert.deepEqual(found.matches[0], { path: 'file0.txt', lineNumber: 2, line: 'needle here' });
    assert.equal(found.fileLimitReached, true);
  } finally {
    globalThis.fetch = original;
  }
});
