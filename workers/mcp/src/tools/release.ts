import { releaseFailure, releaseSnapshot } from '../github.js';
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
