import { githubToken } from './github-app.js';
import {
  adoptionState,
  knownLegacyGame,
  type LegacyAdoptionEvidence,
  type LegacyAdoptionPolicy,
  type LegacySnapshot,
  legacyAdoptionDigest,
  legacyAdoptionMaxAge,
  loadLegacyAdoptionPolicy,
  validObservation,
} from './legacy-adoption-policy.js';
import { loadRegistration, type PublisherConfig } from './trusted-publisher.js';
import { CloudflareWorkerProvider } from './trusted-release.js';

export interface LegacyAdoptionConfig extends PublisherConfig {
  LEGACY_GAME_ADOPTION?: string;
}
export interface LegacyAdoptionRegistry {
  legacyAdoptionSnapshot(gameId: string): Promise<LegacySnapshot>;
  adoptLegacyGame(
    evidence: LegacyAdoptionEvidence,
    confirmationDigest: string,
  ): Promise<{ status: 'ADOPTED' | 'ALREADY_ADOPTED'; creationId: string }>;
}
export type AdoptionResult =
  | {
      status: 'READY_FOR_CONFIRMATION';
      evidence: LegacyAdoptionEvidence;
      confirmationDigest: string;
      expiresAt: string;
    }
  | { status: 'ALREADY_ADOPTED'; gameId: string; creationId: string; confirmationDigest: string };

function authorizedPolicy(
  config: LegacyAdoptionConfig,
  userId: string,
  gameId: string,
  now: number,
): LegacyAdoptionPolicy {
  const p = loadLegacyAdoptionPolicy(config, now);
  if (!p || p.gameId !== gameId || !userId || p.ownerId !== userId)
    throw new Error('Legacy adoption not available');
  return p;
}

