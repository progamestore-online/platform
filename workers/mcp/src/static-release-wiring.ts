// Default-disabled integration for exact future static release paths. This
// module uses existing GitHub read App broker and GameRegistry namespace,
// but requires an independently implemented trusted local runtime before
// ever constructing services. There is intentionally no configured runtime
// or private bucket binding in the production index.
import { type GitHubCredentialEnv, githubToken } from './github-app.js';
import type {
  StaticAdmissionIdentity,
  StaticArtifactRegistration,
} from './static-artifact-admission.js';
import type {
  StaticDurableReceipt,
  StaticFenceRecord,
  StaticFenceRegistry,
} from './static-registry-fence.js';
import type { StaticClaim, StaticLedgerStatus } from './static-registry-ledger.js';
import {
  loadStaticOperatorRegistrations,
  type StaticRegistryWiringEnv,
  staticAppConfigured,
  staticPrivateGamesBucket,
} from './static-registry-wiring.js';
import {
  dispatchStaticRelease,
  type StaticReleaseDispatchServices,
} from './static-release-dispatch.js';
import {
  configuredStaticRuntime,
  installedStaticRuntime,
  type TrustedStaticRuntime,
} from './static-runtime-contract.js';

// Exact RPC surface used by the internal static path. No MCP tool exposes
// these names or accepts arbitrary RPC calls.
export interface StaticRegistryRpc {
  staticReadRegistration(gameId: string): Promise<StaticArtifactRegistration | null>;
  staticReleaseStatus(gameId: string): Promise<StaticLedgerStatus>;
  staticClaimVerified(identity: StaticAdmissionIdentity): Promise<StaticClaim>;
  staticMarkRecoveryRequired(expected: StaticFenceRecord): Promise<boolean>;
  staticReadFence(gameId: string): Promise<unknown>;
  staticHasActivated(gameId: string, sourceSha: string): Promise<boolean>;
  staticHasAnyActivation(gameId: string): Promise<boolean>;
  staticCommitReceipt(expected: StaticFenceRecord, receipt: StaticDurableReceipt): Promise<boolean>;
}
export interface StaticReleaseWiringEnv extends StaticRegistryWiringEnv, GitHubCredentialEnv {
  GAME_REGISTRY: { getByName(name: string): StaticRegistryRpc };
}
function createStaticReleaseServices(
  env: StaticReleaseWiringEnv,
  runtime: TrustedStaticRuntime | undefined,
  fetcher: typeof fetch,
): StaticReleaseDispatchServices | undefined {
  // No RPC/credential access if any missing/invalid dependency. A flag,
  // registered game, private bucket, or old App token alone cannot activate.
  if (
    !configuredStaticRuntime(runtime) ||
    !staticAppConfigured(env) ||
    !loadStaticOperatorRegistrations(env)
  )
    return;
  const privateGames = staticPrivateGamesBucket(env);
  if (!privateGames) return;
  const rpc = env.GAME_REGISTRY.getByName('games');
  const registry: StaticFenceRegistry = {
    read: (gameId) => rpc.staticReadFence(gameId),
    hasActivated: (gameId, sha) => rpc.staticHasActivated(gameId, sha),
    hasAnyActivation: (gameId) => rpc.staticHasAnyActivation(gameId),
    commitReceipt: (expected, receipt) => rpc.staticCommitReceipt(expected, receipt),
  };
  return {
    registry: {
      readRegistration: (gameId) => rpc.staticReadRegistration(gameId),
      status: (gameId) => rpc.staticReleaseStatus(gameId),
      claimVerified: (identity) => rpc.staticClaimVerified(identity),
      markRecoveryRequired: (expected) => rpc.staticMarkRecoveryRequired(expected),
    },
    githubReadToken: async (gameId) => {
      if (!staticAppConfigured(env) || !loadStaticOperatorRegistrations(env)?.has(gameId))
        return null;
      return (await githubToken(env, gameId, fetcher, Date.now(), 'read')) ?? null;
    },
    githubFetch: fetcher,
    assertEligibleOrigin: (reg) => runtime.assertEligibleOrigin(reg),
    observePrior: (reg, receipt) => runtime.observePrior(reg, receipt, privateGames),
    runAcquired: (request) =>
      runtime.runAcquired(request, Object.freeze({ registry, privateGames, githubFetch: fetcher })),
  };
}

/** Called inside the existing origin/rate/body policy, preserving all original
 * dispatch. Production passes no runtime until actual provider/runner gates
 * are reviewed. Even an accidentally enabled flag cannot activate it. */
export function wireStaticRelease(
  request: Request,
  env: StaticReleaseWiringEnv,
  fallback: (request: Request) => Response | Promise<Response>,
  runtime?: TrustedStaticRuntime,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (
    (path !== '/static-release' && path !== '/static-release/status') ||
    env.STATIC_PUBLISHER_ENABLED !== 'true'
  )
    return Promise.resolve(fallback(request));
  let services: StaticReleaseDispatchServices | undefined;
  // Never touch registry/broker if read-only. Misconfigured enabled paths
  // fail closed rather than forwarding to the stateful publisher.
  if (env.MCP_READ_ONLY !== '1') {
    try {
      services = createStaticReleaseServices(env, runtime ?? installedStaticRuntime(), fetcher);
    } catch {
      /* disabled/missing runtime dependency */
    }
  }
  return dispatchStaticRelease(request, env, services, fallback);
}
