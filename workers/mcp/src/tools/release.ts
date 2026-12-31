import { releaseFailure, releaseSnapshot } from '../github.js';
import { requireGameOwner, requireWritePermission } from '../safety.js';
import type { ReleaseState } from '../trusted-release.js';
import { gameInfo, type Registry } from './catalog.js';

export async function deployStatus(
  registry: Registry,
  id: string,
  token?: string,
  fetcher: typeof fetch = fetch,
) {
  const game = await gameInfo(registry, id);
  if (!/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(id)) throw new Error('Invalid game ID');
  let snapshot: Awaited<ReturnType<typeof releaseSnapshot>>;
  try {
    snapshot = await releaseSnapshot(game.repo, token);
  } catch {
    return { mainSha: null, run: 'unknown' as const, failure: null, live: 'unknown' as const };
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
  if (snapshot.run) {
    try {
      const base = `https://${id}.progamestore.online`;
      const [page, build] = await Promise.all([
        fetcher(`${base}/`, { redirect: 'manual' }),
        fetcher(`${base}/pgs-build-id.txt?sha=${snapshot.run.head_sha}`, {
          redirect: 'manual',
          headers: { 'Cache-Control': 'no-cache' },
        }),
      ]);
      if (!page.ok || !build.ok) live = 'no';
      else live = (await build.text()).trim() === snapshot.run.head_sha ? 'yes' : 'no';
    } catch {
      /* unknown */
    }
  }
  return { mainSha: snapshot.mainSha, run: snapshot.run, failure, live };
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
) {
  requireWritePermission(readOnly, confirm);
  const game = await gameInfo(registry, id);
  requireGameOwner(userId, id, game);
  const status = await deployStatus(registry, id, token, fetcher);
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
  const latest = await deployStatus(registry, id, token, fetcher);
  if (
    latest.run === 'unknown' ||
    !latest.run ||
    latest.mainSha !== status.mainSha ||
    latest.run.head_sha !== latest.mainSha ||
    latest.run.status !== 'completed' ||
    latest.run.conclusion !== 'success' ||
    latest.live !== 'yes'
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
