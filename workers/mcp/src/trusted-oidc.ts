import { createRemoteJWKSet, jwtVerify } from 'jose';

/** Values must come from reviewed platform registration, never from the request or JWT. */
export interface TrustedOidcPolicy {
  audience: string;
  repository: string;
  repositoryId: string;
  ref: string;
  jobWorkflowRef: string;
  jobWorkflowSha: string;
  buildSha: string;
}

const issuer = 'https://token.actions.githubusercontent.com';
const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), {
  timeoutDuration: 10000,
});

/** Verify a GitHub Actions identity against an independently registered policy. */
export async function verifyTrustedOidc(
  token: string,
  policy: TrustedOidcPolicy,
): Promise<boolean> {
  try {
    if (
      !token ||
      token.length > 16384 ||
      !policy ||
      !policy.audience ||
      !/^progamestore-online\/[a-zA-Z0-9_.-]+$/.test(policy.repository) ||
      !/^[1-9][0-9]*$/.test(policy.repositoryId) ||
      policy.ref !== 'refs/heads/main' ||
      !/^[a-f0-9]{40}$/.test(policy.jobWorkflowSha) ||
      !/^[a-f0-9]{40}$/.test(policy.buildSha) ||
      !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml@[a-f0-9]{40}$/.test(
        policy.jobWorkflowRef,
      ) ||
      !policy.jobWorkflowRef.endsWith(`@${policy.jobWorkflowSha}`)
    )
      return false;
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience: policy.audience,
      algorithms: ['RS256'],
      requiredClaims: ['iss', 'aud', 'exp', 'nbf', 'iat', 'sub'],
    });
    return (
      payload.sub === `repo:${policy.repository}:ref:${policy.ref}` &&
      payload.repository === policy.repository &&
      payload.repository_id === policy.repositoryId &&
      payload.ref === policy.ref &&
      payload.event_name === 'push' &&
      payload.sha === policy.buildSha &&
      payload.job_workflow_ref === policy.jobWorkflowRef &&
      payload.job_workflow_sha === policy.jobWorkflowSha
    );
  } catch {
    return false;
  }
}