type Graph = {
  id?: number;
  full_name?: string;
  archived?: boolean;
  disabled?: boolean;
  owner?: { id?: number; login?: string; type?: string };
  default_branch?: string;
  object?: { sha?: string; type?: string };
  permission?: string;
  user?: { id?: number; login?: string };
};
async function ghRead(
  repo: string,
  path: string,
  token: string,
  fetcher: typeof fetch,
): Promise<Graph> {
  try {
    const r = await fetcher(`https://api.github.com/repos/${repo}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'pgs-legacy-adoption',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok || !r.body) throw new Error();
    const reader = r.body.getReader(),
      chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 256 * 1024) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(part.value);
    }
    const content = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)) as Graph;
  } catch {
    throw new Error('Legacy repository verification unavailable');
  }
}

async function verifyGitHub(
  config: LegacyAdoptionConfig,
  policy: LegacyAdoptionPolicy,
  fetcher: typeof fetch,
  now: number,
): Promise<LegacyAdoptionEvidence['github']> {
  // No fallback to the historical broad token: adoption uses the same exact
  // read-only repository-scoped GitHub App mode as trusted release.
  if (!config.GITHUB_APP_ID || !config.GITHUB_APP_INSTALLATION_ID || !config.GITHUB_APP_PRIVATE_KEY)
    throw new Error('Legacy GitHub App unavailable');
  const token = await githubToken(config, policy.gameId, fetcher, now, 'read');
  if (!token) throw new Error('Legacy GitHub App unavailable');
  const repo = knownLegacyGame(policy.gameId)!.repo;
  const data = await ghRead(repo, '', token, fetcher);
  if (
    data.id !== policy.repoId ||
    data.full_name !== repo ||
    data.owner?.id !== policy.repoOwnerId ||
    data.owner?.login !== 'progamestore-online' ||
    data.owner?.type !== 'Organization' ||
    data.default_branch !== 'main' ||
    data.archived !== false ||
    data.disabled !== false
  )
    throw new Error('Legacy repository identity mismatch');
  const main = await ghRead(repo, '/git/ref/heads/main', token, fetcher);
  if (main.object?.sha !== policy.baseline.sourceSha || main.object?.type !== 'commit')
    throw new Error('Legacy source has changed');
  // Only operator-pinned evidence may bind GitHub admin to this PGS subject.
  // In the live-readback mode require current admin permission and immutable
  // user ID; no silent fallback. Attested mode is an explicit operator choice
  // with bounded policy expiry and independently reviewed evidenceDigest.
  if (policy.admin.mode === 'github-readback') {
    const admin = await ghRead(
      repo,
      `/collaborators/${policy.admin.login}/permission`,
      token,
      fetcher,
    );
    if (
      admin.permission !== 'admin' ||
      admin.user?.id !== policy.admin.userId ||
      admin.user?.login !== policy.admin.login
    )
      throw new Error('Legacy administrator not verified');
  }
  return {
    repoId: policy.repoId,
    repoOwnerId: policy.repoOwnerId,
    sourceSha: policy.baseline.sourceSha,
    adminMode: policy.admin.mode,
    adminLogin: policy.admin.login,
    adminUserId: policy.admin.userId,
    adminEvidenceDigest: policy.admin.evidenceDigest,
  };
}

async function inspectAt(
  config: LegacyAdoptionConfig,
  registry: LegacyAdoptionRegistry,
  userId: string,
  gameId: string,
  observedAt: string,
  fetcher: typeof fetch,
  clock: () => number,
): Promise<AdoptionResult> {
  const policy = authorizedPolicy(config, userId, gameId, clock());
  if (!validObservation(observedAt, policy, clock()))
    throw new Error('Legacy adoption confirmation expired');
  const initial = await registry.legacyAdoptionSnapshot(gameId);
  if (adoptionState(initial, policy) === 'ALREADY_ADOPTED')
    return {
      status: 'ALREADY_ADOPTED',
      gameId,
      creationId: initial.audit!.creationId,
      confirmationDigest: initial.audit!.confirmationDigest,
    };
  const registration = loadRegistration(config, gameId);
  if (
    !registration ||
    registration.repoId !== policy.repoId ||
    registration.repoOwnerId !== policy.repoOwnerId ||
    registration.target.routeId !== policy.baseline.routeId ||
    (await legacyAdoptionDigest(registration.target)) !== policy.baseline.targetDigest ||
    !config.TRUSTED_PUBLISHER_CF_TOKEN
  )
    throw new Error('Legacy target registration not verified');
  const registrationDigest = await legacyAdoptionDigest(registration);
  const github = await verifyGitHub(config, policy, fetcher, clock());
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
    }))
  )
    throw new Error('Legacy provider baseline not verified');
  // Recheck the GitHub source and admin after provider verification, so a
  // direct-pipeline push during readback invalidates the challenge.
  if (
    (await legacyAdoptionDigest(await verifyGitHub(config, policy, fetcher, clock()))) !==
    (await legacyAdoptionDigest(github))
  )
    throw new Error('Legacy repository evidence changed');
  // Detect races between external reads and the returned confirmation.
  if (
    !validObservation(observedAt, policy, clock()) ||
    (await legacyAdoptionDigest(await registry.legacyAdoptionSnapshot(gameId))) !==
      (await legacyAdoptionDigest(initial))
  )
    throw new Error('Legacy adoption state changed');
  const evidence: LegacyAdoptionEvidence = {
    gameId,
    ownerId: userId,
    authorizationId: policy.authorizationId,
    repoId: policy.repoId,
    template: policy.template,
    policyDigest: await legacyAdoptionDigest(policy),
    registrationDigest,
    snapshot: initial,
    github,
    baseline: policy.baseline,
    observedAt,
    target: {
      accountId: registration.target.accountId,
      workerName: registration.target.workerName,
      zoneId: registration.target.zoneId,
      routeId: registration.target.routeId,
      routePattern: registration.target.routePattern,
    },
  };
  return {
    status: 'READY_FOR_CONFIRMATION',
    evidence,
    confirmationDigest: await legacyAdoptionDigest(evidence),
    expiresAt: new Date(
      Math.min(Date.parse(policy.expiresAt), Date.parse(observedAt) + legacyAdoptionMaxAge),
    ).toISOString(),
  };
}

/** Owner-authenticated read only; no audit write, registration, or provider write. */
export async function inspectLegacyAdoption(
  config: LegacyAdoptionConfig,
  registry: LegacyAdoptionRegistry,
  userId: string,
  gameId: string,
  fetcher: typeof fetch = fetch,
  clock: () => number = Date.now,
): Promise<AdoptionResult> {
  return inspectAt(
    config,
    registry,
    userId,
    gameId,
    new Date(clock()).toISOString(),
    fetcher,
    clock,
  );
}

/** Explicit fresh digest, external re-verification, then a single durable CAS. */
export async function confirmLegacyAdoption(
  config: LegacyAdoptionConfig,
  registry: LegacyAdoptionRegistry,
  userId: string,
  gameId: string,
  observedAt: string,
  confirmationDigest: string,
  confirm: boolean,
  fetcher: typeof fetch = fetch,
  clock: () => number = Date.now,
) {
  if (
    config.MCP_READ_ONLY === '1' ||
    confirm !== true ||
    !/^sha256:[a-f0-9]{64}$/.test(confirmationDigest)
  )
    throw new Error('Explicit legacy adoption confirmation required');
  const result = await inspectAt(config, registry, userId, gameId, observedAt, fetcher, clock);
  if (result.confirmationDigest !== confirmationDigest)
    throw new Error('Legacy adoption confirmation mismatch');
  if (result.status === 'ALREADY_ADOPTED')
    return { status: result.status, creationId: result.creationId };
  return registry.adoptLegacyGame(result.evidence, confirmationDigest);
}
