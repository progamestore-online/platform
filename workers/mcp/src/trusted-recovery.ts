import { z } from 'zod';
import { VerifiedArtifactStore } from './artifact-store.js';
import { githubToken } from './github-app.js';
import { R2ArtifactStoreBackend } from './r2-artifact-store.js';
import { recoveryPublicationIsolated } from './recovery-maintenance.js';
import { extractArtifact } from './trusted-artifact.js';
import {
  loadRegistration,
  type PublisherConfig,
  verifyCompletedBuild,
} from './trusted-publisher.js';
import {
  CloudflareWorkerProvider,
  type ReleaseReceipt,
  type ReleaseState,
} from './trusted-release.js';

const gameIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const gateName = 'PGS_TRUSTED_PILOT_ENABLED';
const maxAge = 5 * 60_000;
const attestationSchema = z.strictObject({
  gameId: gameIdSchema,
  releaseRunId: id,
  value: z.literal('false'),
  observedAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
});
const historyItem = z.strictObject({ id: uuid, createdOn: z.string().datetime({ offset: true }) });
const historyList = z
  .array(historyItem)
  .min(1)
  .max(100)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length);
const historicalReceiptSchema = z.strictObject({
  sha,
  deploymentId: uuid,
  deployedAt: z.string().datetime({ offset: true }),
  source: z.literal('automatic'),
  evidence: z.strictObject({
    versionId: uuid,
    routeId: z.string().regex(/^[a-f0-9]{32}$/),
    artifactId: id,
    runId: id,
    artifactDigest: digest,
    proofPath: z.string(),
    proofSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
});
const repeatSchema = z.strictObject({
  currentMainSha: sha,
  reviewedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
});
const recoverySchema = z.strictObject({
  gameId: gameIdSchema,
  failedSha: sha,
  failedJobWorkflowSha: sha,
  releaseRunId: id,
  buildRunId: id,
  artifactId: id,
  artifactDigest: digest,
  baseline: z.strictObject({
    sourceSha: sha,
    versionId: uuid,
    deploymentId: uuid,
    routeId: z.string().regex(/^[a-f0-9]{32}$/),
    proofSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    versions: historyList.optional(),
    deployments: historyList.optional(),
  }),
  gateAttestation: attestationSchema.optional(),
  repeat: repeatSchema.optional(),
});
type RecoveryPolicy = z.infer<typeof recoverySchema>;
export interface TrustedRecoveryConfig extends PublisherConfig {
  /** Independently reviewed operator config for exactly one unpublished attempt. */
  TRUSTED_PUBLISHER_RECOVERY?: string;
}
export interface RecoveryEvidence {
  gameId: string;
  ownerId: string;
  failedSha: string;
  attemptId: string;
  releaseRunId: number;
  buildRunId: number;
  artifactId: number;
  artifactDigest: string;
  baseline: RecoveryPolicy['baseline'];
  maintenanceGameId?: string;
  gate: { source: 'app' | 'operator-attested'; updatedAt: string; observedAt?: string };
  repeat?: z.infer<typeof repeatSchema> & { priorReceipt: ReleaseReceipt };
}
export interface RecoveryRegistry {
  getRelease(id: string): Promise<ReleaseState | null>;
  abandonUnpublishedRelease(evidence: RecoveryEvidence, confirmationDigest: string): Promise<void>;
}
type Blocker =
  | 'PUBLISHER_NOT_DISABLED'
  | 'NOT_UNPUBLISHED_FAILED_ATTEMPT'
  | 'REPEAT_RECEIPT_UNVERIFIED'
  | 'GITHUB_APP_UNAVAILABLE'
  | 'FAILED_RUN_UNVERIFIED'
  | 'BUILD_UNVERIFIED'
  | 'ARTIFACT_UNVERIFIED'
  | 'GATE_UNVERIFIED'
  | 'BASELINE_UNVERIFIED'
  | 'HISTORY_UNVERIFIED'
  | 'STAGED_ARTIFACT_UNVERIFIED';
export async function recoveryEvidenceDigest(evidence: RecoveryEvidence): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(evidence))),
  );
  return `sha256:${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
export function recoveryPolicy(
  config: Pick<TrustedRecoveryConfig, 'TRUSTED_PUBLISHER_RECOVERY'>,
): RecoveryPolicy | null {
  try {
    const raw = config.TRUSTED_PUBLISHER_RECOVERY;
    if (!raw || raw.length > 8192) return null;
    const policy = recoverySchema.parse(JSON.parse(raw));
    const b = policy.baseline;
    if (
      Boolean(b.versions) !== Boolean(b.deployments) ||
      (policy.gameId !== 'jade-arena' && (!b.versions || !b.deployments)) ||
      (b.versions && !b.versions.some((v) => v.id === b.versionId)) ||
      (b.deployments && !b.deployments.some((v) => v.id === b.deploymentId))
    )
      return null;
    if (b.proofSha256 === null && (!b.versions || !b.deployments)) return null;
    if (policy.gateAttestation && policy.gateAttestation.gameId !== policy.gameId) return null;
    const r = policy.repeat;
    if (
      r &&
      (!b.versions ||
        !b.deployments ||
        b.proofSha256 === null ||
        r.currentMainSha === policy.failedSha ||
        r.currentMainSha === b.sourceSha ||
        Date.parse(r.expiresAt) <= Date.parse(r.reviewedAt) ||
        Date.parse(r.expiresAt) - Date.parse(r.reviewedAt) > maxAge)
    )
      return null;
    return policy;
  } catch {
    return null;
  }
}
export function repeatIsFresh(repeat: z.infer<typeof repeatSchema>, now: number): boolean {
  const reviewed = Date.parse(repeat.reviewedAt),
    expires = Date.parse(repeat.expiresAt);
  return (
    Number.isFinite(reviewed) &&
    Number.isFinite(expires) &&
    reviewed <= now &&
    now < expires &&
    expires - reviewed <= maxAge
  );
}
export function exactRecoveryReceipt(
  receipt: ReleaseReceipt | null | undefined,
  baseline: RecoveryPolicy['baseline'],
  proofPath?: string,
): receipt is ReleaseReceipt & { evidence: NonNullable<ReleaseReceipt['evidence']> } {
  const e = receipt?.evidence;
  return Boolean(
    receipt &&
      e &&
      historicalReceiptSchema.safeParse(receipt).success &&
      receipt.source === 'automatic' &&
      receipt.sha === baseline.sourceSha &&
      receipt.deploymentId === baseline.deploymentId &&
      Number.isFinite(Date.parse(receipt.deployedAt)) &&
      e.versionId === baseline.versionId &&
      e.routeId === baseline.routeId &&
      e.proofSha256 === baseline.proofSha256 &&
      /^[a-f0-9]{64}$/.test(e.proofSha256) &&
      typeof e.proofPath === 'string' &&
      /^[A-Za-z0-9_./-]{1,240}$/.test(e.proofPath) &&
      e.proofPath !== 'pgs-build-id.txt' &&
      e.proofPath.split('/').every((p) => p && p !== '.' && p !== '..') &&
      (!proofPath || e.proofPath === proofPath) &&
      id.safeParse(e.runId).success &&
      id.safeParse(e.artifactId).success &&
      digest.safeParse(e.artifactDigest).success,
  );
}
interface ReadJson {
  status: number;
  body: unknown;
}
async function readJson(
  fetcher: typeof fetch,
  url: string,
  token: string,
  github = false,
): Promise<ReadJson> {
  const response = await fetcher(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(github
        ? {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'progamestore-mcp',
          }
        : {}),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  // Bounded reads; no provider body or raw error may be returned to the owner.
  if (!response.body) throw new Error('Recovery read unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0,
    text = '';
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > 2 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('Recovery read unavailable');
    }
    text += decoder.decode(part.value, { stream: true });
  }
  text += decoder.decode();
  return { status: response.status, body: JSON.parse(text) };
}
const object = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
async function gateEvidence(
  fetcher: typeof fetch,
  repo: string,
  token: string,
  policy: RecoveryPolicy,
  finishedAt: number,
  now: number,
): Promise<RecoveryEvidence['gate'] | null> {
  const { status, body } = await readJson(
    fetcher,
    `https://api.github.com/repos/${repo}/actions/variables/${gateName}`,
    token,
    true,
  );
  const data = object(body);
  if (
    status === 200 &&
    data?.name === gateName &&
    data.value === 'false' &&
    typeof data.updated_at === 'string' &&
    Number.isFinite(Date.parse(data.updated_at)) &&
    Date.parse(data.updated_at) <= now
  )
    return { source: 'app', updatedAt: data.updated_at };
  // Current installation tokens have contents/actions/metadata read, not Variables.
  // Only explicit integration permission denial can use the separately reviewed,
  // short-lived operator attestation. 404/network/rate-limit/other errors fail closed.
  const a = policy.gateAttestation;
  if (
    status !== 403 ||
    data?.message !== 'Resource not accessible by integration' ||
    !a ||
    a.releaseRunId !== policy.releaseRunId
  )
    return null;
  const observed = Date.parse(a.observedAt),
    updated = Date.parse(a.updatedAt);
  if (
    !Number.isFinite(observed) ||
    !Number.isFinite(updated) ||
    observed > now ||
    now - observed > maxAge ||
    observed < finishedAt ||
    updated > observed
  )
    return null;
  return { source: 'operator-attested', observedAt: a.observedAt, updatedAt: a.updatedAt };
}
/** Require complete page 1 and explicit empty page 2, never assume default list is complete. */
async function exactHistory(
  fetcher: typeof fetch,
  base: string,
  token: string,
  kind: 'versions' | 'deployments',
  expectedId: string,
  expectedHistory?: z.infer<typeof historyList>,
  startedAt?: number,
): Promise<boolean> {
  const count = expectedHistory?.length ?? 1;
  if (
    expectedHistory &&
    (!Number.isFinite(startedAt) ||
      expectedHistory.some((item) => Date.parse(item.createdOn) >= startedAt!))
  )
    return false;
  for (const page of [1, 2]) {
    const result = await readJson(
      fetcher,
      `${base}/${kind}?page=${page}&per_page=100${kind === 'versions' ? '&deployable=false' : ''}`,
      token,
    );
    const data = object(result.body),
      value = object(data?.result),
      meta = object(data?.result_info);
    const list = value?.[kind === 'versions' ? 'items' : 'deployments'];
    if (
      result.status !== 200 ||
      data?.success !== true ||
      !Array.isArray(list) ||
      list.length !== (page === 1 ? count : 0)
    )
      return false;
    if (data?.result_info !== undefined && !meta) return false;
    if (
      meta &&
      ((meta.page !== undefined && meta.page !== page) ||
        (meta.count !== undefined && meta.count !== list.length) ||
        (meta.total_count !== undefined && meta.total_count !== count) ||
        (meta.total_pages !== undefined && meta.total_pages !== 1) ||
        ('cursor' in meta && meta.cursor))
    )
      return false;
    if (page === 1) {
      if (object(list[0])?.id !== expectedId) return false;
      if (expectedHistory) {
        const actual = list.map((item) => {
          const row = object(item);
          return {
            id: row?.id,
            createdOn: kind === 'versions' ? object(row?.metadata)?.created_on : row?.created_on,
          };
        });
        if (
          new Set(actual.map((item) => item.id)).size !== count ||
          actual.some(
            (item) =>
              typeof item.id !== 'string' ||
              typeof item.createdOn !== 'string' ||
              !Number.isFinite(Date.parse(item.createdOn)) ||
              Date.parse(item.createdOn) >= startedAt! ||
              !expectedHistory.some(
                (expected) => expected.id === item.id && expected.createdOn === item.createdOn,
              ),
          )
        )
          return false;
      }
    }
    // Complete provider pagination metadata proves single-page history. Older
    // APIs omit it, so insist on an explicit empty second page in that case.
    if (
      page === 1 &&
      meta?.page === 1 &&
      meta.count === count &&
      meta.total_count === count &&
      meta.total_pages === 1
    )
      return true;
  }
  return true;
}

