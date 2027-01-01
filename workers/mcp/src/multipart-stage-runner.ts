// Dormant orchestrator for one staging action only. Never uploads assets,
// uploads versions, activates traffic, marks a game ready or renews a lease.
import { z } from 'zod';
import { type BinaryMultipartBackend, stageMultipartStep } from './multipart-artifact.js';
import type { MultipartStageIdentity, MultipartStageLedger } from './multipart-stage-ledger.js';
import { loadRegistrations, type TrustedRegistrationConfig } from './trusted-publisher.js';
import { CloudflareWorkerProvider, type RegisteredTarget } from './trusted-release.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const baselineSchema = z.strictObject({
  gameId: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/),
  versionId: z.string().uuid(),
  deploymentId: z.string().uuid(),
  routeId: cfId,
  sha,
  proofSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
type Baseline = z.infer<typeof baselineSchema>;
async function digest(value: unknown) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))),
    ),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
}
export interface MultipartStageRunnerContext {
  ledger: MultipartStageLedger;
  backend: BinaryMultipartBackend;
  // Platform operator configuration, not caller input. Explicit separate
  // existing-worker multipart opt-in, complete baseline and immutable policy.
  config: TrustedRegistrationConfig;
  approvedBaseline: unknown;
  githubReadToken: string;
  cloudflareReadToken: string;
  githubFetch: typeof fetch;
  cloudflareFetch: typeof fetch;
  // Future trusted adapter independently verifies signed releasing workflow,
  // current owner/repo + registered source, and exact live runtime asset config
  // (provider version/settings). Required; no user-provided booleans or data.
  verifyAdmission: (
    identity: Readonly<MultipartStageIdentity>,
    target: Readonly<RegisteredTarget>,
    baseline: Readonly<Baseline>,
  ) => Promise<boolean>;
}
export async function runMultipartStagingStep(
  identity: MultipartStageIdentity,
  ctx: MultipartStageRunnerContext,
) {
  identity = Object.freeze(structuredClone(identity));
  const registration = loadRegistrations(ctx.config)?.find((r) => r.gameId === identity.gameId);
  const baseline = baselineSchema.parse(ctx.approvedBaseline);
  if (
    !registration ||
    !ctx.githubReadToken ||
    !ctx.cloudflareReadToken ||
    registration.repoId !== identity.repoId ||
    registration.artifactName !== `pgs-${identity.gameId}-index` ||
    registration.proofPath !== 'pgs-release-proof.json' ||
    registration.allowGitHubArtifactStoragePool !== true ||
    baseline.gameId !== identity.gameId ||
    baseline.routeId !== registration.target.routeId ||
    baseline.sha === identity.sourceSha ||
    (await digest(registration)) !== identity.registrationSha256 ||
    (await digest(baseline)) !== identity.baselineSha256
  )
    throw new Error('Multipart operator admission mismatched');
  const provider = new CloudflareWorkerProvider(
    ctx.cloudflareReadToken,
    registration.target,
    ctx.cloudflareFetch,
  );
  const guard = async () => {
    const current = loadRegistrations(ctx.config)?.find((r) => r.gameId === identity.gameId);
    if (
      !current ||
      (await digest(current)) !== identity.registrationSha256 ||
      (await digest(baselineSchema.parse(ctx.approvedBaseline))) !== identity.baselineSha256 ||
      (await ctx.verifyAdmission(
        Object.freeze({ ...identity }),
        structuredClone(registration.target),
        Object.freeze({ ...baseline }),
      )) !== true ||
      !(await provider.verifyCurrentDeployment(baseline)) ||
      (await provider.publicAssetHash(registration.proofPath)) !== baseline.proofSha256
    )
      throw new Error('Multipart verified admission or provider baseline drift');
  };
  await guard();
  const result = ctx.ledger.claim(identity);
  if (result.status !== 'CLAIMED') return result;
  const claim = result.claim;
  const assertClaim = async () => {
    ctx.ledger.assertClaim(claim);
  };
  const evidence = await stageMultipartStep({
    attemptId: identity.attemptId,
    policy: {
      repo: `progamestore-online/${identity.gameId}`,
      repoId: identity.repoId,
      workflowPath: registration.buildWorkflowPath,
      buildWorkflowBlobSha: registration.buildWorkflowBlobSha,
      buildJobName: registration.buildJobName,
      buildRequiredSteps: registration.buildRequiredSteps,
      mainModule: `modules/${registration.target.mainModule}`,
      allowGitHubArtifactStoragePool: true,
    },
    request: {
      sourceSha: identity.sourceSha,
      runId: identity.runId,
      indexArtifactId: identity.indexArtifactId,
      indexArtifactDigest: identity.indexArtifactDigest,
    },
    backend: ctx.backend,
    appReadToken: ctx.githubReadToken,
    fetcher: ctx.githubFetch,
    step: claim.step,
    checkpoints: ctx.ledger.evidence(claim),
    assertClaim,
  });
  await assertClaim();
  await guard();
  await assertClaim();
  return ctx.ledger.commit(claim, evidence);
}
