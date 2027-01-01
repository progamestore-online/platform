import { decodeJwt } from 'jose';
import { parseArtifactManifest } from './artifact-manifest.js';
import type { VerifiedArtifactStore } from './artifact-store.js';
import { uploadCloudflareAssets } from './cloudflare-assets.js';
import { createAssetVersionMetadata } from './cloudflare-version-metadata.js';
import type { ReleaseAcquisitionResult } from './game-registry.js';
import { ProviderPublishError, type ProviderPublishStage } from './provider-publish-error.js';
import { extractArtifact } from './trusted-artifact.js';
import { verifyTrustedOidc } from './trusted-oidc.js';

/** All values must be obtained from trusted registration, not the token or request. */
export interface OidcVerifyOptions {
  audience: string;
  repository: string;
  repositoryId: string;
  ref: string;
  jobWorkflowRef: string;
  jobWorkflowSha: string;
  expectedSha: string;
}

/** Loaded by the server from trusted registration, never from a release request. */
export type OidcPolicy = Omit<OidcVerifyOptions, 'expectedSha'>;

export interface OidcClaims {
  iss: string;
  aud: string;
  exp: number;
  nbf: number;
  repository: string;
  repository_id: string;
  ref: string;
  job_workflow_ref: string;
  job_workflow_sha: string;
  event_name: string;
  sha: string;
}

/** Standalone verification only; not connected to deployment. */
export async function verifyOidcToken(jwt: string, opts: OidcVerifyOptions): Promise<OidcClaims> {
  if (
    !opts ||
    !(await verifyTrustedOidc(jwt, {
      audience: opts.audience,
      repository: opts.repository,
      repositoryId: opts.repositoryId,
      ref: opts.ref,
      jobWorkflowRef: opts.jobWorkflowRef,
      jobWorkflowSha: opts.jobWorkflowSha,
      buildSha: opts.expectedSha,
    }))
  )
    throw new Error('OIDC token or registered policy verification failed');
  const claims = decodeJwt(jwt);
  if (claims.aud !== opts.audience) throw new Error('OIDC audience mismatch');
  return claims as unknown as OidcClaims;
}

/** Trusted publisher contract. Providers are platform-owned; game builds receive no deploy credential. */
export interface ReleaseTarget {
  gameId: string;
  ownerId: string;
  repo: string;
  template: string;
  repoId: number;
}
export interface ReleaseEvidence {
  versionId: string;
  routeId: string;
  artifactId: number;
  runId: number;
  artifactDigest: string;
  proofPath: string;
  proofSha256: string;
}
export interface ReleaseReceipt {
  sha: string;
  deploymentId: string;
  deployedAt: string;
  source: 'automatic';
  evidence?: ReleaseEvidence;
}
export interface ReceiptKV {
  put(key: string, value: string): Promise<void>;
  get(key: string): Promise<string | null>;
}
export interface DurableReceiptRecord {
  deploymentId?: string;
  attemptId?: string;
  workerName: string;
  scriptHash: string;
  routeId: string;
  timestamp: string;
  status: 'success' | 'failure';
  errorMessage?: string;
}
export class DurableReceiptStore {
  private readonly kv: ReceiptKV;
  constructor(kv: ReceiptKV) {
    this.kv = kv;
  }
  async write(receipt: DurableReceiptRecord): Promise<void> {
    const key =
      receipt.status === 'success' && receipt.deploymentId && !receipt.attemptId
        ? `receipt:${receipt.deploymentId}`
        : receipt.status === 'failure' && receipt.attemptId && !receipt.deploymentId
          ? `receipt-attempt:${receipt.attemptId}`
          : null;
    if (!key) throw new Error('Receipt identifier required');
    await this.kv.put(key, JSON.stringify(receipt));
  }
  async get(deploymentId: string): Promise<DurableReceiptRecord | null> {
    const value = await this.kv.get(`receipt:${deploymentId}`);
    return value === null ? null : (JSON.parse(value) as DurableReceiptRecord);
  }
}
export interface ReleaseState extends ReleaseTarget {
  phase: 'CREATED' | 'DEPLOYING' | 'DEPLOYED' | 'RECOVERY_REQUIRED';
  artifactSha: string | null;
  receipt: ReleaseReceipt | null;
  error: string | null;
  attemptId?: string | null;
  leaseExpiresAt?: number | null;
  pendingEvidence?: ReleaseEvidence | null;
  hasPriorReceipt?: boolean;
  recoveryPredecessor?: ReleaseReceipt | null;
  restoredRecoveryFloorSha?: string | null;
}
export interface ReleaseStore {
  getRelease(gameId: string): Promise<ReleaseState | null>;
  beginRelease(
    gameId: string,
    ownerId: string,
    sha: string,
    expectedPrevious?: ReleaseReceipt,
    expectedRecoveryFloorSha?: string | null,
  ): Promise<ReleaseAcquisitionResult>;
  finishRelease(
    gameId: string,
    sha: string,
    attemptId: string,
    receipt: ReleaseReceipt,
  ): Promise<void>;
  failRelease(gameId: string, sha: string, attemptId: string): Promise<void>;
}
export interface TrustedReleaseProvider {
  /** Must verify an artifact from the normal successful build for this repository and SHA. */
  validateArtifact(target: ReleaseTarget, sha: string): Promise<{ sha: string }>;
  /** Must be idempotent for the supplied game and SHA, including after a lost response. */
  deploy(
    target: ReleaseTarget & { workerName: string; route: string; binding: string },
    sha: string,
  ): Promise<{
    deploymentId: string;
    versionId: string;
    routeId: string;
    sha: string;
    scriptHash: string;
    deployedAt: string;
  }>;
  verifyLive(
    target: ReleaseTarget,
    sha: string,
    evidence: { deploymentId: string; versionId: string; routeId: string },
  ): Promise<boolean>;
}

