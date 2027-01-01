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

/** Verify the releasing workflow itself, not the SHA of its predecessor build. */
export interface ReleaseInvocationPolicy {
  audience: string;
  repository: string;
  repositoryId: string;
  repositoryOwnerId: string;
  /** Reviewed GitHub default subject mode; never infer from the untrusted JWT. */
  subjectMode: 'immutable' | 'legacy';
  releaseWorkflowPath: string;
  jobWorkflowRef: string;
  jobWorkflowSha: string;
}
export async function verifyReleaseInvocation(
  token: string,
  policy: ReleaseInvocationPolicy,
): Promise<{ runId: number; sha: string } | null> {
  try {
    if (
      !token ||
      token.length > 16384 ||
      !policy.audience ||
      !/^progamestore-online\/[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(policy.repository) ||
      !/^[1-9][0-9]*$/.test(policy.repositoryId) ||
      !/^[1-9][0-9]*$/.test(policy.repositoryOwnerId) ||
      !['immutable', 'legacy'].includes(policy.subjectMode) ||
      !/^\.github\/workflows\/[a-zA-Z0-9_-]+\.ya?ml$/.test(policy.releaseWorkflowPath) ||
      !/^[a-f0-9]{40}$/.test(policy.jobWorkflowSha) ||
      !/^progamestore-online\/[a-zA-Z0-9_.-]+\/\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml@[a-f0-9]{40}$/.test(
        policy.jobWorkflowRef,
      ) ||
      !policy.jobWorkflowRef.endsWith(`@${policy.jobWorkflowSha}`)
    )
      return null;
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience: policy.audience,
      algorithms: ['RS256'],
      requiredClaims: ['iss', 'aud', 'exp', 'nbf', 'iat', 'sub'],
    });
    const workflowRef = `${policy.repository}/${policy.releaseWorkflowPath}@refs/heads/main`;
    const [owner, repo] = policy.repository.split('/');
    const subject =
      policy.subjectMode === 'immutable'
        ? `repo:${owner}@${policy.repositoryOwnerId}/${repo}@${policy.repositoryId}:ref:refs/heads/main`
        : `repo:${policy.repository}:ref:refs/heads/main`;
    if (
      payload.aud !== policy.audience ||
      payload.sub !== subject ||
      payload.repository !== policy.repository ||
      payload.repository_id !== policy.repositoryId ||
      payload.repository_owner !== owner ||
      payload.repository_owner_id !== policy.repositoryOwnerId ||
      payload.ref !== 'refs/heads/main' ||
      payload.event_name !== 'workflow_run' ||
      payload.job_workflow_ref !== policy.jobWorkflowRef ||
      payload.job_workflow_sha !== policy.jobWorkflowSha ||
      payload.workflow_ref !== workflowRef ||
      typeof payload.sha !== 'string' ||
      !/^[a-f0-9]{40}$/.test(payload.sha) ||
      payload.workflow_sha !== payload.sha ||
      typeof payload.run_id !== 'string' ||
      !/^[1-9][0-9]*$/.test(payload.run_id)
    )
      return null;
    const runId = Number(payload.run_id);
    return Number.isSafeInteger(runId) ? { runId, sha: payload.sha } : null;
  } catch {
    return null;
  }
}
