import { z } from 'zod';
import { parseArtifactManifest } from './artifact-manifest.js';
import { VerifiedArtifactStore } from './artifact-store.js';
import { type GitHubCredentialEnv, githubToken } from './github-app.js';
import { ProviderPublishError } from './provider-publish-error.js';
import { R2ArtifactStoreBackend } from './r2-artifact-store.js';
import {
  type RecoveryMaintenanceConfig,
  recoveryMaintenancePaused,
} from './recovery-maintenance.js';
import {
  artifactBlobHostPattern,
  extractArtifact,
  fetchTrustedArtifact,
} from './trusted-artifact.js';
import { verifyReleaseInvocation } from './trusted-oidc.js';
import {
  CloudflareWorkerProvider,
  PublicAssetReadError,
  type ReadbackTiming,
  type RegisteredTarget,
  type ReleaseEvidence,
  type ReleaseReceipt,
  type ReleaseStore,
} from './trusted-release.js';

/** Deliberately conservative pilot limits: the existing R2 archive encoding and
 * ZIP extraction may temporarily hold multiple copies. Increase only after a
 * representative worker memory profile; larger artifacts must fail before upload. */
const maxArchive = 4 * 1024 * 1024;
const maxExpanded = 12 * 1024 * 1024;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const gameId = z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
const workflowPath = z.string().regex(/^\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml$/);
const path = z
  .string()
  .regex(/^[A-Za-z0-9_./-]{1,240}$/)
  .refine((p) => p.split('/').every((part) => part && part !== '.' && part !== '..'));
const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const workerName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const binding = z.discriminatedUnion('type', [
  z.strictObject({ name, type: z.literal('kv_namespace'), namespace_id: cfId }),
  z.strictObject({
    name,
    type: z.literal('durable_object_namespace'),
    class_name: name,
    script_name: workerName,
    namespace_id: cfId,
  }),
  z.strictObject({
    name,
    type: z.literal('service'),
    service: workerName,
    environment: z.string().min(1).max(128),
    entrypoint: name.optional(),
  }),
  z.strictObject({ name, type: z.literal('assets') }),
  z.strictObject({ name, type: z.literal('secret_text') }),
]);
const targetSchema = z.strictObject({
  accountId: cfId,
  workerName,
  zoneId: cfId,
  routeId: cfId,
  routePattern: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]\.progamestore\.online\/\*$/),
  bindings: z.array(name).min(1).max(32),
  bindingResources: z.array(binding).min(1).max(32),
  mainModule: path,
  compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  compatibilityFlags: z.array(z.string().min(1).max(128)).max(32),
  assetConfig: z.strictObject({
    html_handling: z.enum([
      'auto-trailing-slash',
      'force-trailing-slash',
      'drop-trailing-slash',
      'none',
    ]),
    not_found_handling: z.enum(['none', '404-page', 'single-page-application']),
    run_worker_first: z.union([z.boolean(), z.array(z.string().min(1).max(240)).max(100)]),
  }),
});
const registrationSchema = z.strictObject({
  gameId,
  repoId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  repoOwnerId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  oidcSubjectMode: z.enum(['immutable', 'legacy']),
  audience: z.string().min(1).max(240),
  jobWorkflowRef: z.string().min(1).max(300),
  jobWorkflowSha: sha,
  releaseWorkflowPath: workflowPath,
  buildWorkflowPath: workflowPath,
  buildWorkflowBlobSha: sha,
  buildJobName: z.string().min(1).max(150),
  buildRequiredSteps: z.array(z.string().min(1).max(150)).min(2).max(20),
  artifactName: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  artifactRedirectHosts: z
    .array(z.string().max(100).regex(artifactBlobHostPattern))
    .max(8)
    .refine((hosts) => new Set(hosts).size === hosts.length)
    .optional(),
  allowGitHubArtifactStoragePool: z.boolean().optional(),
  proofPath: path.refine((p) => p !== 'pgs-build-id.txt'),
  target: targetSchema,
});
export type Registration = z.infer<typeof registrationSchema>;
const requestSchema = z.strictObject({
  gameId,
  sourceSha: sha,
  buildRunId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  artifactId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  artifactDigest: digest,
});