/** Registered independently of the release request. */
export interface RegisteredTarget {
  accountId: string;
  workerName: string;
  zoneId: string;
  routePattern: string;
  routeId?: string;
  bindings: string[];
  /** Exact resource identities supplied by independent platform registration. */
  bindingResources?: RegisteredBinding[];
  mainModule?: string;
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  assetConfig?: {
    html_handling: 'auto-trailing-slash' | 'force-trailing-slash' | 'drop-trailing-slash' | 'none';
    not_found_handling: 'none' | '404-page' | 'single-page-application';
    run_worker_first: boolean | string[];
  };
}

export type RegisteredBinding =
  | { name: string; type: 'kv_namespace'; namespace_id: string }
  | {
      name: string;
      type: 'durable_object_namespace';
      class_name: string;
      script_name: string;
      /** Independently verified, provider-assigned namespace identity; never an upload field. */
      namespace_id: string;
    }
  | { name: string; type: 'service'; service: string; environment: string; entrypoint?: string }
  | { name: string; type: 'assets' }
  | { name: string; type: 'secret_text' };

/** A comparison only: Cloudflare does not document the ETag as a bundle SHA-256 proof. */
export async function inspectVersionHash(
  target: Pick<RegisteredTarget, 'accountId' | 'workerName'>,
  versionId: string,
  deploymentId: string,
  bundle: Uint8Array,
  token: string,
  fetcher: typeof fetch,
): Promise<
  { ok: true; versionId: string; deploymentId: string; localSha256: string } | { ok: false }
