// Shared code-only activation gate. Never use an environment boolean or an
// arbitrary service binding as proof of a configured trusted runtime.
import type { StaticArtifactRegistration } from './static-artifact-admission.js';
import type { StaticDurableReceipt, StaticFenceRegistry } from './static-registry-fence.js';
import type {
  StaticAcquiredRequest,
  StaticReleaseDispatchServices,
} from './static-release-dispatch.js';

export interface TrustedStaticRuntime {
  // Actual local implementation must independently verify approved origin,
  // provider identity and complete current route collision inventory.
  assertEligibleOrigin(registration: Readonly<StaticArtifactRegistration>): Promise<void>;
  // Actual private R2 pointer checksum/ETag and HTTPS stable/generation
  // readback. No cached proof, request boolean or caller observation.
  observePrior: (
    registration: Readonly<StaticArtifactRegistration>,
    receipt: Readonly<StaticDurableReceipt> | null,
    bucket: R2Bucket,
  ) => ReturnType<StaticReleaseDispatchServices['observePrior']>;
  // The same exact RPC/fence, private bucket, signed phase3 admission,
  // conditional phase2 publication and phase4 receipt; bounded runtime
  // operation budgets and uncertain activation recovery are mandatory.
  // No deployment credential or token is relayed to another service.
  runAcquired(
    request: Readonly<StaticAcquiredRequest>,
    services: Readonly<{
      registry: StaticFenceRegistry;
      privateGames: R2Bucket;
      githubFetch: typeof fetch;
    }>,
  ): Promise<void>;
}

export function configuredStaticRuntime(
  runtime: TrustedStaticRuntime | undefined,
): runtime is TrustedStaticRuntime {
  return (
    !!runtime &&
    typeof runtime.assertEligibleOrigin === 'function' &&
    typeof runtime.observePrior === 'function' &&
    typeof runtime.runAcquired === 'function'
  );
}

// Deliberately uninstalled. Both actual index and actual GameRegistry RPC
// require this trusted CODE implementation, so even a flag, all registration
// settings, actual-looking R2 and App credentials cannot initialize static
// state or call a provider. Tests exercise synthetic dependencies through the
// internal factories, never by toggling production wiring.
export function installedStaticRuntime(): TrustedStaticRuntime | undefined {
  return undefined;
}
