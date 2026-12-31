/** Trusted publisher contract. Providers are platform-owned; game builds receive no deploy credential. */
export interface ReleaseTarget {
  gameId: string;
  ownerId: string;
  repo: string;
  template: string;
  repoId: number;
}
export interface ReleaseReceipt {
  sha: string;
  deploymentId: string;
  deployedAt: string;
  source: 'automatic';
}
export interface ReleaseState extends ReleaseTarget {
  phase: 'CREATED' | 'DEPLOYING' | 'DEPLOYED';
  artifactSha: string | null;
  receipt: ReleaseReceipt | null;
  error: string | null;
}
export interface ReleaseStore {
  getRelease(gameId: string): Promise<ReleaseState | null>;
  beginRelease(gameId: string, ownerId: string, sha: string): Promise<boolean>;
  finishRelease(gameId: string, sha: string, receipt: ReleaseReceipt): Promise<void>;
  failRelease(gameId: string, sha: string): Promise<void>;
}
export interface TrustedReleaseProvider {
  /** Must verify an artifact from the normal successful build for this repository and SHA. */
  validateArtifact(target: ReleaseTarget, sha: string): Promise<{ sha: string }>;
  /** Must be idempotent for the supplied game and SHA, including after a lost response. */
  deploy(
    target: ReleaseTarget & { workerName: string; route: string; binding: string },
    sha: string,
  ): Promise<{ deploymentId: string; sha: string }>;
  verifyLive(target: ReleaseTarget, sha: string): Promise<boolean>;
}
const bindings: Record<string, string> = {
  'template-realtime': 'ROOM',
  'template-turn-based': 'GAME',
  'template-3d-persistent': 'WORLD',
};
/** No production provider is wired: the platform must authenticate artifact provenance and isolate credentials. */
export async function trustedRelease(
  store: ReleaseStore,
  provider: TrustedReleaseProvider,
  request: {
    gameId: string;
    ownerId: string;
    sha: string;
    workerName: string;
    route: string;
    binding: string;
  },
): Promise<ReleaseReceipt> {
  const current = await store.getRelease(request.gameId);
  if (
    !current ||
    current.ownerId !== request.ownerId ||
    current.gameId !== request.gameId ||
    current.repo !== `progamestore-online/${request.gameId}` ||
    !Number.isSafeInteger(current.repoId) ||
    current.repoId <= 0 ||
    !/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(request.gameId) ||
    request.workerName !== `pro${request.gameId}` ||
    request.route !== `${request.gameId}.progamestore.online/*` ||
    !bindings[current.template] ||
    request.binding !== bindings[current.template]
  )
    throw new Error('Release target not allowed');
  if (!/^[a-f0-9]{40}$/.test(request.sha)) throw new Error('Invalid artifact SHA');
  if (current.phase === 'DEPLOYED' && current.receipt?.sha === request.sha) return current.receipt;
  const target = {
    gameId: current.gameId,
    ownerId: current.ownerId,
    repo: current.repo,
    template: current.template,
    repoId: current.repoId,
  };
  const artifact = await provider.validateArtifact(target, request.sha);
  if (artifact.sha !== request.sha) throw new Error('Artifact SHA mismatch');
  if (!(await store.beginRelease(request.gameId, request.ownerId, request.sha)))
    throw new Error('Release already in progress');
  try {
    const deployed = await provider.deploy(
      { ...target, workerName: request.workerName, route: request.route, binding: request.binding },
      request.sha,
    );
    if (
      deployed.sha !== request.sha ||
      !deployed.deploymentId ||
      !(await provider.verifyLive(target, request.sha))
    )
      throw new Error('Deployment verification failed');
    const receipt: ReleaseReceipt = {
      sha: request.sha,
      deploymentId: deployed.deploymentId,
      deployedAt: new Date().toISOString(),
      source: 'automatic',
    };
    await store.finishRelease(request.gameId, request.sha, receipt);
    return receipt;
  } catch {
    // Do not persist provider errors, which could contain sensitive information.
    await store.failRelease(request.gameId, request.sha);
    throw new Error('Trusted deployment failed');
  }
}
