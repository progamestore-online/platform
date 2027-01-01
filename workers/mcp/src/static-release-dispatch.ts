// Default-disabled static routing/dispatch. Existing origin/rate/body wrappers
// and all non-static routes remain unchanged. Actual runtime and private
// provider resources are required separately before activation.
import { z } from 'zod';
import {
  type StaticAdmissionIdentity,
  type StaticArtifactRegistration,
  type StaticArtifactRequest,
  staticArtifactRequestSchema,
  staticBuildSteps,
  staticBuildWorkflowPath,
  staticPackageJobName,
  staticPackageSteps,
  staticReleaseAudience,
  staticReleaseWorkflowPath,
} from './static-artifact-admission.js';
import { staticHash, staticPointerSchema } from './static-host-contract.js';
import type { StaticPriorPointer } from './static-publication.js';
import type { StaticDurableReceipt, StaticFenceRecord } from './static-registry-fence.js';
import type { StaticRegistryLedger } from './static-registry-ledger.js';
import { verifyReleaseInvocation } from './trusted-oidc.js';
import { verifyCompletedBuild } from './trusted-publisher.js';

const maxBody = 8192;
const maxArchive = 4 * 1024 * 1024;
const priorSchema = z
  .strictObject({
    etag: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    pointer: staticPointerSchema,
  })
  .nullable();
const liveSchema = z.strictObject({
  gameId: z.string(),
  ownerId: z.string(),
  repoId: z.number(),
  repository: z.string(),
  sourceSha: z.string(),
  manifestSha256: z.string(),
  proofSha256: z.string(),
  pointerSha256: z.string(),
  pointerEtag: z.string(),
  indexSha256: z.string(),
  generationIndexSha256: z.string(),
});
const sha256 = async (value: unknown) =>
  staticHash(new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer);

export interface StaticReleaseDispatchEnv {
  STATIC_PUBLISHER_ENABLED?: string;
  MCP_READ_ONLY?: string;
}
type Registry = {
  readRegistration(
    gameId: string,
  ):
    | ReturnType<StaticRegistryLedger['readRegistration']>
    | Promise<ReturnType<StaticRegistryLedger['readRegistration']>>;
  status(
    gameId: string,
  ):
    | ReturnType<StaticRegistryLedger['status']>
    | Promise<ReturnType<StaticRegistryLedger['status']>>;
  claimVerified: StaticRegistryLedger['claimVerified'];
  markRecoveryRequired(expected: StaticFenceRecord): boolean | Promise<boolean>;
};
export interface StaticAcquiredRequest {
  token: string;
  githubReadToken: string;
  identity: StaticAdmissionIdentity;
  record: StaticFenceRecord;
}
export interface StaticReleaseDispatchServices {
  registry: Registry;
  // Actual scoped GitHub App read broker; no fallback to broad tokens.
  githubReadToken(gameId: string): Promise<string | null>;
  githubFetch: typeof fetch;
  // Independently confirm approved static host/origin and complete provider
  // collision inventory; not a game/request claim. Must fail closed.
  assertEligibleOrigin(registration: Readonly<StaticArtifactRegistration>): Promise<void>;
  // Independently read private active pointer bytes/etag and live HTTPS
  // stable+generation marker/proof/index. No pointer or observation from a
  // caller. Unconfigured future provider/readback must fail closed.
  observePrior(
    registration: Readonly<StaticArtifactRegistration>,
    receipt: Readonly<StaticDurableReceipt> | null,
  ): Promise<{ previous: StaticPriorPointer | null; live: unknown | null }>;
  // Future trusted runner uses prepareStaticPublication + phase2 + static
  // registry fence and its compare-and-set receipt. The dispatcher never
  // trusts a completion flag or a return receipt from this callback; it
  // independently reads the durable registry and live evidence afterwards.
  // Runtime operation budgets/checkpointing and provider wiring remain gates.
  runAcquired(request: Readonly<StaticAcquiredRequest>): Promise<void>;
}

