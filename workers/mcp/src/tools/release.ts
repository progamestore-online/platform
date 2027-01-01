import { releaseFailure, releaseSnapshot } from '../github.js';
import { requireGameOwner, requireWritePermission } from '../safety.js';
import {
  loadRegistrations,
  type PublisherConfig,
  type Registration,
} from '../trusted-publisher.js';
import type { ReleaseState } from '../trusted-release.js';
import { gameInfo, type Registry } from './catalog.js';

type StatusConfig = Pick<PublisherConfig, 'TRUSTED_PUBLISHER_REGISTRATIONS'>;
type StatusRegistry = Registry & { getRelease?(id: string): Promise<ReleaseState | null> };
function exactReceipt(
  state: ReleaseState | null,
  registration: Registration,
  id: string,
  repo: string,
  mainSha: string,
): boolean {
  const receipt = state?.receipt,
    e = receipt?.evidence;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return Boolean(
    state?.phase === 'DEPLOYED' &&
      state.gameId === id &&
      state.repo === repo &&
      state.repoId === registration.repoId &&
      state.ownerId &&
      !state.attemptId &&
      !state.pendingEvidence &&
      !state.leaseExpiresAt &&
      !state.error &&
      state.artifactSha === mainSha &&
      receipt?.source === 'automatic' &&
      receipt.sha === mainSha &&
      uuid.test(receipt.deploymentId) &&
      Number.isFinite(Date.parse(receipt.deployedAt)) &&
      e &&
      uuid.test(e.versionId) &&
      e.versionId !== receipt.deploymentId &&
      e.routeId === registration.target.routeId &&
      e.proofPath === registration.proofPath &&
      /^[a-f0-9]{64}$/.test(e.proofSha256) &&
      /^sha256:[a-f0-9]{64}$/.test(e.artifactDigest) &&
      Number.isSafeInteger(e.runId) &&
      e.runId > 0 &&
      Number.isSafeInteger(e.artifactId) &&
      e.artifactId > 0,
  );
}
export async function deployStatus(
  registry: StatusRegistry,
  id: string,
  token?: string,
  fetcher: typeof fetch = fetch,
  config: StatusConfig = {},
) {
  const game = await gameInfo(registry, id);
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(id)) throw new Error('Invalid game ID');
  let snapshot: Awaited<ReturnType<typeof releaseSnapshot>>;
  const unknown = {
    mainSha: null,
    run: 'unknown' as const,
    failure: null,
    live: 'unknown' as const,
  };
  const registrations = loadRegistrations(config);
  if (registrations === null) return unknown;
  const trusted = registrations.find((entry) => entry.gameId === id);
  let state: ReleaseState | null = null;
  try {
    if (trusted && !registry.getRelease) return unknown;
    if (registry.getRelease) state = await registry.getRelease(id);
    // A previously trusted receipt/fence cannot fall back to legacy if the operator registration disappears.
    if (
      !trusted &&
      (state?.receipt?.evidence ||
        state?.phase === 'RECOVERY_REQUIRED' ||
        state?.phase === 'DEPLOYING' ||
        state?.hasPriorReceipt)
    )
      return unknown;
    if (
      trusted &&
      (!state ||
        state.gameId !== id ||
        state.repo !== game.repo ||
        state.repoId !== trusted.repoId ||
        !state.ownerId)
    )
      return unknown;
    snapshot = await releaseSnapshot(game.repo, token, trusted);
  } catch {
    return unknown;
  }
  let failure: Awaited<ReturnType<typeof releaseFailure>> | 'unknown' = null;
  if (snapshot.run?.conclusion === 'failure') {
    try {
      failure = await releaseFailure(game.repo, snapshot.run.id, token);
    } catch {
      failure = 'unknown';
    }
  }
  let live: 'yes' | 'no' | 'unknown' = 'unknown';
  let liveSha: string | null = null;
  const verifiedAutomaticReceipt = trusted
    ? exactReceipt(state, trusted, id, game.repo, snapshot.mainSha)
    : undefined;
  if (snapshot.run || trusted) {
    try {
      const base = `https://${id}.progamestore.online`;
      const [page, build] = await Promise.all([
        fetcher(`${base}/`, { redirect: 'manual' }),
        fetcher(
          `${base}/pgs-build-id.txt?sha=${trusted ? snapshot.mainSha : snapshot.run!.head_sha}`,
          {
            redirect: 'manual',
            headers: { 'Cache-Control': 'no-cache' },
          },
        ),
      ]);
      if (!page.ok || !build.ok) live = 'no';
      else {
        const marker = await build.text();
        liveSha = /^[a-f0-9]{40}\n?$/.test(marker) ? marker.replace(/\n$/, '') : null;
        const expected = trusted ? snapshot.mainSha : snapshot.run!.head_sha;
        live =
          liveSha === expected &&
          (!trusted ||
            (verifiedAutomaticReceipt &&
              snapshot.run?.status === 'completed' &&
              snapshot.run.conclusion === 'success'))
            ? 'yes'
            : 'no';
      }
    } catch {
      /* unknown */
    }
  }
  return {
    mainSha: snapshot.mainSha,
    run: snapshot.run,
    failure,
    live,
    ...(trusted ? { releasePhase: state!.phase, liveSha, verifiedAutomaticReceipt } : {}),
  };
}

