import assert from 'node:assert/strict';
import test from 'node:test';
import { callDesign } from '../src/tools/creative-assets.ts';

test('creative RPC restricts routing and passes only authenticated identity', async () => {
  const calls = [],
    env = {
      INFLUENCA_CREATIVE: {
        execute: (user, input) => {
          calls.push({ user, input });
          return Promise.resolve({ revision: 2 });
        },
      },
    };
  const input = {
    game_id: 'influenca',
    category: 'venue',
    id: 'venue-draft',
    expected_revision: 1,
    asset: { revision: 2 },
    validate_only: false,
    owner: 'someone-else',
  };
  await assert.rejects(callDesign(env, '', input, true), /Authentication/);
  await assert.rejects(
    callDesign(env, 'owner', { ...input, game_id: 'other' }, true),
    /does not provide/,
  );
  await assert.rejects(
    callDesign({ ...env, MCP_READ_ONLY: '1' }, 'owner', input, true),
    /read-only/,
  );
  await callDesign(env, 'owner', { ...input, validate_only: true }, true);
  await callDesign(env, 'owner', input, true);
  assert.deepEqual(
    calls.map((c) => [c.user, c.input.action]),
    [
      ['owner', 'validate'],
      ['owner', 'save'],
    ],
  );
  assert.ok(calls.every((c) => !('owner' in c.input)));
  await assert.rejects(
    callDesign(
      { INFLUENCA_CREATIVE: { execute: async () => ({ status: 409, error: 'Draft changed' }) } },
      'owner',
      input,
      true,
    ),
    /Draft changed/,
  );
});