function response(status: number, value: unknown): Response {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function requested(request: StaticArtifactRequest) {
  return {
    gameId: request.gameId,
    sourceSha: request.sourceSha,
    buildRunId: request.buildRunId,
    artifactId: request.artifactId,
    artifactDigest: request.artifactDigest,
  };
}
function matches(q: StaticDurableReceipt, r: StaticArtifactRequest): boolean {
  return (
    q.gameId === r.gameId &&
    q.sourceSha === r.sourceSha &&
    q.runId === r.buildRunId &&
    q.artifactId === r.artifactId &&
    q.artifactDigest === r.artifactDigest
  );
}
function expectedIdentity(q: StaticDurableReceipt, r: StaticArtifactRegistration): boolean {
  return (
    q.gameId === r.gameId &&
    q.ownerId === r.ownerId &&
    q.repoId === r.repoId &&
    q.repository === `progamestore-online/${r.gameId}`
  );
}
async function readRequest(request: Request): Promise<StaticArtifactRequest> {
  const media = (request.headers.get('Content-Type') ?? '').toLowerCase().split(';')[0].trim();
  if (media !== 'application/json' || !request.body) throw Error('Invalid static request');
  const declared = request.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBody))
    throw Error('Invalid static request');
  const reader = request.body.getReader();
  const output = new Uint8Array(maxBody);
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.byteLength + size > maxBody) {
        await reader.cancel();
        throw Error('Invalid static request');
      }
      output.set(part.value, size);
      size += part.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return staticArtifactRequestSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output.subarray(0, size))),
  );
}

