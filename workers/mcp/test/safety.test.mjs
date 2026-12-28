// Original work for progamestore-online/platform.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  requireCreator,
  requireGameOwner,
  requireWritePermission,
  validateWritePath,
} from '../src/safety.ts';

test('rejects repository traversal and protected paths', () => {
  for (const path of [
    '',
    '../a',
    '/a',
    'a//b',
    'a\\b',
    '.github/workflows/deploy.yml',
    '.GIT/config',
  ]) {
    assert.throws(() => validateWritePath(path), path);
  }
  assert.doesNotThrow(() => validateWritePath('web/src/game.ts'));
});

test('writes require an authenticated owner and an unprotected game', () => {
  const record = { id: 'my-game', ownerId: 'alice' };
  assert.doesNotThrow(() => requireGameOwner('alice', 'my-game', record));
  assert.throws(() => requireGameOwner(undefined, 'my-game', record));
  assert.throws(() => requireGameOwner('bob', 'my-game', record));
  assert.throws(() => requireGameOwner('alice', 'my-game', null));
  for (const id of ['platform', 'auth', 'chess', 'template-realtime']) {
    assert.throws(() => requireGameOwner('alice', id, { id, ownerId: 'alice' }));
  }
});

test('creation is disabled unless the authenticated user is allowlisted', () => {
  assert.throws(() => requireCreator(undefined, 'alice'));
  assert.throws(() => requireCreator('alice', undefined));
  assert.throws(() => requireCreator('ali', 'alice,bob'));
  assert.doesNotThrow(() => requireCreator('alice', ' alice, bob '));
});

test('requires confirmation and respects read-only mode', () => {
  assert.throws(() => requireWritePermission('1', true));
  assert.throws(() => requireWritePermission(undefined, false));
  assert.doesNotThrow(() => requireWritePermission(undefined, true));
});
