// Explicit, default-disabled static registry configuration. No actual
// Wrangler binding, table migration in the existing constructor, resource
// provisioning or public registration endpoint is added.
import { z } from 'zod';
import type { GitHubCredentialEnv } from './github-app.js';
import {
  type StaticArtifactRegistration,
  staticArtifactRegistrationSchema,
} from './static-artifact-admission.js';
import { StaticRegistryLedger } from './static-registry-ledger.js';
import { configuredStaticRuntime, type TrustedStaticRuntime } from './static-runtime-contract.js';
import { loadRegistrations, type TrustedRegistrationConfig } from './trusted-publisher.js';

export interface StaticRegistryWiringEnv extends TrustedRegistrationConfig, GitHubCredentialEnv {
  STATIC_PUBLISHER_ENABLED?: string;
  MCP_READ_ONLY?: string;
  // Optional future operator configuration and private serving bucket.
  // Merely naming these optional types does not add any Cloudflare binding.
  STATIC_PUBLISHER_REGISTRATIONS?: string;
  STATIC_PUBLISHER_GAMES?: R2Bucket;
  TRUSTED_PUBLISHER_ARTIFACTS?: R2Bucket;
}

export function loadStaticOperatorRegistrations(
  env: StaticRegistryWiringEnv,
): Map<string, StaticArtifactRegistration> | null {
  if (env.STATIC_PUBLISHER_ENABLED !== 'true' || env.MCP_READ_ONLY === '1') return null;
  const raw = env.STATIC_PUBLISHER_REGISTRATIONS;
  if (typeof raw !== 'string' || !raw || new TextEncoder().encode(raw).byteLength > 5120)
    return null;
  // Fail closed on incomplete/invalid existing stateful shards or any
  // overlapping slug/repository. No fallback to a partial list.
  const stateful = loadRegistrations(env);
  if (!stateful) return null;
  try {
    const entries = z.array(staticArtifactRegistrationSchema).min(1).max(16).parse(JSON.parse(raw));
    const result = new Map<string, StaticArtifactRegistration>();
    const repos = new Set<number>();
    for (const entry of entries) {
      if (
        result.has(entry.gameId) ||
        repos.has(entry.repoId) ||
        stateful.some((s) => s.gameId === entry.gameId || s.repoId === entry.repoId) ||
        entry.gameId === 'platform' ||
        entry.gameId === 'template' ||
        entry.gameId.startsWith('template-')
      )
        return null;
      result.set(entry.gameId, entry);
      repos.add(entry.repoId);
    }
    return result;
  } catch {
    return null;
  }
}
export function staticPrivateGamesBucket(env: StaticRegistryWiringEnv): R2Bucket | null {
  const bucket = env.STATIC_PUBLISHER_GAMES;
  // Never use the stateful trusted-artifact bucket as static serving storage.
  return bucket &&
    bucket !== env.TRUSTED_PUBLISHER_ARTIFACTS &&
    typeof bucket.get === 'function' &&
    typeof bucket.put === 'function' &&
    typeof bucket.head === 'function'
    ? bucket
    : null;
}
export function staticAppConfigured(env: GitHubCredentialEnv): boolean {
  return (
    typeof env.GITHUB_APP_ID === 'string' &&
    /^\d{1,20}$/.test(env.GITHUB_APP_ID) &&
    typeof env.GITHUB_APP_INSTALLATION_ID === 'string' &&
    /^\d{1,20}$/.test(env.GITHUB_APP_INSTALLATION_ID) &&
    typeof env.GITHUB_APP_PRIVATE_KEY === 'string' &&
    env.GITHUB_APP_PRIVATE_KEY.trim().length > 0
  );
}
export function staticRegistryConfigured(
  env: StaticRegistryWiringEnv,
  runtime?: TrustedStaticRuntime,
): boolean {
  return (
    configuredStaticRuntime(runtime) &&
    staticAppConfigured(env) &&
    !!staticPrivateGamesBucket(env) &&
    loadStaticOperatorRegistrations(env) !== null
  );
}

// Called lazily by existing registry's explicitly named internal RPC only.
// Tables remain private to the same 'games' SQLite object so ownership and
// receipt CAS are atomic. Disabled/default/unconfigured construction performs
// no static SQL. The runtime/origin/creation provisioning remain separate.
export function createConfiguredStaticRegistry(
  storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>,
  env: StaticRegistryWiringEnv,
  runtime?: TrustedStaticRuntime,
  initialize = false,
): StaticRegistryLedger | null {
  if (!staticRegistryConfigured(env, runtime)) return null;
  // Normal read/claim RPCs must not create schema as a side effect (even
  // before signed admission in a future enabled dispatcher). Only explicit
  // trusted operator registration can initialize an entirely absent schema.
  // A partially present schema requires reviewed reconciliation, not repair.
  const tables = storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('static_publish_registrations','static_publish_attempts','static_publish_history')",
    )
    .toArray();
  if (tables.length !== 3 && (!initialize || tables.length !== 0)) return null;
  return new StaticRegistryLedger(
    storage,
    {
      enabled: () => staticRegistryConfigured(env, runtime),
      registration: (gameId) => loadStaticOperatorRegistrations(env)?.get(gameId) ?? null,
      statefulConflict: (gameId) => {
        const reg = loadStaticOperatorRegistrations(env)?.get(gameId);
        const stateful = loadRegistrations(env);
        return (
          !reg || !stateful || stateful.some((s) => s.gameId === gameId || s.repoId === reg.repoId)
        );
      },
    },
    tables.length === 0,
  );
}