> {
  try {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      !/^[a-f0-9]{32}$/.test(target.accountId) ||
      !/^[a-z0-9_][a-z0-9_-]*$/.test(target.workerName) ||
      !uuid.test(versionId) ||
      !uuid.test(deploymentId) ||
      versionId.toLowerCase() === deploymentId.toLowerCase() ||
      !token ||
      bundle.byteLength === 0 ||
      bundle.byteLength > 20 * 1024 * 1024
    )
      return { ok: false };
    const localSha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bundle))),
      (byte) => byte.toString(16).padStart(2, '0'),
    ).join('');
    const url = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/workers/scripts/${target.workerName}/versions/${versionId}`;
    const response = await fetcher(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return { ok: false };
    const body = (await response.json()) as {
      success?: unknown;
      result?: { id?: unknown; resources?: { script?: { etag?: unknown } } };
    };
    if (
      body.success !== true ||
      body.result?.id !== versionId ||
      body.result.resources?.script?.etag !== localSha256
    )
      return { ok: false };
    return { ok: true, versionId, deploymentId, localSha256 };
  } catch {
    return { ok: false };
  }
}

export function canonicalBindings(
  bindings: RegisteredBinding[],
  readbackWorker?: string,
): string | null {
  if (!Array.isArray(bindings)) return null;
  const result: string[] = [];
  for (const binding of bindings) {
    if (!binding || typeof binding.name !== 'string' || !binding.name) return null;
    let identity: string[];
    switch (binding.type) {
      case 'kv_namespace':
        identity = [binding.name, binding.type, binding.namespace_id];
        break;
      case 'durable_object_namespace': {
        // A provider read from this exact Worker omits script_name for its own
        // Durable Object. Never normalize a missing registration field or an
        // explicitly different Worker, environment or dispatch namespace.
        if (
          !/^[a-f0-9]{32}$/.test(binding.namespace_id) ||
          'environment' in binding ||
          'dispatch_namespace' in binding
        )
          return null;
        const script = binding.script_name === undefined ? readbackWorker : binding.script_name;
        if (!script) return null;
        identity = [binding.name, binding.type, binding.class_name, script, binding.namespace_id];
        break;
      }
      case 'service':
        identity = [
          binding.name,
          binding.type,
          binding.service,
          binding.environment,
          binding.entrypoint ?? '',
        ];
        if (binding.entrypoint !== undefined && !binding.entrypoint) return null;
        break;
      case 'assets':
        identity = [binding.name, binding.type];
        break;
      case 'secret_text':
        if (Object.keys(binding).some((key) => key !== 'name' && key !== 'type')) return null;
        identity = [binding.name, binding.type];
        break;
      default:
        return null;
    }
    if (
      identity.some(
        (value, i) =>
          typeof value !== 'string' || (!value && !(binding.type === 'service' && i === 4)),
      )
    )
      return null;
    result.push(JSON.stringify(identity));
  }
  if (new Set(bindings.map((binding) => binding.name)).size !== bindings.length) return null;
  return JSON.stringify(result.sort());
}

/** Fixed classification only; no response body, URL, or exception text. */
type PublicAssetReadCode =
  | 'PUBLIC_PROOF_INVALID'
  | 'PUBLIC_PROOF_NETWORK'
  | 'PUBLIC_PROOF_HTTP'
  | 'PUBLIC_PROOF_SIZE';
export class PublicAssetReadError extends Error {
  readonly code: PublicAssetReadCode;
  constructor(code: PublicAssetReadCode) {
    super(code);
    this.code = code;
  }
}

/** Runtime defaults are fixed; shorter values are injectable by in-process tests only. */
export interface ReadbackTiming {
  maxWaitMs: number;
  initialDelayMs: number;
}
function readbackSignal(deadline?: number): AbortSignal {
  const remaining = deadline === undefined ? 10_000 : Math.min(10_000, deadline - Date.now());
  if (remaining <= 0) throw new Error('Readback deadline elapsed');
  return AbortSignal.timeout(Math.ceil(remaining));
}

/** Provider transport used by the verified, fenced trusted publisher. */
export class CloudflareWorkerProvider {
  private readonly credential: string;
  private readonly registered: RegisteredTarget;
  private readonly fetchFn: typeof fetch;
  private readonly readbackTiming: ReadbackTiming;
  constructor(
    credential: string,
    registered: RegisteredTarget,
    fetchFn: typeof fetch = globalThis.fetch,
    timing: ReadbackTiming = { maxWaitMs: 30_000, initialDelayMs: 250 },
  ) {
    if (
      !Number.isSafeInteger(timing.maxWaitMs) ||
      timing.maxWaitMs < 1 ||
      timing.maxWaitMs > 30_000 ||
      !Number.isSafeInteger(timing.initialDelayMs) ||
      timing.initialDelayMs < 1 ||
      timing.initialDelayMs > 5_000
    )
      throw new Error('Invalid readback timing');
    this.readbackTiming = { ...timing };
    this.credential = credential;
    this.registered = {
      ...registered,
      bindings: [...registered.bindings],
      compatibilityFlags: registered.compatibilityFlags
        ? [...registered.compatibilityFlags]
        : undefined,
      bindingResources: registered.bindingResources?.map((binding) => ({ ...binding })),
      assetConfig: registered.assetConfig
        ? {
            ...registered.assetConfig,
            run_worker_first: Array.isArray(registered.assetConfig.run_worker_first)
              ? [...registered.assetConfig.run_worker_first]
              : registered.assetConfig.run_worker_first,
          }
        : undefined,
    };
    // Workers native fetch is a brand-checked global. Calling an unbound native
    // function as a class property throws Illegal invocation in workerd.
    this.fetchFn = (input, init) => fetchFn(input, init);
  }

  async verifyTarget(target: RegisteredTarget): Promise<{ ok: boolean; error?: string }> {
    const r = this.registered;
    const names = (v: string[]) => [...v].sort();
    if (
      !r.accountId ||
      !r.workerName ||
      !r.zoneId ||
      !r.routePattern ||
      !Array.isArray(r.bindings) ||
      !Array.isArray(target.bindings) ||
      new Set(r.bindings).size !== r.bindings.length ||
      target.accountId !== r.accountId ||
      target.workerName !== r.workerName ||
      target.zoneId !== r.zoneId ||
      target.routePattern !== r.routePattern ||
      target.routeId !== r.routeId ||
      JSON.stringify(names(target.bindings)) !== JSON.stringify(names(r.bindings))
    )
      return { ok: false, error: 'Registered target mismatch' };
    if (
      r.mainModule !== target.mainModule ||
      r.compatibilityDate !== target.compatibilityDate ||
      JSON.stringify(r.compatibilityFlags ?? null) !==
        JSON.stringify(target.compatibilityFlags ?? null)
    )
      return { ok: false, error: 'Registered version identity mismatch' };
    if (JSON.stringify(r.assetConfig ?? null) !== JSON.stringify(target.assetConfig ?? null))
      return { ok: false, error: 'Registered asset routing mismatch' };
    const registeredResources = canonicalBindings(r.bindingResources ?? []);
    const requestedResources = canonicalBindings(target.bindingResources ?? []);
    if (
      registeredResources === null ||
      registeredResources !== requestedResources ||
      JSON.stringify(names((r.bindingResources ?? []).map((binding) => binding.name))) !==
        JSON.stringify(names(r.bindings))
    )
      return { ok: false, error: 'Registered binding identities unavailable or mismatched' };
    return { ok: true };
  }

  /** Construct version metadata from registered values only; does not invoke Cloudflare. */
  async createAssetMetadata(target: RegisteredTarget, completionJwt: string) {
    if (!(await this.verifyTarget(target)).ok) throw new Error('Registered target mismatch');
    const r = this.registered;
    if (
      !r.mainModule ||
      !r.compatibilityDate ||
      !r.compatibilityFlags ||
      !r.bindingResources ||
      !r.assetConfig
    )
      throw new Error('Registered version identity unavailable');
    return createAssetVersionMetadata(
      {
        mainModule: r.mainModule,
        workerName: r.workerName,
        compatibilityDate: r.compatibilityDate,
        compatibilityFlags: r.compatibilityFlags,
        bindings: r.bindingResources,
        assetConfig: r.assetConfig,
      },
      completionJwt,
    );
  }

  private hasDurableObject(): boolean {
    return (this.registered.bindingResources ?? []).some(
      (b) => b.type === 'durable_object_namespace',
    );
  }

  private hasInheritedSecret(): boolean {
    return (this.registered.bindingResources ?? []).some((b) => b.type === 'secret_text');
  }

  private matchesBindingReadback(bindings: RegisteredBinding[]): boolean {
    const r = this.registered;
    const actual = canonicalBindings(bindings, r.workerName);
    return (
      actual !== null &&
      actual === canonicalBindings(r.bindingResources ?? []) &&
      JSON.stringify(bindings.map((b) => b.name).sort()) === JSON.stringify([...r.bindings].sort())
    );
  }

  /** Read current script settings or active version resources and route association before any upload. */
  async verifyDeployedTarget(deadline?: number): Promise<boolean> {
    const r = this.registered;
    try {
      if (!this.credential || !(await this.verifyTarget(r)).ok) return false;
      const get = async (url: string): Promise<any> => {
        const response = await this.fetchFn(url, {
          headers: { Authorization: `Bearer ${this.credential}` },
          redirect: 'error',
          signal: readbackSignal(deadline),
        });
        if (!response.ok) throw new Error('Cloudflare preflight failed');
        const body: any = await response.json();
        if (body?.success !== true) throw new Error('Cloudflare preflight failed');
        return body;
      };
      const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(r.accountId)}/workers/scripts/${encodeURIComponent(r.workerName)}`;
      if (this.hasDurableObject() || this.hasInheritedSecret()) {
        // The active version's resources expose the actual DO namespace identity.
        // Never substitute a settings binding name or infer an ID from class/script.
        const deployments = await get(`${base}/deployments`);
        const active = deployments.result?.deployments?.[0];
        const versionId = active?.versions?.[0]?.version_id;
        if (
          active?.strategy !== 'percentage' ||
          !Array.isArray(active.versions) ||
          active.versions.length !== 1 ||
          active.versions[0].percentage !== 100 ||
          typeof versionId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(versionId)
        )
          return false;
        const version = await get(`${base}/versions/${versionId}`);
        if (
          version.result?.id !== versionId ||
          !this.matchesBindingReadback(version.result?.resources?.bindings)
        )
          return false;
      } else {
        const settings = await get(`${base}/settings`);
        if (!this.matchesBindingReadback(settings.result?.bindings)) return false;
      }
      const routes = await get(
        `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(r.zoneId)}/workers/routes`,
      );
      if (
        !Array.isArray(routes.result) ||
        (routes.result_info && routes.result_info.total_pages > 1)
      )
        return false;
      const matching = routes.result.filter((route: any) => route?.pattern === r.routePattern);
      return (
        matching.length === 1 &&
        matching[0].script === r.workerName &&
        (!r.routeId || matching[0].id === r.routeId)
      );
    } catch {
      return false;
    }
  }

  /** Independently verify the active Cloudflare deployment and public source marker. */
  async verifyCurrentDeployment(
    evidence: {
      versionId: string;
      deploymentId: string;
      routeId: string;
      sha: string;
    },
    deadline?: number,
  ): Promise<boolean> {
    const r = this.registered;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const route = /^([a-z][a-z0-9-]{0,46}[a-z0-9])\.progamestore\.online\/\*$/.exec(r.routePattern);
    if (
      !this.credential ||
      !/^[a-f0-9]{32}$/.test(r.accountId) ||
      !/^[a-f0-9]{32}$/.test(r.zoneId) ||
      !route ||
      !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(r.workerName) ||
      !r.routeId ||
      r.routeId !== evidence.routeId ||
      !uuid.test(evidence.versionId) ||
      !uuid.test(evidence.deploymentId) ||
      evidence.versionId.toLowerCase() === evidence.deploymentId.toLowerCase() ||
      !/^[a-f0-9]{40}$/.test(evidence.sha)
    )
      return false;
    try {
      if (!(await this.verifyDeployedTarget(deadline))) return false;
      const headers = { Authorization: `Bearer ${this.credential}` };
      const base = `https://api.cloudflare.com/client/v4/accounts/${r.accountId}/workers/scripts/${r.workerName}`;
      const get = async (url: string) => {
        const response = await this.fetchFn(url, {
          headers,
          redirect: 'error',
          signal: readbackSignal(deadline),
        });
        if (!response.ok) throw new Error('Cloudflare verification failed');
        const body = (await response.json()) as { success?: unknown; result?: unknown };
        if (body.success !== true) throw new Error('Cloudflare verification failed');
        return body.result;
      };
      const routeResult = (await get(
        `https://api.cloudflare.com/client/v4/zones/${r.zoneId}/workers/routes/${encodeURIComponent(r.routeId)}`,
      )) as { id?: unknown; pattern?: unknown; script?: unknown };
      if (
        routeResult?.id !== r.routeId ||
        routeResult.pattern !== r.routePattern ||
        routeResult.script !== r.workerName
      )
        return false;
      const version = (await get(`${base}/versions/${evidence.versionId}`)) as {
        id?: unknown;
        resources?: { bindings?: RegisteredBinding[] };
      };
      if (
        version?.id !== evidence.versionId ||
        ((this.hasDurableObject() || this.hasInheritedSecret()) &&
          !this.matchesBindingReadback(version.resources?.bindings ?? []))
      )
        return false;
      const deployments = (await get(`${base}/deployments`)) as {
        deployments?: Array<{
          id?: unknown;
          strategy?: unknown;
          versions?: Array<{ version_id?: unknown; percentage?: unknown }>;
        }>;
      };
      const active = deployments?.deployments?.[0];
      if (
        active?.id !== evidence.deploymentId ||
        active.strategy !== 'percentage' ||
        !Array.isArray(active.versions) ||
        active.versions.length !== 1 ||
        active.versions[0]?.version_id !== evidence.versionId ||
        active.versions[0]?.percentage !== 100
      )
        return false;
      const marker = await this.fetchFn(
        `https://${route[1]}.progamestore.online/pgs-build-id.txt`,
        {
          headers: { 'Cache-Control': 'no-cache' },
          redirect: 'error',
          signal: readbackSignal(deadline),
        },
      );
      if (!marker.ok || !marker.body) return false;
      const reader = marker.body.getReader();
      const bytes: number[] = [];
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        if (bytes.length + part.value.length > 41) {
          await reader.cancel();
          return false;
        }
        bytes.push(...part.value);
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
      return text === evidence.sha || text === `${evidence.sha}\n`;
    } catch {
      return false;
    }
  }

  /** Recover only an actual deployment of the version recorded before an
   * activation attempt. Never submit another deployment during recovery. */
  async recoverCurrentDeployment(versionId: string, sha: string): Promise<string | null> {
    const r = this.registered;
    if (
      !this.credential ||
      !/^[a-f0-9]{32}$/.test(r.accountId) ||
      !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(r.workerName) ||
      !r.routeId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(versionId)
    )
      return null;
    try {
      const res = await this.fetchFn(
        `https://api.cloudflare.com/client/v4/accounts/${r.accountId}/workers/scripts/${r.workerName}/deployments`,
        {
          headers: { Authorization: `Bearer ${this.credential}` },
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as {
        success?: unknown;
        result?: { deployments?: Array<{ id?: unknown }> };
      };
      const deploymentId = body.result?.deployments?.[0]?.id;
      if (body.success !== true || typeof deploymentId !== 'string') return null;
      return (await this.verifyCurrentDeployment({
        versionId,
        deploymentId,
        routeId: r.routeId,
        sha,
      }))
        ? deploymentId
        : null;
    } catch {
      return null;
    }
  }

  /** Hash a bounded public asset on the registered route, without provider credentials. */
  async publicAssetHash(path: string): Promise<string | null> {
    if (
      !/^[A-Za-z0-9_./-]{1,240}$/.test(path) ||
      path.split('/').some((part) => !part || part === '.' || part === '..') ||
      !/^([a-z][a-z0-9-]{0,46}[a-z0-9])\.progamestore\.online\/\*$/.test(
        this.registered.routePattern,
      )
    )
      throw new PublicAssetReadError('PUBLIC_PROOF_INVALID');
    const url = `https://${this.registered.routePattern.slice(0, -2)}/${path}`;
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        headers: { 'Cache-Control': 'no-cache' },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new PublicAssetReadError('PUBLIC_PROOF_NETWORK');
    }
    if (response.status === 404) return null;
    if (!response.ok || !response.body) throw new PublicAssetReadError('PUBLIC_PROOF_HTTP');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 5 * 1024 * 1024) {
        await reader.cancel();
        throw new PublicAssetReadError('PUBLIC_PROOF_SIZE');
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  }

  /** Legacy multipart inheritance is from the latest uploaded version, not necessarily live.
   * Check the authoritative API ordering and exact active identity immediately before use.
   * No secret value is requested or transferred. Reject all unactivated version drift. */
  private async verifySecretInheritance(
    expected?: { deploymentId: string; versionId: string },
    uploadedId?: string,
  ): Promise<{ deploymentId: string; versionId: string }> {
    const r = this.registered;
    const base = `https://api.cloudflare.com/client/v4/accounts/${r.accountId}/workers/scripts/${r.workerName}`;
    const get = async (path: string) => {
      const response = await this.fetchFn(base + path, {
        headers: { Authorization: `Bearer ${this.credential}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error('Inheritance read unavailable');
      const body = (await response.json()) as { success?: boolean; result?: unknown };
      if (body.success !== true) throw new Error('Inheritance read unavailable');
      return body.result;
    };
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const d = (await get('/deployments')) as {
      deployments?: Array<{
        id: string;
        strategy: string;
        versions?: Array<{ version_id: string; percentage: number }>;
      }>;
    };
    const active = d?.deployments?.[0];
    const versionId = active?.versions?.[0]?.version_id;
    if (
      !active ||
      !uuid.test(active.id) ||
      active.strategy !== 'percentage' ||
      active.versions?.length !== 1 ||
      active.versions[0].percentage !== 100 ||
      !versionId ||
      !uuid.test(versionId) ||
      active.id === versionId ||
      (expected && (expected.deploymentId !== active.id || expected.versionId !== versionId))
    )
      throw new Error('Active inheritance source drift');
    const latest = (await get('/versions?page=1&per_page=1&deployable=false')) as {
      items?: Array<{ id: string }>;
    };
    const expectedLatest = uploadedId ?? versionId;
    if (
      !Array.isArray(latest?.items) ||
      latest.items.length !== 1 ||
      latest.items[0].id !== expectedLatest
    )
      throw new Error('Latest inheritance source drift');
    for (const id of new Set([versionId, expectedLatest])) {
      const v = (await get(`/versions/${id}`)) as {
        id: string;
        resources?: { bindings?: RegisteredBinding[] };
      };
      if (v?.id !== id || !this.matchesBindingReadback(v.resources?.bindings ?? []))
        throw new Error('Inherited binding identity drift');
    }
    return { deploymentId: active.id, versionId };
  }

  /** Transport for an already authenticated, fenced attempt. */
  async publishVerified(
    store: VerifiedArtifactStore,
    attemptId: string,
    expectedDigest: string,
    sourceSha: string,
    changedAsset: { path: string; previousSha256: string | null },
    beforeActivate?: (versionId: string) => Promise<void>,
    beforeProviderWrite?: () => Promise<void>,
  ): Promise<{ versionId: string; deploymentId: string; routeId: string }> {
    const r = this.registered;
    let stage: ProviderPublishStage = 'VERIFY_TARGET';
    try {
      if (
        !this.credential ||
        !/^sha256:[a-f0-9]{64}$/.test(expectedDigest) ||
        !/^[a-f0-9]{40}$/.test(sourceSha) ||
        !/^[a-f0-9]{32}$/.test(r.accountId) ||
        !/^[a-f0-9]{32}$/.test(r.zoneId) ||
        !/^([a-z][a-z0-9-]{0,46}[a-z0-9])\.progamestore\.online\/\*$/.test(r.routePattern) ||
        !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(r.workerName) ||
        !r.routeId ||
        !changedAsset ||
        (changedAsset.previousSha256 !== null &&
          !/^[a-f0-9]{64}$/.test(changedAsset.previousSha256)) ||
        !(await this.verifyTarget(r)).ok
      )
        throw new Error('Invalid verified release');
      stage = 'STORE_RELOAD';
      const loaded = await store.load(attemptId, expectedDigest);
      stage = 'ARTIFACT_REVALIDATE';
      const files = await extractArtifact(new Uint8Array(loaded.archive).buffer, {
        repo: '',
        repoId: 0,
        workflowPath: '',
      });
      const parsed = await parseArtifactManifest(files);
      const asset = parsed.assets.find((file) => file.path === changedAsset.path);
      const marker = parsed.assets.find((file) => file.path === 'pgs-build-id.txt');
      const markerText = marker ? new TextDecoder().decode(marker.bytes) : '';
      if (
        !asset ||
        (markerText !== sourceSha && markerText !== `${sourceSha}\n`) ||
        asset.sha256 === changedAsset.previousSha256 ||
        !parsed.modules.some((file) => file.path === r.mainModule)
      )
        throw new Error('Missing changed asset or main module');
      stage = 'ACTIVE_TARGET_PREFLIGHT';
      if (!(await this.verifyDeployedTarget()))
        throw new Error('Cloudflare target verification failed');
      const inheritance = this.hasInheritedSecret()
        ? await this.verifySecretInheritance()
        : undefined;
      stage = 'VERSION_METADATA';
      // Validate all version metadata before the first provider write.
      await this.createAssetMetadata(r, 'preflight-only');
      stage = 'ASSET_MANIFEST';
      const completion = await uploadCloudflareAssets(
        r,
        this.credential,
        parsed.assets,
        this.fetchFn,
        beforeProviderWrite,
      );
      stage = 'VERSION_METADATA';
      const metadata = await this.createAssetMetadata(r, completion);
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      for (const file of parsed.modules) {
        form.append(
          file.path,
          new Blob([new Uint8Array(file.bytes)], {
            // Cloudflare multipart distinguishes Worker ES modules from browser
            // JavaScript assets. Preserve asset MIME separately.
            type: /\.m?js$/i.test(file.path) ? 'application/javascript+module' : file.contentType,
          }),
          file.path,
        );
      }
      const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(r.accountId)}/workers/scripts/${encodeURIComponent(r.workerName)}`;
      const post = async (url: string, body: BodyInit, contentType?: string) => {
        const response = await this.fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.credential}`,
            ...(contentType ? { 'Content-Type': contentType } : {}),
          },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new ProviderPublishError(stage, response.status);
        const result = (await response.json()) as { success?: unknown; result?: { id?: unknown } };
        if (
          result.success !== true ||
          typeof result.result?.id !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.result.id)
        )
          throw new Error('Invalid Cloudflare response');
        return result.result.id;
      };
      stage = 'VERSION_UPLOAD';
      if (inheritance) await this.verifySecretInheritance(inheritance);
      if (beforeProviderWrite) await beforeProviderWrite();
      const versionId = await post(
        `${base}/versions${inheritance ? '?bindings_inherit=strict' : ''}`,
        form,
      );
      stage = 'ACTIVE_TARGET_AFTER_UPLOAD';
      // Uploading a version does not change traffic. Re-read the active DO
      // namespace after the upload too, before the final main/fence assertion.
      if ((this.hasDurableObject() || inheritance) && !(await this.verifyDeployedTarget()))
        throw new Error('Cloudflare binding identity changed');
      if (inheritance) await this.verifySecretInheritance(inheritance, versionId);
      // Reconfirm the lease and current source immediately before changing traffic.
      stage = 'VERSION_CHECKPOINT';
      if (beforeActivate) await beforeActivate(versionId);
      if (inheritance) await this.verifySecretInheritance(inheritance, versionId);
      stage = 'ACTIVATION';
      if (beforeProviderWrite) await beforeProviderWrite();
      const deploymentId = await post(
        `${base}/deployments`,
        JSON.stringify({
          strategy: 'percentage',
          versions: [{ version_id: versionId, percentage: 100 }],
        }),
        'application/json',
      );
      // Cloudflare's edge may briefly serve the previous deployment after a
      // successful activation. Poll only reads, never upload or activate again.
      const deadline = Date.now() + this.readbackTiming.maxWaitMs;
      let delay = this.readbackTiming.initialDelayMs;
      for (;;) {
        try {
          stage = 'DEPLOYMENT_READBACK';
          if (
            !(await this.verifyCurrentDeployment(
              { versionId, deploymentId, routeId: r.routeId, sha: sourceSha },
              deadline,
            ))
          )
            throw new ProviderPublishError(stage);
          stage = 'PUBLIC_ASSET_READBACK';
          const host = r.routePattern.slice(0, -2);
          const response = await this.fetchFn(`https://${host}/${asset.path}`, {
            headers: { 'Cache-Control': 'no-cache' },
            redirect: 'error',
            signal: readbackSignal(deadline),
          });
          if (!response.ok || !response.body)
            throw new ProviderPublishError(stage, response.status);
          const reader = response.body.getReader();
          let offset = 0;
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            if (
              offset + part.value.length > asset.bytes.length ||
              (part.value as Uint8Array).some(
                (byte: number, index: number) => byte !== asset.bytes[offset + index],
              )
            ) {
              await reader.cancel();
              throw new ProviderPublishError(stage);
            }
            offset += part.value.length;
          }
          if (offset !== asset.bytes.length || Date.now() > deadline)
            throw new ProviderPublishError(stage);
          return { versionId, deploymentId, routeId: r.routeId };
        } catch (error) {
          if (Date.now() + delay >= deadline) throw error;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          delay = Math.min(delay * 2, 5_000);
        }
      }
    } catch (error) {
      if (error instanceof ProviderPublishError) throw error;
      throw new ProviderPublishError(stage);
    }
  }

  async deploy(
    target: RegisteredTarget,
    zipBytes: Uint8Array,
    expectedDigest: string,
  ): Promise<{
    success: boolean;
    deployedAt: string;
    workerName: string;
    accountId: string;
    zoneId: string;
    digest: string;
    error?: string;
  }> {
    let digest = '';
    const base = () => ({
      deployedAt: new Date().toISOString(),
      workerName: target.workerName,
      accountId: target.accountId,
      zoneId: this.registered.zoneId,
      digest,
    });
    const check = await this.verifyTarget(target);
    if (!check.ok) return { ...base(), success: false, error: check.error };
    if (!(await this.verifyDeployedTarget()))
      return { ...base(), success: false, error: 'Cloudflare target verification failed' };
    // Binding names alone cannot safely reconstruct resource bindings for upload.
    if (this.registered.bindings.length)
      return { ...base(), success: false, error: 'Binding preservation unavailable' };
    const archive = new Uint8Array(zipBytes).buffer;
    let files: Map<string, Uint8Array>;
    try {
      files = await extractArtifact(archive, { repo: '', repoId: 0, workflowPath: '' });
    } catch {
      return { ...base(), success: false, error: 'Invalid artifact archive' };
    }
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', archive));
    digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (expectedDigest !== digest && expectedDigest !== `sha256:${digest}`)
      return { ...base(), success: false, error: 'Artifact digest mismatch' };
    const mainModule = [...files.keys()].find((k) => k.endsWith('.mjs') || k.endsWith('.js'));
    if (!mainModule) return { ...base(), success: false, error: 'Missing JavaScript module' };
    // Publication is intentionally disabled until a trusted deployment adapter is implemented.
    return { ...base(), success: false, error: 'Cloudflare deployment disabled' };
  }
}
const bindings: Record<string, string> = {
  'template-realtime': 'ROOM',
  'template-turn-based': 'GAME',
  'template-3d-persistent': 'WORLD',
};

