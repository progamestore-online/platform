// Original work for progamestore-online/platform.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { renderScaffold } from '../src/scaffold.ts';

test('each template gets its own Durable Object binding and route', async () => {
  const template = await readFile(new URL('../scaffold/wrangler.jsonc', import.meta.url), 'utf8');
  for (const [name, binding, className] of [
    ['template-realtime', 'ROOM', 'RoomDO'],
    ['template-turn-based', 'GAME', 'GameDO'],
    ['template-3d-persistent', 'WORLD', 'WorldDO'],
  ]) {
    const config = JSON.parse(renderScaffold(template, 'my-game', name));
    assert.equal(config.name, 'promy-game');
    assert.deepEqual(config.durable_objects.bindings, [{ name: binding, class_name: className }]);
    assert.deepEqual(config.migrations[0].new_sqlite_classes, [className]);
    assert.equal(config.routes[0].pattern, 'my-game.progamestore.online/*');
    assert.equal(config.assets.directory, './web/dist');
  }
});

test('rejects invalid IDs and templates', () => {
  assert.throws(() => renderScaffold('{{GAME_ID}}', '../game', 'template-realtime'));
  assert.throws(() => renderScaffold('{{GAME_ID}}', 'valid-game', 'unknown'));
  assert.throws(() => renderScaffold('{{GAME_ID}}', 'valid-game', 'constructor'));
  assert.throws(() => renderScaffold('{{GAME_ID}}', 'valid-game', '__proto__'));
});

test('deployment scaffold fails when the smoke test is not 200', async () => {
  const workflow = await readFile(
    new URL('../scaffold/.github/workflows/deploy.yml', import.meta.url),
    'utf8',
  );
  const rendered = renderScaffold(workflow, 'my-game', 'template-realtime');
  assert.match(rendered, /https:\/\/my-game\.progamestore\.online\//);
  assert.match(rendered, /\[ "\$code" = "200" \]/);
  assert.doesNotMatch(rendered, /\{\{GAME_ID\}\}/);
});