async function authenticate(
  token: string,
  reg: StaticArtifactRegistration,
  request: StaticArtifactRequest,
  services: StaticReleaseDispatchServices,
) {
  const repository = `progamestore-online/${reg.gameId}`;
  if (reg.gameId !== request.gameId) throw Error('Static registration mismatch');
  const signed = await verifyReleaseInvocation(token, {
    audience: staticReleaseAudience,
    repository,
    repositoryId: String(reg.repoId),
    repositoryOwnerId: String(reg.repoOwnerId),
    subjectMode: reg.oidcSubjectMode,
    releaseWorkflowPath: staticReleaseWorkflowPath,
    jobWorkflowRef: `progamestore-online/platform/.github/workflows/pgs-static-publisher.yml@${reg.jobWorkflowSha}`,
    jobWorkflowSha: reg.jobWorkflowSha,
  });
  if (!signed || signed.runId === request.buildRunId) throw Error('Static invocation rejected');
  const readToken = await services.githubReadToken(reg.gameId);
  if (!readToken) throw Error('Static read broker unavailable');
  async function read(path: string) {
    const res = await services.githubFetch(`https://api.github.com/repos/${repository}${path}`, {
      headers: {
        Authorization: `Bearer ${readToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pgs-static-dispatch',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw Error('Static authenticated read unavailable');
    return (await res.json()) as Record<string, unknown>;
  }
  const repo = await read('');
  const owner = repo.owner as { id?: unknown; login?: unknown } | undefined;
  if (
    repo.id !== reg.repoId ||
    repo.full_name !== repository ||
    repo.default_branch !== 'main' ||
    owner?.id !== reg.repoOwnerId ||
    owner.login !== 'progamestore-online'
  )
    throw Error('Static authenticated repository mismatch');
  if ((await read('/commits/main')).sha !== request.sourceSha) throw Error('Static source drift');
  const caller = await read(`/actions/runs/${signed.runId}`);
  if (
    caller.id !== signed.runId ||
    caller.path !== staticReleaseWorkflowPath ||
    caller.event !== 'workflow_run' ||
    caller.status !== 'in_progress' ||
    caller.head_sha !== signed.sha ||
    caller.head_branch !== 'main' ||
    (caller.repository as { id?: unknown } | undefined)?.id !== reg.repoId ||
    (caller.head_repository as { id?: unknown } | undefined)?.id !== reg.repoId
  )
    throw Error('Static releasing run rejected');
  const releaseFile = await read(`/contents/${staticReleaseWorkflowPath}?ref=${signed.sha}`);
  if (
    releaseFile.type !== 'file' ||
    releaseFile.path !== staticReleaseWorkflowPath ||
    releaseFile.sha !== reg.releaseWorkflowBlobSha
  )
    throw Error('Static releasing blob mismatch');
  const build = await read(`/actions/runs/${request.buildRunId}`);
  if (
    build.id !== request.buildRunId ||
    build.path !== staticBuildWorkflowPath ||
    build.event !== 'push' ||
    build.status !== 'completed' ||
    build.conclusion !== 'success' ||
    build.head_sha !== request.sourceSha ||
    build.head_branch !== 'main' ||
    (build.repository as { id?: unknown } | undefined)?.id !== reg.repoId ||
    (build.head_repository as { id?: unknown } | undefined)?.id !== reg.repoId
  )
    throw Error('Static completed build rejected');
  const verifyJob = (name: string, steps: readonly string[]) =>
    verifyCompletedBuild(
      repository,
      readToken,
      request,
      {
        buildWorkflowPath: staticBuildWorkflowPath,
        buildWorkflowBlobSha: reg.buildWorkflowBlobSha,
        buildJobName: name,
        buildRequiredSteps: [...steps],
      },
      services.githubFetch,
    );
  if (
    reg.buildJobName === staticPackageJobName ||
    !(await verifyJob(reg.buildJobName, staticBuildSteps)) ||
    !(await verifyJob(staticPackageJobName, staticPackageSteps))
  )
    throw Error('Static reviewed build jobs rejected');
  const listing = await read(`/actions/runs/${request.buildRunId}/artifacts?per_page=100`);
  const artifactSchema = z.object({
    id: z.number().int().positive(),
    name: z.string(),
    expired: z.literal(false),
    size_in_bytes: z.number().int().positive().max(maxArchive),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    workflow_run: z.object({
      id: z.number(),
      repository_id: z.number(),
      head_repository_id: z.number(),
      head_branch: z.string(),
      head_sha: z.string(),
    }),
  });
  if (
    !Array.isArray(listing.artifacts) ||
    listing.artifacts.length !== listing.total_count ||
    listing.artifacts.length > 100
  )
    throw Error('Static artifact inventory rejected');
  const matches = listing.artifacts.filter(
    (item: unknown) =>
      typeof item === 'object' &&
      item !== null &&
      (item as { name?: unknown }).name === `pgs-${reg.gameId}-static`,
  );
  if (matches.length !== 1) throw Error('Static artifact inventory rejected');
  const artifact = artifactSchema.parse(matches[0]),
    provenance = artifact.workflow_run;
  if (
    artifact.id !== request.artifactId ||
    artifact.digest !== request.artifactDigest ||
    provenance.id !== request.buildRunId ||
    provenance.repository_id !== reg.repoId ||
    provenance.head_repository_id !== reg.repoId ||
    provenance.head_branch !== 'main' ||
    provenance.head_sha !== request.sourceSha
  )
    throw Error('Static artifact metadata mismatch');
  return { signed, readToken, read };
}
async function verifyPrior(
  services: StaticReleaseDispatchServices,
  reg: StaticArtifactRegistration,
  receipt: StaticDurableReceipt | null,
) {
  const observation = await services.observePrior(reg, receipt);
  const p = priorSchema.parse(observation.previous);
  if (!receipt) {
    if (p !== null || observation.live !== null) throw Error('Unexpected static predecessor');
    return null;
  }
  if (
    !expectedIdentity(receipt, reg) ||
    !p ||
    p.pointer.gameId !== reg.gameId ||
    p.pointer.ownerId !== reg.ownerId ||
    p.pointer.repoId !== reg.repoId ||
    p.pointer.active.sha !== receipt.sourceSha ||
    p.pointer.active.manifestSha256 !== receipt.manifestSha256 ||
    p.etag !== receipt.pointerEtag ||
    p.sha256 !== receipt.pointerSha256 ||
    (await sha256(p.pointer)) !== p.sha256
  )
    throw Error('Static predecessor pointer mismatch');
  const live = liveSchema.parse(observation.live);
  const expected = {
    gameId: receipt.gameId,
    ownerId: receipt.ownerId,
    repoId: receipt.repoId,
    repository: receipt.repository,
    sourceSha: receipt.sourceSha,
    manifestSha256: receipt.manifestSha256,
    proofSha256: receipt.proofSha256,
    pointerSha256: receipt.pointerSha256,
    pointerEtag: receipt.pointerEtag,
    indexSha256: receipt.indexSha256,
    generationIndexSha256: receipt.indexSha256,
  };
  if (JSON.stringify(live) !== JSON.stringify(expected))
    throw Error('Static predecessor live readback mismatch');
  return p;
}

export async function dispatchStaticRelease(
  request: Request,
  env: StaticReleaseDispatchEnv,
  services: StaticReleaseDispatchServices | undefined,
  fallback: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  const url = new URL(request.url);
  const statusOnly = url.pathname === '/static-release/status';
  const exact = statusOnly || url.pathname === '/static-release';
  // While disabled, even these future paths retain the exact existing
  // dispatcher result. No registration/network/resource access is attempted.
  if (!exact || env.STATIC_PUBLISHER_ENABLED !== 'true') return fallback(request);
  if (env.MCP_READ_ONLY === '1' || !services)
    return response(503, { error: 'Static publisher unavailable' });
  if (url.origin !== 'https://mcp.progamestore.online' || url.search || request.method !== 'POST')
    return response(405, { error: 'Static POST required' });
  const token = /^Bearer ([^\s]{1,16384})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) return response(401, { error: 'Static release authentication required' });
  let body: StaticArtifactRequest;
  try {
    body = await readRequest(request);
  } catch {
    return response(400, { error: 'Invalid static release request' });
  }
  let reg: StaticArtifactRegistration | null;
  try {
    reg = await services.registry.readRegistration(body.gameId);
  } catch {
    return response(403, { error: 'Static registration rejected' });
  }
  if (!reg) return response(403, { error: 'Static registration rejected' });
  let acquired: StaticFenceRecord | undefined;
  try {
    const { signed, readToken, read } = await authenticate(token, reg, body, services);
    await services.assertEligibleOrigin(reg);
    const status = await services.registry.status(body.gameId);
    if (status.status === 'NOT_REGISTERED')
      return response(403, { error: 'Static registration rejected' });
    if (status.status === 'RECOVERY_REQUIRED' || status.status === 'IN_FLIGHT')
      return response(409, { status: status.status });
    const prior = status.status === 'DEPLOYED_CANDIDATE' ? status.receipt : null;
    const previous = await verifyPrior(services, reg, prior);
    if (prior?.sourceSha === body.sourceSha) {
      return matches(prior, body)
        ? response(200, { status: 'COMPLETED', receipt: prior })
        : response(409, { status: 'CONFLICT' });
    }
    if (prior) {
      const compare = await read(`/compare/${prior.sourceSha}...${body.sourceSha}`);
      if (
        compare.status !== 'ahead' ||
        compare.behind_by !== 0 ||
        typeof compare.ahead_by !== 'number' ||
        compare.ahead_by < 1 ||
        (compare.base_commit as { sha?: unknown } | undefined)?.sha !== prior.sourceSha ||
        (compare.merge_base_commit as { sha?: unknown } | undefined)?.sha !== prior.sourceSha
      )
        return response(409, { status: 'CONFLICT' });
    }
    if (statusOnly)
      return response(200, { status: prior ? 'READY_FOR_UPDATE' : 'CREATED', ...requested(body) });
    // Read current main and trusted origin again immediately before the
    // registry fence. The phase3/phase2 trusted runner repeats independent
    // source/owner/registration checks under the exact same durable lease.
    if ((await read('/commits/main')).sha !== body.sourceSha)
      return response(409, { status: 'CONFLICT' });
    await services.assertEligibleOrigin(reg);
    const identity: StaticAdmissionIdentity = freeze({
      registration: reg,
      request: body,
      releasingRunId: signed.runId,
      releasingSha: signed.sha,
      previous,
    });
    const claim = await services.registry.claimVerified(identity);
    if (claim.status !== 'ACQUIRED')
      return response(409, {
        status: claim.status === 'COMPLETED_CANDIDATE' ? 'CONFLICT' : claim.status,
      });
    acquired = freeze(structuredClone(claim.record));
    await services.runAcquired({ token, githubReadToken: readToken, identity, record: acquired });
    // A returned callback, success flag or claimed receipt is never enough.
    // Verify durable receipt and independent live observation again.
    const finished = await services.registry.status(body.gameId);
    if (finished.status !== 'DEPLOYED_CANDIDATE' || !matches(finished.receipt, body))
      throw Error('Static release receipt absent');
    await services.assertEligibleOrigin(reg);
    await verifyPrior(services, reg, finished.receipt);
    return response(200, { status: 'COMPLETED', receipt: finished.receipt });
  } catch {
    if (acquired) {
      try {
        await services.registry.markRecoveryRequired(acquired);
      } catch {
        /* preserve original exact fence; no blind retry */
      }
      return response(409, { status: 'RECOVERY_REQUIRED' });
    }
    return response(403, { error: 'Static release verification failed' });
  }
}
