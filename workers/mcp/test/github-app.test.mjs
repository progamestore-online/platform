import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { test } from 'node:test';
import { githubToken } from '../src/github-app.ts';

const now = Date.parse('2026-12-31T12:00:00Z');
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const env = () => ({
  GITHUB_APP_ID: '123',
  GITHUB_APP_INSTALLATION_ID: '456',
  GITHUB_APP_PRIVATE_KEY: key.privateKey.export({ type: 'pkcs1', format: 'pem' }),
});
function fake(calls, repo = 'jade-arena', owner = 'progamestore-online') {
  return async (url, init) => {
    calls.push({ url, body: init.body });
    const jwt = init.headers.Authorization.slice(7);
    const [header, payload, sig] = jwt.split('.');
    assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256');
    assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).iss, '123');
    assert.ok(
      verify(
        'RSA-SHA256',
        Buffer.from(header + '.' + payload),
        key.publicKey,
        Buffer.from(sig, 'base64url'),
      ),
    );
    if (!url.endsWith('/access_tokens'))
      return Response.json({
        id: 456,
        account: { login: owner, type: 'Organization' },
        suspended_at: null,
      });
    return Response.json({
      token: 'synthetic-installation-token',
      expires_at: new Date(now + 3600000).toISOString(),
      repositories: [{ full_name: 'progamestore-online/' + repo }],
      permissions: JSON.parse(init.body).permissions ?? {},
    });
  };
}
test('no app config preserves current trusted credential; partial config fails closed', async () => {
  assert.equal(await githubToken({ GITHUB_TOKEN: 'legacy-test' }), 'legacy-test');
  await assert.rejects(
    githubToken({ GITHUB_APP_ID: '1', GITHUB_TOKEN: 'legacy-test' }),
    /incomplete/,
  );
});
test('signed, org-verified, repository-scoped token and cache', async () => {
  const e = env(),
    calls = [];
  const f = fake(calls);
  assert.equal(await githubToken(e, 'jade-arena', f, now), 'synthetic-installation-token');
  assert.equal(await githubToken(e, 'jade-arena', f, now + 1000), 'synthetic-installation-token');
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].body).repositories, ['jade-arena']);
});
test('wrong installation owner or wrong repository denied', async () => {
  await assert.rejects(
    githubToken(env(), 'jade-arena', fake([], 'jade-arena', 'other-org'), now),
    /authentication unavailable/,
  );
  await assert.rejects(
    githubToken(env(), 'jade-arena', fake([], 'other-game'), now),
    /authentication unavailable/,
  );
});
test('read and write/scaffold tokens are distinct and explicitly scoped', async () => {
  const e = env(),
    calls = [],
    f = fake(calls);
  await githubToken(e, 'jade-arena', f, now, 'read');
  await githubToken(e, 'jade-arena', f, now, 'scaffold');
  assert.equal(JSON.parse(calls[1].body).permissions.contents, 'read');
  assert.equal(JSON.parse(calls[3].body).permissions.workflows, 'write');
});
test('creation token is not accidentally scoped to a nonexistent game', async () => {
  const calls = [];
  await githubToken(env(), undefined, fake(calls), now);
  assert.deepEqual(JSON.parse(calls[1].body), {});
});
test('issue again before expiry and reject bad repository names', async () => {
  const e = env(),
    calls = [],
    f = fake(calls);
  await githubToken(e, 'jade-arena', f, now);
  await githubToken(e, 'jade-arena', f, now + 55 * 60000);
  assert.equal(calls.length, 4);
  await assert.rejects(githubToken(e, '../other', f, now), /invalid game repository/i);
});