interface PublisherRegistry extends ReleaseStore {
  assertReleaseAttempt(gameId: string, sha: string, attemptId: string): Promise<void>;
  recordReleaseVersion(
    gameId: string,
    sha: string,
    attemptId: string,
    evidence: ReleaseEvidence,
  ): Promise<void>;
  reconcileRelease(
    gameId: string,
    sha: string,
    attemptId: string,
    receipt: ReleaseReceipt,
  ): Promise<void>;
}
// Cloudflare text/secret bindings have a 5 KiB per-binding limit. The
// original name remains shard one; explicit numbered shards are consecutive.
export const registrationBindings = [
  'TRUSTED_PUBLISHER_REGISTRATIONS',
  'TRUSTED_PUBLISHER_REGISTRATIONS_2',
  'TRUSTED_PUBLISHER_REGISTRATIONS_3',
  'TRUSTED_PUBLISHER_REGISTRATIONS_4',
  'TRUSTED_PUBLISHER_REGISTRATIONS_5',
  'TRUSTED_PUBLISHER_REGISTRATIONS_6',
  'TRUSTED_PUBLISHER_REGISTRATIONS_7',
  'TRUSTED_PUBLISHER_REGISTRATIONS_8',
  'TRUSTED_PUBLISHER_REGISTRATIONS_9',
  'TRUSTED_PUBLISHER_REGISTRATIONS_10',
  'TRUSTED_PUBLISHER_REGISTRATIONS_11',
  'TRUSTED_PUBLISHER_REGISTRATIONS_12',
  'TRUSTED_PUBLISHER_REGISTRATIONS_13',
  'TRUSTED_PUBLISHER_REGISTRATIONS_14',
  'TRUSTED_PUBLISHER_REGISTRATIONS_15',
  'TRUSTED_PUBLISHER_REGISTRATIONS_16',
] as const;
export type TrustedRegistrationConfig = Partial<
  Record<(typeof registrationBindings)[number], string>
>;
const maxRegistrationBindingBytes = 5120;
const maxRegistrations = 100;

export interface PublisherConfig
  extends GitHubCredentialEnv,
    TrustedRegistrationConfig,
    RecoveryMaintenanceConfig {
  MCP_READ_ONLY?: string;
  TRUSTED_PUBLISHER_CF_TOKEN?: string;
  TRUSTED_PUBLISHER_ARTIFACTS?: R2Bucket;
}
const json = (status: number, body: unknown) =>
  Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });

/** Registration is platform-operator configuration, not a repo file or HTTP request field. */
export function loadRegistrations(config: TrustedRegistrationConfig): Registration[] | null {
  try {
    const recognized = new Set<string>(registrationBindings);
    if (
      Object.keys(config).some(
        (name) => name.startsWith('TRUSTED_PUBLISHER_REGISTRATIONS_') && !recognized.has(name),
      )
    )
      return null;
    const registrations: Registration[] = [];
    let missing = false;
    for (const name of registrationBindings) {
      const raw = config[name];
      if (raw === undefined) {
        missing = true;
        continue;
      }
      // A missing base/intermediate shard must never silently hide a
      // registration or authorize legacy fallback. Count UTF-8 bytes.
      if (
        missing ||
        typeof raw !== 'string' ||
        !raw ||
        new TextEncoder().encode(raw).byteLength > maxRegistrationBindingBytes
      )
        return null;
      registrations.push(
        ...z.array(registrationSchema).min(1).max(maxRegistrations).parse(JSON.parse(raw)),
      );
      if (registrations.length > maxRegistrations) return null;
    }
    const ids = new Set<string>(),
      repoIds = new Set<number>(),
      routes = new Set<string>(),
      routeIds = new Set<string>(),
      workers = new Set<string>(),
      localNamespaces = new Set<string>();
    for (const entry of registrations) {
      const t = entry.target;
      const workerKey = `${t.accountId}/${t.workerName}`;
      const routeKey = `${t.zoneId}/${t.routeId}`;
      const namespaceKeys = t.bindingResources.flatMap((b) =>
        b.type === 'durable_object_namespace' && b.script_name === t.workerName
          ? [`${t.accountId}/${b.namespace_id}`]
          : [],
      );
      if (
        ids.has(entry.gameId) ||
        repoIds.has(entry.repoId) ||
        routes.has(t.routePattern) ||
        routeIds.has(routeKey) ||
        workers.has(workerKey) ||
        namespaceKeys.some((key) => localNamespaces.has(key)) ||
        t.routePattern !== `${entry.gameId}.progamestore.online/*` ||
        entry.releaseWorkflowPath === entry.buildWorkflowPath ||
        !entry.jobWorkflowRef.endsWith(`@${entry.jobWorkflowSha}`) ||
        t.bindingResources.filter((b) => b.type === 'assets').length !== 1
      )
        return null;
      ids.add(entry.gameId);
      repoIds.add(entry.repoId);
      routes.add(t.routePattern);
      routeIds.add(routeKey);
      workers.add(workerKey);
      for (const key of namespaceKeys) localNamespaces.add(key);
    }
    return registrations;
  } catch {
    return null;
  }
}

export function loadRegistration(config: PublisherConfig, id: string): Registration | null {
  return loadRegistrations(config)?.find((entry) => entry.gameId === id) ?? null;
}