/** Read-only Cloudflare preflight. Publication remains disabled until artifact and target policy are wired. */
export async function inspectCloudflareWorker(
  gameId: string,
  accountId: string,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  if (
    !/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/.test(gameId) ||
    accountId !== 'c1089bfcc43c1c6c2aa89e584e86f0bc' ||
    !token
  )
    return false;
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/pro${gameId}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetcher(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      // Never retry client errors, including rate limits; only a transient server error.
      if (response.ok) return true;
      if (response.status < 500 || response.status > 599) return false;
    } catch {
      return false;
    }
  }
  return false;
}
/** No production provider is wired: the platform must authenticate artifact provenance and isolate credentials. */
export async function trustedRelease(
  store: ReleaseStore,
  provider: TrustedReleaseProvider,
  policy: OidcPolicy,
  request: {
    gameId: string;
    ownerId: string;
    sha: string;
    workerName: string;
    route: string;
    binding: string;
    oidcToken: string;
  },
  receiptStore: DurableReceiptStore,
): Promise<ReleaseReceipt | Exclude<ReleaseAcquisitionResult, { status: 'ACQUIRED' }>> {
  const claims = await verifyOidcToken(request.oidcToken, { ...policy, expectedSha: request.sha });
  const current = await store.getRelease(request.gameId);
  if (
    !current ||
    current.ownerId !== request.ownerId ||
    current.gameId !== request.gameId ||
    current.repo !== policy.repository ||
    String(current.repoId) !== policy.repositoryId ||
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
  const acquisition = await store.beginRelease(request.gameId, request.ownerId, request.sha);
  if (acquisition.status === 'COMPLETED') return acquisition.receipt;
  if (acquisition.status !== 'ACQUIRED') return acquisition;
  const attemptId = acquisition.attemptId;
  let receipt: ReleaseReceipt;
  let routeId = '';
  let scriptHash = '';
  try {
    const deployed = await provider.deploy(
      { ...target, workerName: request.workerName, route: request.route, binding: request.binding },
      request.sha,
    );
    if (
      deployed.sha !== request.sha ||
      !deployed.deploymentId ||
      !deployed.versionId ||
      deployed.versionId === deployed.deploymentId ||
      !deployed.routeId ||
      !/^[a-f0-9]{64}$/.test(deployed.scriptHash) ||
      !deployed.deployedAt ||
      !Number.isFinite(Date.parse(deployed.deployedAt)) ||
      !(await provider.verifyLive(target, request.sha, {
        deploymentId: deployed.deploymentId,
        versionId: deployed.versionId,
        routeId: deployed.routeId,
      }))
    )
      throw new Error('Deployment verification failed');
    routeId = deployed.routeId;
    scriptHash = deployed.scriptHash;
    receipt = {
      sha: claims.sha,
      deploymentId: deployed.deploymentId,
      deployedAt: deployed.deployedAt,
      source: 'automatic',
    };
  } catch (error) {
    // Failure identifiers refer to attempts, not Cloudflare deployment IDs.
    await receiptStore.write({
      attemptId,
      workerName: request.workerName,
      scriptHash: '',
      routeId: '',
      timestamp: new Date().toISOString(),
      status: 'failure',
      errorMessage: 'Trusted deployment failed',
    });
    // A provider error may follow an external write. Keep the attempt locked until
    // a trusted recovery process reconciles provider state.
    throw error;
  }
  await store.finishRelease(request.gameId, request.sha, attemptId, receipt);
  await receiptStore.write({
    deploymentId: receipt.deploymentId,
    workerName: request.workerName,
    scriptHash,
    routeId,
    timestamp: receipt.deployedAt,
    status: 'success',
  });
  return receipt;
}

/** The publisher is unavailable until registration and the full verification chain are wired. */
export function unavailableTrustedPublisher(enabled?: string): Response {
  return Response.json(
    {
      error:
        enabled === 'true'
          ? 'Trusted publisher is not configured'
          : 'Trusted publisher is disabled',
    },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  );
}
