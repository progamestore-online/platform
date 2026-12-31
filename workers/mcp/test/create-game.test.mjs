import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import { test } from 'node:test';
import { scaffoldFiles } from '../src/scaffold.ts';

register(
  `data:text/javascript,${encodeURIComponent(`export async function resolve(specifier, context, next) { if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.includes('/src/')) return next(specifier.slice(0, -3) + '.ts', context); return next(specifier, context); }`)}`,
);
const { createGame } = await import('../src/tools/create-game.ts');

const input = {
  id: 'new-game',
  name: 'Name',
  description: 'Description',
  category: 'arcade',
  template: 'template-realtime',
  dry_run: true,
};
const registry = { listGames: async () => [] };
const fetcher = async (url, options) => {
  assert.ok(!options.method || options.method === 'GET');
  if (url.includes('/repos/progamestore-online/template-'))
    return Response.json({ is_template: true });
  if (url.includes('/repos/progamestore-online/template-'))
    return Response.json({ is_template: true });
  if (url.includes('api.github.com')) return Response.json([]);
  return new Response(null, { status: 523 });
};
const run = (
  changes = {},
  store = registry,
  fetch = fetcher,
  user = 'user',
  creators = 'user',
  token = 'token',
) => createGame({ ...input, ...changes }, user, creators, store, token, fetch);

test('fixed scaffold files match the embedded plan and all templates', async () => {
  for (const [path, content] of Object.entries(scaffoldFiles))
    assert.equal(
      content,
      (await readFile(new URL(`../scaffold/${path}`, import.meta.url), 'utf8')).replaceAll(
        '\r\n',
        '\n',
      ),
    );
  for (const [template, binding, cls] of [
    ['template-realtime', 'ROOM', 'RoomDO'],
    ['template-turn-based', 'GAME', 'GameDO'],
    ['template-3d-persistent', 'WORLD', 'WorldDO'],
  ]) {
    const plan = await run({
      template,
      name: '"\n\u0024{{ secrets.X }}',
      description: '"\nmalicious: true',
    });
    const config = JSON.parse(plan.files['wrangler.jsonc']);
    assert.deepEqual(config.durable_objects.bindings, [{ name: binding, class_name: cls }]);
    assert.deepEqual(config.migrations[0].new_sqlite_classes, [cls]);
    assert.ok(!plan.files['.github/workflows/deploy.yml'].includes('malicious'));
    assert.match(plan.files['.github/workflows/deploy.yml'], /\[ "\$build" = "\$GITHUB_SHA" \]/);
  }
});

test('refuses invalid, reserved, recorded, existing and answering IDs', async () => {
  await assert.rejects(run({ id: '../x' }), /Invalid/);
  await assert.rejects(run({ id: 'chess' }), /Reserved/);
  await assert.rejects(run({}, { listGames: async () => [{ id: 'new-game' }] }), /recorded/);
  await assert.rejects(
    run({}, registry, async () => Response.json([{ name: 'NEW-GAME' }])),
    /Repository already exists/,
  );
  await assert.rejects(
    run({}, registry, async (url) =>
      url.includes('/repos/progamestore-online/template-')
        ? Response.json({ is_template: true })
        : url.includes('api.github.com')
          ? Response.json([])
          : new Response('exists'),
    ),
    /already answers/,
  );
});

test('refuses unreadable checks, non-creators and unconfirmed live creation', async () => {
  await assert.rejects(run({}, registry, fetcher, 'other'), /not enabled/);
  await assert.rejects(run({}, registry, fetcher, 'user', ''), /not enabled/);
  await assert.rejects(run({ dry_run: false }), /Confirmation/);
  await assert.rejects(
    run(
      {},
      {
        listGames: async () => {
          throw Error();
        },
      },
    ),
    /registry/,
  );
  await assert.rejects(
    run({}, registry, async () => new Response('', { status: 403 })),
    /GitHub/,
  );
  await assert.rejects(
    run({}, registry, async (url) => {
      if (url.includes('/repos/progamestore-online/template-'))
        return Response.json({ is_template: true });
      if (url.includes('/repos/progamestore-online/template-'))
        return Response.json({ is_template: true });
      if (url.includes('api.github.com')) return Response.json([]);
      if (url.includes('dns-query')) return Response.json({ Status: 0 });
      throw Error();
    }),
    /address/,
  );
});

test('only specified Cloudflare errors mean an address is free', async () => {
  for (const status of [521, 522, 523, 530]) {
    const result = await run({}, registry, async (url) =>
      url.includes('/repos/progamestore-online/template-')
        ? Response.json({ is_template: true })
        : url.includes('api.github.com')
          ? Response.json([])
          : new Response(null, { status }),
    );
    assert.equal(result.dry_run, true);
  }
  for (const status of [200, 404, 500, 520, 524]) {
    await assert.rejects(
      run({}, registry, async (url) =>
        url.includes('/repos/progamestore-online/template-')
          ? Response.json({ is_template: true })
          : url.includes('api.github.com')
            ? Response.json([])
            : new Response(null, { status }),
      ),
      /already answers/,
    );
  }
});

test('dry-run checks the source template metadata', async () => {
  await assert.rejects(
    run({}, registry, async (url) =>
      url.includes('/repos/progamestore-online/template-')
        ? Response.json({ is_template: false })
        : fetcher(url, {}),
    ),
    /not enabled as a template/,
  );
  assert.equal((await run()).dry_run, true);
});