/** Read-only owner status. No release fence, provider write, R2 mutation or audit mutation. */
export async function inspectTrustedRecovery(
  config: TrustedRecoveryConfig,
  registry: RecoveryRegistry,
  userId: string,
  requestedGameId: string,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
) {
  const registration = loadRegistration(config, requestedGameId);
  const policy = recoveryPolicy(config);
  const gameId = requestedGameId;
  if (
    !gameIdSchema.safeParse(gameId).success ||
    !registration ||
    !policy ||
    policy.gameId !== gameId ||
    policy.baseline.routeId !== registration.target.routeId ||
    policy.baseline.sourceSha === policy.failedSha ||
    policy.baseline.versionId === policy.baseline.deploymentId
  )
    throw new Error('Game recovery is not configured');
  const target = await registry.getRelease(gameId);
  if (
    !target ||
    target.ownerId !== userId ||
    target.repoId !== registration.repoId ||
    target.repo !== `progamestore-online/${gameId}`
  )
    throw new Error('Game ownership required');
  const state = {
    gameId,
    phase: target.phase,
    failedSha: target.artifactSha,
    attemptId: target.attemptId ?? null,
    pendingEvidence: target.pendingEvidence ?? null,
    leaseExpiresAt: target.leaseExpiresAt ?? null,
  };
  const blocked = (blocker: Blocker) => ({
    status: 'BLOCKED' as const,
    ...state,
    blockers: [blocker],
  });
  if (!recoveryPublicationIsolated(config, gameId)) return blocked('PUBLISHER_NOT_DISABLED');
  const maintenanceGameId = config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID;
  if (
    target.phase !== 'RECOVERY_REQUIRED' ||
    target.artifactSha !== policy.failedSha ||
    !uuid.safeParse(target.attemptId).success ||
    target.pendingEvidence ||
    target.leaseExpiresAt !== null ||
    target.error !== 'Provider reconciliation required' ||
    target.receipt ||
    Boolean(target.hasPriorReceipt) !== Boolean(policy.repeat)
  )
    return blocked('NOT_UNPUBLISHED_FAILED_ATTEMPT');
  const repeat = policy.repeat;
  const priorReceipt = target.recoveryPredecessor;
  if (
    repeat &&
    (!repeatIsFresh(repeat, now) ||
      !exactRecoveryReceipt(priorReceipt, policy.baseline, registration.proofPath))
  )
    return blocked('REPEAT_RECEIPT_UNVERIFIED');
  const reviewedMain = repeat?.currentMainSha ?? policy.failedSha;
  let stage: Blocker = 'GITHUB_APP_UNAVAILABLE';
  try {
    if (
      !config.GITHUB_APP_ID ||
      !config.GITHUB_APP_INSTALLATION_ID ||
      !config.GITHUB_APP_PRIVATE_KEY ||
      !config.TRUSTED_PUBLISHER_CF_TOKEN ||
      !config.TRUSTED_PUBLISHER_ARTIFACTS
    )
      return blocked(stage);
    const token = await githubToken(config, gameId, fetcher, now, 'read');
    if (!token) return blocked(stage);
    const repo = target.repo;
    const gh = async (path: string) => {
      const response = await readJson(
        fetcher,
        `https://api.github.com/repos/${repo}${path}`,
        token,
        true,
      );
      if (response.status !== 200) throw new Error('Recovery read unavailable');
      return object(response.body);
    };
    const descendant = async (base: string, next: string): Promise<boolean> => {
      const c = await gh(`/compare/${base}...${next}?per_page=1`);
      return (
        c?.status === 'ahead' &&
        Number.isSafeInteger(c.ahead_by) &&
        Number(c.ahead_by) > 0 &&
        c.behind_by === 0 &&
        object(c.base_commit)?.sha === base &&
        object(c.merge_base_commit)?.sha === base
      );
    };
    const current = async () =>
      (await gh('/commits/main'))?.sha === reviewedMain &&
      (!repeat ||
        ((await descendant(policy.baseline.sourceSha, policy.failedSha)) &&
          (await descendant(policy.failedSha, reviewedMain)) &&
          (await gh('/commits/main'))?.sha === reviewedMain));
    stage = 'FAILED_RUN_UNVERIFIED';
    const failed = await gh(`/actions/runs/${policy.releaseRunId}`);
    const ref = `progamestore-online/platform/.github/workflows/pgs-trusted-release.yml@${policy.failedJobWorkflowSha}`;
    const finishedAt = Date.parse(typeof failed?.updated_at === 'string' ? failed.updated_at : '');
    const startedAt = Date.parse(
      typeof failed?.run_started_at === 'string' ? failed.run_started_at : '',
    );
    if (
      failed?.id !== policy.releaseRunId ||
      failed.path !== registration.releaseWorkflowPath ||
      failed.event !== 'workflow_run' ||
      failed.status !== 'completed' ||
      failed.conclusion !== 'failure' ||
      failed.head_sha !== policy.failedSha ||
      failed.head_branch !== 'main' ||
      object(failed.repository)?.id !== registration.repoId ||
      object(failed.head_repository)?.id !== registration.repoId ||
      !Array.isArray(failed.referenced_workflows) ||
      failed.referenced_workflows.length !== 1 ||
      object(failed.referenced_workflows[0])?.path !== ref ||
      object(failed.referenced_workflows[0])?.sha !== policy.failedJobWorkflowSha ||
      !Number.isFinite(finishedAt) ||
      (policy.baseline.versions && (!Number.isFinite(startedAt) || startedAt > finishedAt)) ||
      finishedAt > now ||
      (repeat &&
        (Date.parse(repeat.reviewedAt) < finishedAt ||
          !priorReceipt ||
          Date.parse(priorReceipt.deployedAt) >= startedAt)) ||
      !(await current())
    )
      return blocked(stage);
    stage = 'BUILD_UNVERIFIED';
    const build = await gh(`/actions/runs/${policy.buildRunId}`);
    if (
      build?.id !== policy.buildRunId ||
      build.path !== registration.buildWorkflowPath ||
      build.event !== 'push' ||
      build.status !== 'completed' ||
      build.conclusion !== 'success' ||
      build.head_sha !== policy.failedSha ||
      build.head_branch !== 'main' ||
      object(build.repository)?.id !== registration.repoId ||
      object(build.head_repository)?.id !== registration.repoId ||
      !(await verifyCompletedBuild(
        repo,
        token,
        {
          gameId,
          sourceSha: policy.failedSha,
          buildRunId: policy.buildRunId,
          artifactId: policy.artifactId,
          artifactDigest: policy.artifactDigest,
        },
        registration,
        fetcher,
      ))
    )
      return blocked(stage);
    stage = 'ARTIFACT_UNVERIFIED';
    const artifacts = await gh(`/actions/runs/${policy.buildRunId}/artifacts?per_page=100`);
    const matches = Array.isArray(artifacts?.artifacts)
      ? artifacts.artifacts.filter((a) => object(a)?.name === registration.artifactName)
      : [];
    const a = object(matches[0]),
      run = object(a?.workflow_run);
    if (
      !Array.isArray(artifacts?.artifacts) ||
      artifacts.artifacts.length !== artifacts.total_count ||
      artifacts.artifacts.length > 100 ||
      matches.length !== 1 ||
      a?.id !== policy.artifactId ||
      a.expired !== false ||
      a.digest !== policy.artifactDigest ||
      typeof a.size_in_bytes !== 'number' ||
      a.size_in_bytes <= 0 ||
      a.size_in_bytes > 4 * 1024 * 1024 ||
      run?.id !== policy.buildRunId ||
      run.repository_id !== registration.repoId ||
      run.head_repository_id !== registration.repoId ||
      run.head_branch !== 'main' ||
      run.head_sha !== policy.failedSha
    )
      return blocked(stage);
    stage = 'GATE_UNVERIFIED';
    const gate = await gateEvidence(fetcher, repo, token, policy, finishedAt, now);
    if (!gate) return blocked(stage);
    stage = 'BASELINE_UNVERIFIED';
    const provider = new CloudflareWorkerProvider(
      config.TRUSTED_PUBLISHER_CF_TOKEN,
      registration.target,
      fetcher,
    );
    if (
      !(await provider.verifyCurrentDeployment({
        versionId: policy.baseline.versionId,
        deploymentId: policy.baseline.deploymentId,
        routeId: policy.baseline.routeId,
        sha: policy.baseline.sourceSha,
      })) ||
      (await provider.publicAssetHash(registration.proofPath)) !== policy.baseline.proofSha256
    )
      return blocked(stage);
    stage = 'HISTORY_UNVERIFIED';
    const base = `https://api.cloudflare.com/client/v4/accounts/${registration.target.accountId}/workers/scripts/${registration.target.workerName}`;
    if (
      !(await exactHistory(
        fetcher,
        base,
        config.TRUSTED_PUBLISHER_CF_TOKEN,
        'versions',
        policy.baseline.versionId,
        policy.baseline.versions,
        startedAt,
      )) ||
      !(await exactHistory(
        fetcher,
        base,
        config.TRUSTED_PUBLISHER_CF_TOKEN,
        'deployments',
        policy.baseline.deploymentId,
        policy.baseline.deployments,
        startedAt,
      ))
    )
      return blocked(stage);
    stage = 'STAGED_ARTIFACT_UNVERIFIED';
    const staged = await new VerifiedArtifactStore(
      new R2ArtifactStoreBackend(config.TRUSTED_PUBLISHER_ARTIFACTS),
    ).load(target.attemptId!, policy.artifactDigest);
    if (staged.archive.byteLength !== a.size_in_bytes) return blocked(stage);
    const files = await extractArtifact(
      new Uint8Array(staged.archive).buffer,
      { repo, repoId: registration.repoId, workflowPath: registration.buildWorkflowPath },
      12 * 1024 * 1024,
    );
    const marker = files.get('assets/pgs-build-id.txt'),
      text = marker ? new TextDecoder().decode(marker) : '';
    if (text !== policy.failedSha && text !== `${policy.failedSha}\n`) return blocked(stage);
    // Re-read the exact baseline at the end, before producing the challenge.
    stage = 'BASELINE_UNVERIFIED';
    if (
      !(await provider.verifyCurrentDeployment({
        versionId: policy.baseline.versionId,
        deploymentId: policy.baseline.deploymentId,
        routeId: policy.baseline.routeId,
        sha: policy.baseline.sourceSha,
      })) ||
      (await provider.publicAssetHash(registration.proofPath)) !== policy.baseline.proofSha256
    )
      return blocked(stage);
    stage = 'HISTORY_UNVERIFIED';
    if (
      !(await exactHistory(
        fetcher,
        base,
        config.TRUSTED_PUBLISHER_CF_TOKEN,
        'versions',
        policy.baseline.versionId,
        policy.baseline.versions,
        startedAt,
      )) ||
      !(await exactHistory(
        fetcher,
        base,
        config.TRUSTED_PUBLISHER_CF_TOKEN,
        'deployments',
        policy.baseline.deploymentId,
        policy.baseline.deployments,
        startedAt,
      ))
    )
      return blocked(stage);
    stage = 'FAILED_RUN_UNVERIFIED';
    if (!(await current())) return blocked(stage);
    stage = 'GATE_UNVERIFIED';
    const lastGate = await gateEvidence(
      fetcher,
      repo,
      token,
      policy,
      finishedAt,
      Math.max(now, Date.now()),
    );
    if (!lastGate || JSON.stringify(lastGate) !== JSON.stringify(gate)) return blocked(stage);
    if (
      gate.source === 'operator-attested' &&
      (!gate.observedAt || Math.max(now, Date.now()) - Date.parse(gate.observedAt) > maxAge)
    )
      return blocked('GATE_UNVERIFIED');
    if (
      repeat &&
      (!repeatIsFresh(repeat, Math.max(now, Date.now())) ||
        JSON.stringify((await registry.getRelease(gameId))?.recoveryPredecessor) !==
          JSON.stringify(priorReceipt))
    )
      return blocked('REPEAT_RECEIPT_UNVERIFIED');
    if (
      !recoveryPublicationIsolated(config, gameId) ||
      config.TRUSTED_PUBLISHER_RECOVERY_GAME_ID !== maintenanceGameId
    )
      return blocked('PUBLISHER_NOT_DISABLED');
    const evidence: RecoveryEvidence = {
      gameId,
      ownerId: userId,
      failedSha: policy.failedSha,
      attemptId: target.attemptId!,
      releaseRunId: policy.releaseRunId,
      buildRunId: policy.buildRunId,
      artifactId: policy.artifactId,
      artifactDigest: policy.artifactDigest,
      baseline: policy.baseline,
      ...(maintenanceGameId === gameId ? { maintenanceGameId: gameId } : {}),
      gate,
      ...(repeat && priorReceipt ? { repeat: { ...repeat, priorReceipt } } : {}),
    };
    return {
      status: 'READY_FOR_CONFIRMATION' as const,
      ...state,
      evidence,
      confirmationDigest: await recoveryEvidenceDigest(evidence),
    };
  } catch {
    return blocked(stage);
  }
}

