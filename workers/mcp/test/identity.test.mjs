import assert from 'node:assert/strict';
import { test } from 'node:test';
import { creatorEligible, verifyPgsSession, whoami } from '../src/identity.ts';

test('verifies the PGS cookie against the auth service', async () => {
  const identity = await verifyPgsSession('session-value', async (url, init) => {
    assert.equal(url, 'https://auth.progamestore.online/me');
    assert.equal(init.headers.Cookie, 'pgs_token=session-value');
    assert.equal(init.redirect, 'error');
    return Response.json({ id: 'user-1', name: 'Alice' });
  });
  assert.deepEqual(identity, { id: 'user-1', name: 'Alice' });
  assert.equal(creatorEligible(identity.id, 'user-2, user-1'), true);
  assert.equal(creatorEligible(identity.id, undefined), false);
});

test('rejects missing, malformed and invalid sessions', async () => {
  await assert.rejects(verifyPgsSession('', fetch), /Authentication required/);
  await assert.rejects(verifyPgsSession('x;other=y', fetch), /Authentication required/);
  await assert.rejects(
    verifyPgsSession('x', async () => new Response('', { status: 401 })),
    /Authentication required/,
  );
  await assert.rejects(
    verifyPgsSession('x', async () => Response.json({ name: 'Alice' })),
    /Invalid identity response/,
  );
  await assert.rejects(
    verifyPgsSession('x', async () => new Response('', { status: 503 })),
    /service unavailable/,
  );
});

test('whoami checks the grant subject and returns the creator permission', async () => {
  const auth = { fetch: async () => Response.json({ id: 'user-1', name: 'Alice' }) };
  assert.deepEqual(await whoami(auth, 'session', 'user-1', 'user-1,user-2'), {
    id: 'user-1',
    name: 'Alice',
    canCreateGames: true,
  });
  assert.equal((await whoami(auth, 'session', 'user-1', undefined)).canCreateGames, false);
  await assert.rejects(whoami(auth, 'session', 'other', 'user-1'), /Invalid identity/);
  await assert.rejects(whoami(auth, 'session', undefined, 'user-1'), /Invalid identity/);
});