interface GitHubRead {
  sha?: string;
  ahead_by?: number;
  behind_by?: number;
  base_commit?: { sha?: string };
  merge_base_commit?: { sha?: string };
  id?: number;
  type?: string;
  path?: string;
  status?: string;
  event?: string;
  head_sha?: string;
  head_branch?: string;
  repository?: { id?: number };
  head_repository?: { id?: number };
  total_count?: number;
  jobs?: Array<{
    name?: string;
    run_id?: number;
    head_sha?: string;
    status?: string;
    conclusion?: string;
    steps?: Array<{ name?: string; status?: string; conclusion?: string }>;
  }>;
}
async function releaseRead(
  repo: string,
  token: string,
  suffix: string,
  fetcher: typeof fetch,
): Promise<GitHubRead> {
  const res = await fetcher(`https://api.github.com/repos/${repo}${suffix}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'progamestore-mcp',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('GitHub release invocation unavailable');
  return res.json() as Promise<GitHubRead>;
}

async function currentMain(repo: string, token: string, expected: string, fetcher: typeof fetch) {
  const head = await releaseRead(repo, token, '/commits/main', fetcher);
  if (head.sha !== expected) throw new Error('Source is not current main');
}

/** A successful overall run alone is not proof that the reviewed build and test
 * steps ran. Authenticate the source workflow blob and required job/step results. */
export async function verifyCompletedBuild(
  repo: string,
  token: string,
  request: z.infer<typeof requestSchema>,
  registration: Pick<
    Registration,
    'buildWorkflowPath' | 'buildWorkflowBlobSha' | 'buildJobName' | 'buildRequiredSteps'
  >,
  fetcher: typeof fetch,
): Promise<boolean> {
  const file = await releaseRead(
    repo,
    token,
    `/contents/${registration.buildWorkflowPath}?ref=${request.sourceSha}`,
    fetcher,
  );
  if (
    file.type !== 'file' ||
    file.path !== registration.buildWorkflowPath ||
    file.sha !== registration.buildWorkflowBlobSha
  )
    return false;
  const result = await releaseRead(
    repo,
    token,
    `/actions/runs/${request.buildRunId}/jobs?per_page=100`,
    fetcher,
  );
  if (
    !Array.isArray(result.jobs) ||
    result.jobs.length !== result.total_count ||
    result.jobs.length > 100 ||
    new Set(registration.buildRequiredSteps).size !== registration.buildRequiredSteps.length
  )
    return false;
  const jobs = result.jobs.filter((job) => job.name === registration.buildJobName);
  if (jobs.length !== 1) return false;
  const job = jobs[0];
  if (
    job.run_id !== request.buildRunId ||
    job.head_sha !== request.sourceSha ||
    job.status !== 'completed' ||
    job.conclusion !== 'success' ||
    !Array.isArray(job.steps)
  )
    return false;
  return registration.buildRequiredSteps.every((name) => {
    const steps = job.steps?.filter((step) => step.name === name) ?? [];
    return (
      steps.length === 1 && steps[0].status === 'completed' && steps[0].conclusion === 'success'
    );
  });
}

async function verifyPreviousReceipt(
  receipt: ReleaseReceipt,
  provider: CloudflareWorkerProvider,
  registration: Registration,
): Promise<boolean> {
  const e = receipt.evidence;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    !e ||
    receipt.source !== 'automatic' ||
    !sha.safeParse(receipt.sha).success ||
    !uuid.test(receipt.deploymentId) ||
    !uuid.test(e.versionId) ||
    receipt.deploymentId === e.versionId ||
    !Number.isFinite(Date.parse(receipt.deployedAt)) ||
    !Number.isSafeInteger(e.artifactId) ||
    e.artifactId < 1 ||
    !Number.isSafeInteger(e.runId) ||
    e.runId < 1 ||
    !digest.safeParse(e.artifactDigest).success ||
    e.routeId !== registration.target.routeId ||
    e.proofPath !== registration.proofPath ||
    !/^[a-f0-9]{64}$/.test(e.proofSha256)
  )
    return false;
  return (
    (await provider.verifyCurrentDeployment({
      versionId: e.versionId,
      deploymentId: receipt.deploymentId,
      routeId: e.routeId,
      sha: receipt.sha,
    })) && (await provider.publicAssetHash(e.proofPath)) === e.proofSha256
  );
}

async function verifyLiveReceipt(
  receipt: ReleaseReceipt,
  provider: CloudflareWorkerProvider,
  request: z.infer<typeof requestSchema>,
  registration: Registration,
): Promise<boolean> {
  return (
    receipt.sha === request.sourceSha &&
    receipt.evidence?.artifactId === request.artifactId &&
    receipt.evidence.runId === request.buildRunId &&
    receipt.evidence.artifactDigest === request.artifactDigest &&
    (await verifyPreviousReceipt(receipt, provider, registration))
  );
}

async function verifyDescendant(
  repo: string,
  token: string,
  prior: string,
  next: string,
  fetcher: typeof fetch,
): Promise<boolean> {
  if (!sha.safeParse(prior).success || !sha.safeParse(next).success || prior === next) return false;
  const comparison = await releaseRead(
    repo,
    token,
    `/compare/${prior}...${next}?per_page=1`,
    fetcher,
  );
  return (
    comparison.status === 'ahead' &&
    Number.isSafeInteger(comparison.ahead_by) &&
    (comparison.ahead_by ?? 0) > 0 &&
    comparison.behind_by === 0 &&
    comparison.base_commit?.sha === prior &&
    comparison.merge_base_commit?.sha === prior
  );
}

/** The real Worker route. No production fetches occur without all platform configuration,
 * independently verified releasing identity, authenticated build provenance and exact target.
 * The fetch parameter is injectable only by in-process tests, never by HTTP input. */
export async function handleTrustedPublisher(
  request: Request,
  config: PublisherConfig,
  registry: PublisherRegistry,
  fetcher: typeof fetch = fetch,
  readbackTiming?: ReadbackTiming,
): Promise<Response> {
  if (config.TRUSTED_PUBLISHER_ENABLED !== 'true' || config.MCP_READ_ONLY === '1')
    return json(503, { error: 'Trusted publisher is disabled' });
  // Never fall back to an installation-wide legacy GitHub token.
  if (
    !config.GITHUB_APP_ID ||
    !config.GITHUB_APP_INSTALLATION_ID ||
    !config.GITHUB_APP_PRIVATE_KEY ||
    !config.TRUSTED_PUBLISHER_CF_TOKEN ||
    !config.TRUSTED_PUBLISHER_ARTIFACTS ||
    !config.TRUSTED_PUBLISHER_REGISTRATIONS
  )
    return json(503, { error: 'Trusted publisher is not configured' });
  const pathname = new URL(request.url).pathname;
  if ((pathname !== '/release' && pathname !== '/release/status') || request.method !== 'POST')
    return json(405, { error: 'POST required' });
  const bearer = /^Bearer ([^\s]{1,16384})$/.exec(request.headers.get('authorization') ?? '');
  if (!bearer) return json(401, { error: 'Release authentication required' });
  let parsed: z.infer<typeof requestSchema>;
  try {
    parsed = requestSchema.parse(await request.json());
  } catch {
    return json(400, { error: 'Invalid release request' });
  }
  const registration = loadRegistration(config, parsed.gameId);
  if (!registration) return json(403, { error: 'Release target not registered' });
  // Pause only the explicitly maintained game; keep the existing fixed error
  // compatible with the pinned reusable release workflow's diagnostic allowlist.
  if (recoveryMaintenancePaused(config, parsed.gameId))
    return json(503, {
      error: 'Trusted publisher is disabled',
      reason: 'GAME_RECOVERY_MAINTENANCE',
    });
  const repo = `progamestore-online/${registration.gameId}`;
  const invocation = await verifyReleaseInvocation(bearer[1], {
    audience: registration.audience,
    repository: repo,
    repositoryId: String(registration.repoId),
    repositoryOwnerId: String(registration.repoOwnerId),
    subjectMode: registration.oidcSubjectMode,
    jobWorkflowRef: registration.jobWorkflowRef,
    jobWorkflowSha: registration.jobWorkflowSha,
    releaseWorkflowPath: registration.releaseWorkflowPath,
  });
  if (!invocation || invocation.runId === parsed.buildRunId)
    return json(403, { error: 'Release workflow identity rejected' });
  // Only signed, registered invocations receive fixed diagnostic stages. The
  // values below are source constants, never derived from exception text.
  let stage:
    | 'REGISTRY_READ'
    | 'GITHUB_APP'
    | 'RELEASE_RUN_METADATA'
    | 'CURRENT_MAIN'
    | 'STATUS_READBACK'
    | 'BUILD_METADATA'
    | 'ARTIFACT_DOWNLOAD'
    | 'ARTIFACT_EXTRACT'
    | 'ARTIFACT_MANIFEST'
    | 'RECEIPT_REPLAY'
    | 'PUBLIC_PROOF_PREFLIGHT'
    | 'FENCE_ACQUIRE'
    | 'RECOVERY_READBACK'
    | 'PUBLIC_PROOF_FENCED'
    | 'ARTIFACT_STORE'
    | 'FENCE_CHECK'
    | 'PROVIDER_PUBLISH'
    | 'RECEIPT_COMMIT' = 'REGISTRY_READ';
  const diagnostic = (error: unknown) => ({
    stage,
    ...(error instanceof PublicAssetReadError ? { detail: error.code } : {}),
    ...(error instanceof ProviderPublishError
      ? {
          providerStage: error.stage,
          ...(error.httpStatus === undefined ? {} : { providerHttpStatus: error.httpStatus }),
        }
      : {}),
  });
  try {
    const target = await registry.getRelease(parsed.gameId);
    if (
      !target ||
      target.gameId !== parsed.gameId ||
      target.repoId !== registration.repoId ||
      target.repo !== repo ||
      !target.ownerId
    )
      return json(403, { error: 'Release registration does not match game' });
    // A narrow App token independently authenticates the releasing run and predecessor.
    stage = 'GITHUB_APP';
    const token = await githubToken(config, parsed.gameId, fetcher, Date.now(), 'read');
    if (!token) return json(503, { error: 'Trusted GitHub App unavailable' });
    stage = 'RELEASE_RUN_METADATA';
    const callingRun = await releaseRead(repo, token, `/actions/runs/${invocation.runId}`, fetcher);
    if (
      callingRun.id !== invocation.runId ||
      callingRun.path !== registration.releaseWorkflowPath ||
      callingRun.event !== 'workflow_run' ||
      callingRun.status !== 'in_progress' ||
      callingRun.head_sha !== invocation.sha ||
      callingRun.head_branch !== 'main' ||
      callingRun.repository?.id !== registration.repoId ||
      callingRun.head_repository?.id !== registration.repoId
    )
      return json(403, { error: 'Release invocation rejected' });
    // SHA from the signed releasing invocation and the predecessor's build source
    // are independently verified; neither is substituted for the other.
    stage = 'CURRENT_MAIN';
    await currentMain(repo, token, parsed.sourceSha, fetcher);
    const provider = new CloudflareWorkerProvider(
      config.TRUSTED_PUBLISHER_CF_TOKEN,
      registration.target satisfies RegisteredTarget,
      fetcher,
      readbackTiming,
    );
    const statusOnly = pathname === '/release/status';
    stage = 'STATUS_READBACK';
    let previous: ReleaseReceipt | undefined;
    const recoveryFloor = target.restoredRecoveryFloorSha;
    if (target.phase === 'DEPLOYED') {
      if (
        !target.receipt ||
        target.artifactSha !== target.receipt.sha ||
        target.attemptId ||
        target.leaseExpiresAt ||
        target.pendingEvidence ||
        target.error
      )
        return json(409, { status: 'RECOVERY_REQUIRED' });
      // After an exact repeat abandonment, only the reviewed replacement main
      // or one of its verified descendants may become the next generation.
      if (
        recoveryFloor === null ||
        (recoveryFloor !== undefined &&
          (recoveryFloor === target.receipt.sha ||
            (recoveryFloor !== parsed.sourceSha &&
              !(await verifyDescendant(repo, token, recoveryFloor, parsed.sourceSha, fetcher)))))
      )
        return json(409, { status: 'RECOVERY_REQUIRED' });
      if (target.receipt.sha === parsed.sourceSha)
        return (await verifyLiveReceipt(target.receipt, provider, parsed, registration))
          ? json(200, { status: 'COMPLETED', receipt: target.receipt })
          : json(409, { status: 'RECOVERY_REQUIRED' });
      if (
        !(await verifyPreviousReceipt(target.receipt, provider, registration)) ||
        !(await verifyDescendant(repo, token, target.receipt.sha, parsed.sourceSha, fetcher))
      )
        return json(409, { status: 'RECOVERY_REQUIRED' });
      previous = target.receipt;
    } else if (statusOnly) {
      return json(200, { status: target.phase, sha: target.artifactSha });
    }
    stage = 'BUILD_METADATA';
    if (!(await verifyCompletedBuild(repo, token, parsed, registration, fetcher)))
      return json(403, { error: 'Reviewed build/test steps rejected' });
    const policy = {
      repo,
      repoId: registration.repoId,
      workflowPath: registration.buildWorkflowPath,
      artifactRedirectHosts: registration.artifactRedirectHosts,
      allowGitHubArtifactStoragePool: registration.allowGitHubArtifactStoragePool,
    };
    stage = 'ARTIFACT_DOWNLOAD';
    const artifact = await fetchTrustedArtifact(
      policy,
      {
        runId: parsed.buildRunId,
        sha: parsed.sourceSha,
        artifactName: registration.artifactName,
        artifactId: parsed.artifactId,
        expectedDigest: parsed.artifactDigest,
        maxBytes: maxArchive,
      },
      token,
      fetcher,
    );
    if (
      !artifact.ok ||
      artifact.artifactId !== parsed.artifactId ||
      artifact.digest !== parsed.artifactDigest
    )
      return json(403, { error: 'Completed build artifact rejected' });
    // Check the complete bounded ZIP and declared marker before acquiring any write fence.
    stage = 'ARTIFACT_EXTRACT';
    const files = await extractArtifact(new Uint8Array(artifact.bytes).buffer, policy, maxExpanded);
    stage = 'ARTIFACT_MANIFEST';
    const manifest = await parseArtifactManifest(files);
    const marker = manifest.assets.find((file) => file.path === 'pgs-build-id.txt');
    const markerText = marker ? new TextDecoder().decode(marker.bytes) : '';
    const proof = manifest.assets.find((file) => file.path === registration.proofPath);
    if (
      (markerText !== parsed.sourceSha && markerText !== `${parsed.sourceSha}\n`) ||
      !proof ||
      !manifest.modules.some((file) => file.path === registration.target.mainModule)
    )
      return json(403, { error: 'Artifact release marker or proof asset missing' });
    const proofHash = proof.sha256;
    const assets = manifest.assets.map((file) => ({
      path: file.path,
      size: file.bytes.length,
      sha256: file.sha256,
      contentType: file.contentType,
    }));
    // Do not put a new attempt into recovery when the proposed public proof is
    // already present. A prior in-flight or uncertain attempt must still use
    // the fenced recovery path, not infer a receipt from matching bytes.
    stage = 'PUBLIC_PROOF_PREFLIGHT';
    if (target.phase === 'CREATED' || target.phase === 'DEPLOYED') {
      if ((await provider.publicAssetHash(registration.proofPath)) === proofHash)
        return json(409, { status: 'UNCHANGED_PROOF' });
    }
    if (previous) {
      await currentMain(repo, token, parsed.sourceSha, fetcher);
      if (!(await verifyPreviousReceipt(previous, provider, registration)))
        return json(409, { status: 'RECOVERY_REQUIRED' });
    }
    if (statusOnly) {
      const latest = await registry.getRelease(parsed.gameId);
      if (
        !previous ||
        latest?.phase !== 'DEPLOYED' ||
        JSON.stringify(latest.receipt) !== JSON.stringify(previous) ||
        latest.restoredRecoveryFloorSha !== recoveryFloor
      )
        return json(409, { status: 'CONFLICT' });
      return json(200, {
        status: 'READY_FOR_UPDATE',
        sha: parsed.sourceSha,
        previousSha: previous.sha,
        previousDeploymentId: previous.deploymentId,
        buildRunId: parsed.buildRunId,
        artifactId: parsed.artifactId,
        artifactDigest: parsed.artifactDigest,
      });
    }
    stage = 'FENCE_ACQUIRE';
    const acquisition = await registry.beginRelease(
      parsed.gameId,
      target.ownerId,
      parsed.sourceSha,
      previous,
      recoveryFloor,
    );
    if (acquisition.status === 'COMPLETED')
      return (await verifyLiveReceipt(acquisition.receipt, provider, parsed, registration))
        ? json(200, { status: 'COMPLETED', receipt: acquisition.receipt })
        : json(409, { status: 'RECOVERY_REQUIRED' });
    if (acquisition.status === 'RECOVERY_REQUIRED') {
      stage = 'RECOVERY_READBACK';
      // A lost write response or failed initial readback can be reconciled only
      // against the exact version recorded before activation. Never reactivate.
      const pending = await registry.getRelease(parsed.gameId);
      const e = pending?.pendingEvidence;
      if (
        pending?.phase !== 'RECOVERY_REQUIRED' ||
        pending.artifactSha !== parsed.sourceSha ||
        !pending.attemptId ||
        !e ||
        e.routeId !== registration.target.routeId ||
        e.artifactId !== parsed.artifactId ||
        e.runId !== parsed.buildRunId ||
        e.artifactDigest !== artifact.digest ||
        e.proofPath !== registration.proofPath ||
        e.proofSha256 !== proofHash
      )
        return json(409, { status: 'RECOVERY_REQUIRED' });
      const deploymentId = await provider.recoverCurrentDeployment(e.versionId, parsed.sourceSha);
      if (!deploymentId || (await provider.publicAssetHash(e.proofPath)) !== e.proofSha256)
        return json(409, { status: 'RECOVERY_REQUIRED' });
      const receipt: ReleaseReceipt = {
        sha: parsed.sourceSha,
        deploymentId,
        deployedAt: new Date().toISOString(),
        source: 'automatic',
        evidence: e,
      };
      await registry.reconcileRelease(parsed.gameId, parsed.sourceSha, pending.attemptId, receipt);
      return json(200, { status: 'COMPLETED', receipt });
    }
    if (acquisition.status !== 'ACQUIRED') return json(409, { status: acquisition.status });
    const attempt = acquisition.attemptId;
    try {
      // Recheck inside the fence: an external change between preflight and
      // acquisition is still ambiguous and must never trigger activation.
      stage = 'PUBLIC_PROOF_FENCED';
      const previousSha256 = await provider.publicAssetHash(registration.proofPath);
      if (
        previousSha256 === proofHash ||
        (previous && previousSha256 !== previous.evidence?.proofSha256)
      )
        throw new Error('Release proof asset changed unexpectedly');
      stage = 'ARTIFACT_STORE';
      const store = new VerifiedArtifactStore(
        new R2ArtifactStoreBackend(config.TRUSTED_PUBLISHER_ARTIFACTS),
      );
      await store.save(attempt, artifact.bytes, assets);
      const checkFence = async () => {
        await currentMain(repo, token, parsed.sourceSha, fetcher);
        if (previous && !(await verifyPreviousReceipt(previous, provider, registration)))
          throw new Error('Previous live receipt drift');
        // Keep the authoritative Durable Object lease/maintenance check last,
        // immediately before the provider operation (not before longer reads).
        await registry.assertReleaseAttempt(parsed.gameId, parsed.sourceSha, attempt);
      };
      stage = 'FENCE_CHECK';
      await checkFence();
      stage = 'PROVIDER_PUBLISH';
      const evidence = await provider.publishVerified(
        store,
        attempt,
        artifact.digest,
        parsed.sourceSha,
        { path: registration.proofPath, previousSha256 },
        async (versionId) => {
          await checkFence();
          await registry.recordReleaseVersion(parsed.gameId, parsed.sourceSha, attempt, {
            versionId,
            routeId: registration.target.routeId,
            artifactId: parsed.artifactId,
            runId: parsed.buildRunId,
            artifactDigest: artifact.digest,
            proofPath: registration.proofPath,
            proofSha256: proofHash,
          });
        },
        checkFence,
      );
      const receipt: ReleaseReceipt = {
        sha: parsed.sourceSha,
        deploymentId: evidence.deploymentId,
        deployedAt: new Date().toISOString(),
        source: 'automatic',
        evidence: {
          versionId: evidence.versionId,
          routeId: evidence.routeId,
          artifactId: parsed.artifactId,
          runId: parsed.buildRunId,
          artifactDigest: artifact.digest,
          proofPath: registration.proofPath,
          proofSha256: proofHash,
        },
      };
      // The DO commits state and complete evidence in the same fenced SQL update.
      stage = 'RECEIPT_COMMIT';
      await registry.finishRelease(parsed.gameId, parsed.sourceSha, attempt, receipt);
      return json(200, { status: 'COMPLETED', receipt });
    } catch (error) {
      // An external effect may already have occurred. Do not re-acquire or activate
      // again; provider reconciliation by a trusted operator is required.
      try {
        await registry.failRelease(parsed.gameId, parsed.sourceSha, attempt);
      } catch {
        /* stale fence */
      }
      return json(409, { status: 'RECOVERY_REQUIRED', ...diagnostic(error) });
    }
  } catch (error) {
    return json(403, { error: 'Trusted release verification failed', ...diagnostic(error) });
  }
}