export async function publishGame(
  registry: Registry & {
    publishGame(id: string, ownerId: string, sha: string): Promise<void>;
    getRelease(id: string): Promise<ReleaseState | null>;
  },
  userId: string,
  id: string,
  dryRun: boolean,
  confirm: boolean,
  readOnly?: string,
  token?: string,
  fetcher: typeof fetch = fetch,
  config: StatusConfig = {},
) {
  requireWritePermission(readOnly, confirm);
  const game = await gameInfo(registry, id);
  requireGameOwner(userId, id, game);
  const status = await deployStatus(registry, id, token, fetcher, config);
  const missing: string[] = [];
  if (status.run === 'unknown' || status.mainSha === null) missing.push('release status unknown');
  else if (!status.run) missing.push('no release run');
  else {
    if (status.run.head_sha !== status.mainSha) missing.push('newest commit has not been released');
    if (status.run.status !== 'completed' || status.run.conclusion !== 'success')
      missing.push('successful release');
    if (status.live !== 'yes')
      missing.push(
        status.live === 'unknown' ? 'live address unknown' : 'live address does not serve release',
      );
  }
  const receipt = (await registry.getRelease(id))?.receipt;
  if (
    ('verifiedAutomaticReceipt' in status && status.verifiedAutomaticReceipt !== true) ||
    !receipt ||
    receipt.source !== 'automatic' ||
    receipt.sha !== status.mainSha ||
    !receipt.deploymentId ||
    !Number.isFinite(Date.parse(receipt.deployedAt))
  )
    missing.push('verified automatic deployment receipt');
  const message = 'The store page does not list this game yet.';
  if (missing.length || dryRun) return { published: false, dryRun, missing, message, status };
  // Recheck external state immediately before the owner-checked state update.
  const latest = await deployStatus(registry, id, token, fetcher, config);
  if (
    latest.run === 'unknown' ||
    !latest.run ||
    latest.mainSha !== status.mainSha ||
    latest.run.head_sha !== latest.mainSha ||
    latest.run.status !== 'completed' ||
    latest.run.conclusion !== 'success' ||
    latest.live !== 'yes' ||
    ('verifiedAutomaticReceipt' in latest && latest.verifiedAutomaticReceipt !== true)
  ) {
    return {
      published: false,
      dryRun,
      missing: ['release or live address changed or became unknown'],
      message,
      status: latest,
    };
  }
  await registry.publishGame(id, userId, latest.mainSha);
  return { published: true, dryRun, missing: [], message, status: latest };
}
