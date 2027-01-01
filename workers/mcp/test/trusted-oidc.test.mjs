import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { verifyReleaseInvocation, verifyTrustedOidc } from '../src/trusted-oidc.ts';

const issuer = 'https://token.actions.githubusercontent.com';
const workflowSha = 'a'.repeat(40);
const buildSha = 'b'.repeat(40);
const policy = {
  audience: 'https://example.test/release',
  repository: 'progamestore-online/game',
  repositoryId: '123',
  ref: 'refs/heads/main',
  jobWorkflowSha: workflowSha,
  buildSha,
  jobWorkflowRef: `progamestore-online/platform/.github/workflows/deploy.yml@${workflowSha}`,
};
const keys = await generateKeyPair('RS256', { extractable: true });
const other = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  assert.equal(String(url), `${issuer}/.well-known/jwks`);
  return Response.json({ keys: [jwk] });
};

after(() => {
  globalThis.fetch = originalFetch;
});

async function token(changes = {}, signingKey = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    sub: `repo:${policy.repository}:ref:${policy.ref}`,
    repository: policy.repository,
    repository_id: policy.repositoryId,
    ref: policy.ref,
    event_name: 'push',
    sha: buildSha,
    job_workflow_ref: policy.jobWorkflowRef,
    job_workflow_sha: workflowSha,
    ...changes,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience(policy.audience)
    .setIssuedAt(now)
    .setNotBefore(now - 1)
    .setExpirationTime(now + 300)
    .sign(signingKey);
}

test('verifies signed identity and rejects invalid or unregistered claims', async () => {
  assert.equal(await verifyTrustedOidc(await token(), policy), true);
  assert.equal(await verifyTrustedOidc(await token({}, other.privateKey), policy), false);
  for (const changes of [
    { aud: 'wrong' },
    { sub: 'repo:progamestore-online/other:ref:refs/heads/main' },
    { repository: 'progamestore-online/other' },
    { repository_id: '124' },
    { ref: 'refs/heads/other' },
    { event_name: 'pull_request' },
    { sha: 'c'.repeat(40) },
    { job_workflow_ref: policy.jobWorkflowRef.replace('deploy.yml', 'other.yml') },
    { job_workflow_sha: 'c'.repeat(40) },
    { exp: Math.floor(Date.now() / 1000) - 10 },
    { nbf: Math.floor(Date.now() / 1000) + 300 },
  ]) {
    // Override standard claims after the builder's defaults.
    const now = Math.floor(Date.now() / 1000);
    const signed = await new SignJWT({
      iss: issuer,
      aud: policy.audience,
      iat: now,
      nbf: now - 1,
      exp: now + 300,
      sub: `repo:${policy.repository}:ref:${policy.ref}`,
      repository: policy.repository,
      repository_id: policy.repositoryId,
      ref: policy.ref,
      event_name: 'push',
      sha: buildSha,
      job_workflow_ref: policy.jobWorkflowRef,
      job_workflow_sha: workflowSha,
      ...changes,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .sign(keys.privateKey);
    assert.equal(await verifyTrustedOidc(signed, policy), false, JSON.stringify(changes));
  }
  assert.equal(await verifyTrustedOidc(await token(), { ...policy, jobWorkflowSha: '' }), false);
  assert.equal(await verifyTrustedOidc(await token(), { ...policy, jobWorkflowRef: '' }), false);
});

test('rejects wrong issuer', async () => {
  const wrongIssuer = await new SignJWT({
    sub: `repo:${policy.repository}:ref:${policy.ref}`,
    repository: policy.repository,
    repository_id: policy.repositoryId,
    ref: policy.ref,
    event_name: 'push',
    sha: buildSha,
    job_workflow_ref: policy.jobWorkflowRef,
    job_workflow_sha: workflowSha,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer('https://evil.example.com')
    .setAudience(policy.audience)
    .setIssuedAt()
    .setNotBefore('0s')
    .setExpirationTime('5m')
    .sign(keys.privateKey);
  assert.equal(await verifyTrustedOidc(wrongIssuer, policy), false);
});

test('rejects missing required claim (nbf)', async () => {
  const now = Math.floor(Date.now() / 1000);
  const missingNbf = await new SignJWT({
    iss: issuer,
    aud: policy.audience,
    iat: now,
    exp: now + 300,
    sub: `repo:${policy.repository}:ref:${policy.ref}`,
    repository: policy.repository,
    repository_id: policy.repositoryId,
    ref: policy.ref,
    event_name: 'push',
    sha: buildSha,
    job_workflow_ref: policy.jobWorkflowRef,
    job_workflow_sha: workflowSha,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .sign(keys.privateKey);
  assert.equal(await verifyTrustedOidc(missingNbf, policy), false);
});

test('release invocation requires reviewed immutable owner/repo IDs and exact subject mode', async () => {
  const releasePolicy = {
    audience: policy.audience,
    repository: policy.repository,
    repositoryId: policy.repositoryId,
    repositoryOwnerId: '456',
    subjectMode: 'immutable',
    releaseWorkflowPath: '.github/workflows/release.yml',
    jobWorkflowRef: policy.jobWorkflowRef,
    jobWorkflowSha: workflowSha,
  };
  const immutable = 'repo:progamestore-online@456/game@123:ref:refs/heads/main';
  const legacy = 'repo:progamestore-online/game:ref:refs/heads/main';
  const common = {
    sub: immutable,
    repository_owner: 'progamestore-online',
    repository_owner_id: '456',
    event_name: 'workflow_run',
    workflow_ref: 'progamestore-online/game/.github/workflows/release.yml@refs/heads/main',
    workflow_sha: buildSha,
    run_id: '8',
  };
  assert.deepEqual(await verifyReleaseInvocation(await token(common), releasePolicy), {
    runId: 8,
    sha: buildSha,
  });
  for (const changes of [
    { sub: legacy },
    { sub: immutable.replace('@456/', '@457/') },
    { sub: immutable.replace('game@123', 'game@124') },
    { sub: immutable.replace('/main', '/other') },
    { repository_owner_id: '457' },
    { repository_owner: 'other-org' },
    { repository_id: '124' },
    { ref: 'refs/heads/other' },
  ])
    assert.equal(
      await verifyReleaseInvocation(await token({ ...common, ...changes }), releasePolicy),
      null,
    );
  assert.equal(
    await verifyReleaseInvocation(await token(common), {
      ...releasePolicy,
      subjectMode: undefined,
    }),
    null,
  );
  const legacyPolicy = { ...releasePolicy, subjectMode: 'legacy' };
  assert.deepEqual(
    await verifyReleaseInvocation(await token({ ...common, sub: legacy }), legacyPolicy),
    { runId: 8, sha: buildSha },
  );
  assert.equal(await verifyReleaseInvocation(await token(common), legacyPolicy), null);
  assert.equal(
    await verifyReleaseInvocation(
      await token({ ...common, sub: legacy, repository_owner_id: '457' }),
      legacyPolicy,
    ),
    null,
  );
});