/** Exact owner-confirmed CAS only; external state is freshly verified before the registry transaction. */
export async function confirmTrustedRecovery(
  config: TrustedRecoveryConfig,
  registry: RecoveryRegistry,
  userId: string,
  requestedGameId: string,
  confirmationDigest: string,
  confirm: boolean,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
) {
  if (
    config.MCP_READ_ONLY === '1' ||
    !confirm ||
    !digest.safeParse(confirmationDigest).success ||
    !recoveryPublicationIsolated(config, requestedGameId)
  )
    throw new Error('Explicit recovery confirmation and isolated publisher required');
  const status = await inspectTrustedRecovery(
    config,
    registry,
    userId,
    requestedGameId,
    fetcher,
    now,
  );
  if (
    status.status !== 'READY_FOR_CONFIRMATION' ||
    status.confirmationDigest !== confirmationDigest
  )
    throw new Error('Recovery evidence changed or is incomplete');
  // In production, take age again after the readback (tests inject now).
  if (
    status.evidence.gate.source === 'operator-attested' &&
    (!status.evidence.gate.observedAt ||
      Math.max(now, Date.now()) - Date.parse(status.evidence.gate.observedAt) > maxAge)
  )
    throw new Error('Recovery gate attestation expired');
  if (status.evidence.repeat && !repeatIsFresh(status.evidence.repeat, Math.max(now, Date.now())))
    throw new Error('Recovery review expired');
  try {
    await registry.abandonUnpublishedRelease(status.evidence, confirmationDigest);
  } catch {
    throw new Error('Recovery state changed; no abandonment confirmed');
  }
  return {
    status: 'ABANDONED_UNPUBLISHED_ATTEMPT',
    gameId: requestedGameId,
    failedSha: status.failedSha,
    attemptId: status.attemptId,
    confirmationDigest,
    requiresNewSource: true,
  };
}
