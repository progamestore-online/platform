// Dormant phase 3: no routes, alarms, or production transport are connected.
// Only the documented atomic create-only Worker boundary is implemented.
// Do not substitute legacy PUT /scripts/{name}: it creates OR overwrites.
import { z } from 'zod';
import { parseArtifactManifest } from './artifact-manifest.js';
import { type FirstAssetEntry, firstAssetManifest } from './first-asset-proof.js';
import type { PendingProvisionLedger } from './pending-provision.js';
import { extractArtifact, fetchTrustedArtifact } from './trusted-artifact.js';
import { trustedBuildJobName, trustedBuildRequiredSteps } from './trusted-build-scaffold.js';
import { verifyReleaseInvocation } from './trusted-oidc.js';
import { verifyCompletedBuild } from './trusted-publisher.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const releaseInput = z.strictObject({
  sourceSha: sha,
  buildRunId: positive,
  artifactId: positive,
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
type Pending = ReturnType<PendingProvisionLedger['status']>;
type Policy = Pending['policy'];
type Request = z.infer<typeof releaseInput>;

interface BuildEvidence extends Request {
  releaseRunId: number;
  releaseSha: string;
  proofSha256: string;
  markerSha256: string;
  assetManifestSha256: string;
  assets: readonly Readonly<FirstAssetEntry>[];
}
const verifiedBuilds = new WeakMap<BuildEvidence, string>();
const maxArchive = 4 * 1024 * 1024;
const maxExpanded = 12 * 1024 * 1024;

function verifiedPending(pending: Pending) {
  const [repo, scaffold, owner, caller] = pending.completed;
  if (
    pending.phase !== 'AWAITING_FIRST_RELEASE' ||
    pending.intent ||
    pending.completed.length !== 4 ||
    repo.step !== 'REPOSITORY' ||
    scaffold.step !== 'SCAFFOLD' ||
    owner.step !== 'OWNER' ||
    caller.step !== 'CALLER' ||
    repo.repoId !== caller.repoId ||
    owner.ownerId !== pending.policy.ownerId ||
    caller.buildBlob !== pending.policy.buildBlob ||
    caller.callerBlob !== pending.policy.callerBlob ||
    caller.reusableWorkflowRef !== pending.policy.reusableWorkflowRef
  )
    throw new Error('Pending creation not verified');
  return { repo, caller };
}

/** The App read token must come from the existing game-scoped GitHub App resolver.
 * No legacy fallback or caller-supplied token. All authenticated reads must use
 * the injected trusted transport; no default network fetch in this draft.
 * OIDC is verified by the same pinned real verifier used for current releases.
 */
export async function verifyInitialBuild(
  pending: Pending,
  raw: unknown,
  oidc: string,
  appReadToken: string,
  fetcher: typeof fetch,
  allowGitHubArtifactStoragePool: boolean,
): Promise<BuildEvidence> {
  const input = releaseInput.parse(raw);
  const { repo, caller } = verifiedPending(pending);
  const p = pending.policy;
  // First hosted build must be exactly the source that installed the caller.
  // Skipped or superseded first build remains blocked; no descendant assumption.
  if (
    input.sourceSha !== caller.sourceSha ||
    !appReadToken ||
    allowGitHubArtifactStoragePool !== true
  )
    throw new Error('First build source not admitted');
  const invocation = await verifyReleaseInvocation(oidc, {
    audience: 'pgs-trusted-release',
    repository: p.repository,
    repositoryId: String(repo.repoId),
    repositoryOwnerId: String(p.repoOwnerId),
    subjectMode: 'immutable',
    releaseWorkflowPath: p.callerPath,
    jobWorkflowRef: p.reusableWorkflowRef,
    jobWorkflowSha: p.reusableWorkflowSha,
  });
  if (!invocation || invocation.runId === input.buildRunId || invocation.sha !== caller.sourceSha)
    throw new Error('First release invocation rejected');
  async function read(suffix: string) {
    const r = await fetcher(`https://api.github.com/repos/${p.repository}${suffix}`, {
      headers: {
        Authorization: `Bearer ${appReadToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'progamestore-mcp',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error('First release metadata unavailable');
    return r.json();
  }
  const call = (await read(`/actions/runs/${invocation.runId}`)) as Record<string, unknown>;
  const run = z
    .object({
      id: positive,
      path: z.string(),
      event: z.literal('workflow_run'),
      status: z.literal('in_progress'),
      head_sha: sha,
      head_branch: z.literal('main'),
      repository: z.object({ id: positive }),
      head_repository: z.object({ id: positive }),
    })
    .parse(call);
  const head = z.object({ sha }).parse(await read('/commits/main'));
  const callerBlob = z
    .object({ type: z.literal('file'), path: z.string(), sha })
    .parse(await read(`/contents/${p.callerPath}?ref=${caller.sourceSha}`));
  if (
    run.id !== invocation.runId ||
    run.path !== p.callerPath ||
    run.head_sha !== invocation.sha ||
    run.repository.id !== repo.repoId ||
    run.head_repository.id !== repo.repoId ||
    head.sha !== input.sourceSha ||
    callerBlob.path !== p.callerPath ||
    callerBlob.sha !== p.callerBlob ||
    !(await verifyCompletedBuild(
      p.repository,
      appReadToken,
      { ...input, gameId: p.gameId },
      {
        buildWorkflowPath: p.buildPath,
        buildWorkflowBlobSha: p.buildBlob,
        buildJobName: trustedBuildJobName,
        buildRequiredSteps: [...trustedBuildRequiredSteps],
      },
      fetcher,
    ))
  )
    throw new Error('First release build or caller rejected');
  const artifactPolicy = {
    repo: p.repository,
    repoId: repo.repoId,
    workflowPath: p.buildPath,
    allowGitHubArtifactStoragePool,
  };
  const artifact = await fetchTrustedArtifact(
    artifactPolicy,
    {
      runId: input.buildRunId,
      sha: input.sourceSha,
      artifactName: p.artifactName,
      artifactId: input.artifactId,
      expectedDigest: input.artifactDigest,
      maxBytes: maxArchive,
    },
    appReadToken,
    fetcher,
  );
  if (
    !artifact.ok ||
    artifact.artifactId !== input.artifactId ||
    artifact.digest !== input.artifactDigest
  )
    throw new Error('First artifact rejected');
  const manifest = await parseArtifactManifest(
    await extractArtifact(new Uint8Array(artifact.bytes).buffer, artifactPolicy, maxExpanded),
  );
  const proof = manifest.assets.find((f) => f.path === p.proofPath);
  const marker = manifest.assets.find((f) => f.path === 'pgs-build-id.txt');
  if (
    !proof ||
    !marker ||
    manifest.modules.length !== 1 ||
    manifest.modules[0].path !== p.mainModule ||
    new TextDecoder().decode(marker.bytes) !== `${input.sourceSha}\n`
  )
    throw new Error('First artifact layout rejected');
  const parsedProof = z
    .strictObject({ source_sha: sha, sha256: z.record(z.string(), hash) })
    .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(proof.bytes)));
  const all = new Map([
    ...manifest.modules.map((f) => [`modules/${f.path}`, f.sha256] as const),
    ...manifest.assets
      .filter((f) => f !== proof)
      .map((f) => [`assets/${f.path}`, f.sha256] as const),
  ]);
  if (
    parsedProof.source_sha !== input.sourceSha ||
    Object.keys(parsedProof.sha256).length !== all.size ||
    [...all].some(([path, digest]) => parsedProof.sha256[path] !== digest)
  )
    throw new Error('First artifact proof rejected');
  const assetBytes = await firstAssetManifest(
    manifest.assets.map((f) => ({ path: f.path, size: f.bytes.byteLength, sha256: f.sha256 })),
  );
  const evidence = Object.freeze({
    ...input,
    releaseRunId: invocation.runId,
    releaseSha: invocation.sha,
    proofSha256: proof.sha256,
    markerSha256: marker.sha256,
    assetManifestSha256: assetBytes.sha256,
    assets: assetBytes.entries,
  });
  verifiedBuilds.set(evidence, JSON.stringify(pending));
  return evidence;
}

const workerSchema = z.object({
  id: cfId,
  name: z.string(),
  tags: z.array(z.string()),
  deployed_on: z.null(),
  subdomain: z.object({ enabled: z.literal(false), previews_enabled: z.literal(false) }),
});
type Worker = z.infer<typeof workerSchema>;
interface Inventory {
  // Adapter must read complete authenticated inventory, not infer absence from
  // 404, incomplete page, failed read, guessed DNS, or router fallback.
  workersComplete: boolean;
  routesComplete: boolean;
  workers: { id: string; name: string }[];
  routes: { id: string; pattern: string; script: string | null }[];
}
function routeOverlaps(pattern: string, hostname: string): boolean {
  if (pattern === '*') return true;
  // Conservative: any matching host can conflict with this all-path route.
  // Unsupported patterns block rather than being silently treated as disjoint.
  const host = /^(?:https?:\/\/)?(\*?\.?[a-z0-9.-]+)(?:\/[^?#]*)?$/i
    .exec(pattern)?.[1]
    .toLowerCase();
  if (!host) return true;
  if (!host.includes('*')) return host === hostname;
  const suffix = host.slice(1);
  return !suffix || hostname.endsWith(suffix) || hostname === suffix.replace(/^\./, '');
}
export function assertVacantTarget(policy: Policy, inventory: Inventory) {
  if (
    inventory.workersComplete !== true ||
    inventory.routesComplete !== true ||
    !Array.isArray(inventory.workers) ||
    !Array.isArray(inventory.routes) ||
    inventory.workers.some(
      (w) =>
        !cfId.safeParse(w.id).success ||
        typeof w.name !== 'string' ||
        w.name.toLowerCase() === policy.workerName,
    ) ||
    inventory.routes.some(
      (r) =>
        !cfId.safeParse(r.id).success ||
        typeof r.pattern !== 'string' ||
        routeOverlaps(r.pattern, `${policy.gameId}.progamestore.online`),
    )
  )
    throw new Error('First Worker or route occupancy is uncertain');
}

interface CreateIntent {
  attemptId: string;
  creationId: string;
  gameId: string;
  policy: Policy;
  pendingRevision: number;
  build: BuildEvidence;
}
interface FirstFence {
  // Must CAS the exact pending ledger revision in the same durable transaction;
  // no lease expiry, automatic retry, or generic reset.
  acquire(input: { pending: Pending; build: BuildEvidence }): Promise<CreateIntent | null>;
  assert(intent: CreateIntent): Promise<void>;
  checkpoint(intent: CreateIntent, worker: Worker): Promise<void>;
  verifyEmpty(intent: CreateIntent, worker: Worker): Promise<void>;
  uncertain(intent: CreateIntent): Promise<void>;
}
interface FirstFenceStorage {
  sql: SqlStorage;
  transactionSync<T>(callback: () => T): T;
}
interface StoredIntent {
  intent: CreateIntent;
  phase: 'WRITE_INTENT' | 'ID_CHECKPOINTED' | 'WORKER_RESERVED_NOT_LIVE' | 'RECOVERY_REQUIRED';
  worker: Worker | null;
  revision: number;
}

/** Same Durable Object database as PendingProvisionLedger. A reservation and
 * its audit record are atomic, and the pending ledger revision is checked
 * under the same transaction at acquire and every checkpoint. Never resets. */
export class DurableFirstWorkerFence implements FirstFence {
  private readonly storage: FirstFenceStorage;
  constructor(storage: FirstFenceStorage) {
    this.storage = storage;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS first_worker_provision (
      game_id TEXT PRIMARY KEY, creation_id TEXT UNIQUE NOT NULL, worker_id TEXT UNIQUE,
      revision INTEGER NOT NULL, state TEXT NOT NULL
    )`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS first_worker_provision_audit (
      creation_id TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(creation_id, revision)
    )`);
  }
  private pending(intent: CreateIntent, exactPending?: Pending) {
    const row = this.storage.sql
      .exec<{ state: string; revision: number }>(
        'SELECT state, revision FROM pending_provision_targets WHERE game_id=? AND creation_id=?',
        intent.gameId,
        intent.creationId,
      )
      .toArray()[0];
    if (
      !row ||
      row.revision !== intent.pendingRevision ||
      (exactPending && row.state !== JSON.stringify(exactPending))
    )
      throw new Error('Pending reservation changed');
    const pending = JSON.parse(row.state) as Pending;
    const { caller } = verifiedPending(pending);
    if (
      JSON.stringify(pending.policy) !== JSON.stringify(intent.policy) ||
      caller.sourceSha !== intent.build.sourceSha
    )
      throw new Error('Pending reservation changed');
  }
  private get(intent: CreateIntent): StoredIntent {
    const row = this.storage.sql
      .exec<{ state: string }>(
        'SELECT state FROM first_worker_provision WHERE game_id=? AND creation_id=?',
        intent.gameId,
        intent.creationId,
      )
      .toArray()[0];
    if (!row) throw new Error('First provision fence missing');
    const state = JSON.parse(row.state) as StoredIntent;
    if (JSON.stringify(state.intent) !== JSON.stringify(intent))
      throw new Error('First provision fence changed');
    return state;
  }
  private audit(state: StoredIntent) {
    this.storage.sql.exec(
      'INSERT INTO first_worker_provision_audit VALUES(?,?,?)',
      state.intent.creationId,
      state.revision,
      JSON.stringify(state),
    );
  }
  private write(old: StoredIntent, phase: StoredIntent['phase'], worker: Worker | null) {
    const state = { ...old, phase, worker, revision: old.revision + 1 };
    const changed = this.storage.sql
      .exec<{ revision: number }>(
        'UPDATE first_worker_provision SET worker_id=?,revision=?,state=? WHERE game_id=? AND revision=? RETURNING revision',
        worker?.id ?? null,
        state.revision,
        JSON.stringify(state),
        old.intent.gameId,
        old.revision,
      )
      .toArray();
    if (changed.length !== 1) throw new Error('First provision fence changed');
    this.audit(state);
  }
  async acquire({
    pending,
    build,
  }: {
    pending: Pending;
    build: BuildEvidence;
  }): Promise<CreateIntent | null> {
    return this.storage.transactionSync(() => {
      const { caller } = verifiedPending(pending);
      if (
        verifiedBuilds.get(build) !== JSON.stringify(pending) ||
        caller.sourceSha !== build.sourceSha
      )
        throw new Error('Pending release source mismatch');
      const intent = {
        attemptId: crypto.randomUUID(),
        gameId: pending.policy.gameId,
        creationId: pending.policy.creationId,
        policy: pending.policy,
        pendingRevision: pending.revision,
        build,
      };
      this.pending(intent, pending);
      // Both first-create strategies share one same-DO permanent fence.
      if (
        this.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='wfp_stateful_first_intents'",
          )
          .toArray().length &&
        this.storage.sql
          .exec(
            'SELECT game_id FROM wfp_stateful_first_intents WHERE game_id=? OR creation_id=?',
            intent.gameId,
            intent.creationId,
          )
          .toArray().length
      )
        return null;

      if (
        this.storage.sql
          .exec('SELECT game_id FROM first_worker_provision WHERE game_id=?', intent.gameId)
          .toArray().length
      )
        return null;
      const state: StoredIntent = { intent, worker: null, revision: 0, phase: 'WRITE_INTENT' };
      this.storage.sql.exec(
        'INSERT INTO first_worker_provision VALUES(?,?,NULL,?,?)',
        intent.gameId,
        intent.creationId,
        state.revision,
        JSON.stringify(state),
      );
      this.audit(state);
      return intent;
    });
  }
  async assert(intent: CreateIntent) {
    this.storage.transactionSync(() => {
      this.pending(intent);
      if (this.get(intent).phase !== 'WRITE_INTENT')
        throw new Error('First provision not writable');
    });
  }
  async checkpoint(intent: CreateIntent, worker: Worker) {
    this.storage.transactionSync(() => {
      this.pending(intent);
      const old = this.get(intent);
      if (
        old.phase !== 'WRITE_INTENT' ||
        old.worker ||
        worker.name !== intent.policy.workerName ||
        worker.tags.length !== 1 ||
        worker.tags[0] !== `pgs-provision-${intent.attemptId}`
      )
        throw new Error('First provision check failed');
      this.write(old, 'ID_CHECKPOINTED', workerSchema.parse(worker));
    });
  }
  async verifyEmpty(intent: CreateIntent, worker: Worker) {
    this.storage.transactionSync(() => {
      this.pending(intent);
      const old = this.get(intent);
      if (
        old.phase !== 'ID_CHECKPOINTED' ||
        JSON.stringify(old.worker) !== JSON.stringify(workerSchema.parse(worker))
      )
        throw new Error('First provision Worker ID changed');
      this.write(old, 'WORKER_RESERVED_NOT_LIVE', worker);
    });
  }
  async uncertain(intent: CreateIntent) {
    this.storage.transactionSync(() => {
      const old = this.get(intent);
      if (old.phase === 'WORKER_RESERVED_NOT_LIVE' || old.phase === 'RECOVERY_REQUIRED') return;
      // Still retain the lock if current policy has drifted.
      this.write(old, 'RECOVERY_REQUIRED', old.worker);
    });
  }
}
interface CreateOnlyProvider {
  inventory(policy: Policy): Promise<Inventory>;
  // Must implement exclusively GA POST /accounts/{account_id}/workers/workers;
  // 409 conflict never becomes adoption. No PUT or fallback.
  createOnly(policy: Policy, tag: string): Promise<unknown>;
  // Must independently GET exact immutable Worker ID, confirm no versions,
  // deployments, DO namespaces or routes, and recheck its name and tag.
  readEmptyById(policy: Policy, workerId: string): Promise<unknown>;
}
const brokerAuthority = z.strictObject({
  enabled: z.literal(true),
  accountId: cfId,
  zoneId: cfId,
  // These describe the required independently verified operator grants; they
  // do not grant permission, create credentials or store secret material.
  provisionCredentialMode: z.literal('separate-central-provisioner'),
  updateCredentialMode: z.literal('separate-central-updater'),
  allowGitHubArtifactStoragePool: z.literal(true),
});
interface FirstBrokerAuthority {
  operatorConfig(gameId: string): unknown;
  gameScopedAppReadToken(gameId: string): Promise<string | null>;
}
function assertBrokerAuthority(authority: FirstBrokerAuthority, policy: Policy) {
  const config = brokerAuthority.safeParse(authority.operatorConfig(policy.gameId));
  if (
    !config.success ||
    config.data.accountId !== policy.accountId ||
    config.data.zoneId !== policy.zoneId
  )
    throw new Error('First provision authority not configured');
}
// No operational provider implementation or default transport is installed.
// The only permitted effect in this draft is a mocked create-only request.
export async function reserveFirstWorker(
  ledger: Pick<PendingProvisionLedger, 'status'>,
  gameId: string,
  creationId: string,
  raw: unknown,
  oidc: string,
  authority: FirstBrokerAuthority,
  fetcher: typeof fetch,
  fence: FirstFence,
  provider: CreateOnlyProvider,
) {
  const pending = ledger.status(gameId, creationId);
  const p = pending.policy;
  assertBrokerAuthority(authority, p);
  const appReadToken = await authority.gameScopedAppReadToken(gameId);
  if (!appReadToken) throw new Error('Game-scoped GitHub App unavailable');
  const build = await verifyInitialBuild(pending, raw, oidc, appReadToken, fetcher, true);
  assertVacantTarget(p, await provider.inventory(p));
  const intent = await fence.acquire({ pending, build });
  if (!intent) throw new Error('First provision already fenced');
  try {
    if (
      intent.creationId !== creationId ||
      intent.gameId !== gameId ||
      intent.pendingRevision !== pending.revision ||
      JSON.stringify(intent.policy) !== JSON.stringify(p) ||
      JSON.stringify(intent.build) !== JSON.stringify(build) ||
      !z.string().uuid().safeParse(intent.attemptId).success
    )
      throw new Error('First provision fence mismatched');
    // Re-read authoritative policy and occupancy immediately before the atomic
    // create-only POST. A foreign simultaneous create is rejected by provider 409.
    if (JSON.stringify(ledger.status(gameId, creationId)) !== JSON.stringify(pending))
      throw new Error('Pending provision policy changed');
    await fence.assert(intent);
    assertVacantTarget(p, await provider.inventory(p));
    const main = await fetcher(`https://api.github.com/repos/${p.repository}/commits/main`, {
      headers: {
        Authorization: `Bearer ${appReadToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'progamestore-mcp',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!main.ok || z.object({ sha }).parse(await main.json()).sha !== build.sourceSha)
      throw new Error('First release source moved');
    assertBrokerAuthority(authority, p);
    await fence.assert(intent);
    const tag = `pgs-provision-${intent.attemptId}`;
    const worker = workerSchema.parse(await provider.createOnly(p, tag));
    if (worker.name !== p.workerName || worker.tags.length !== 1 || worker.tags[0] !== tag)
      throw new Error('Created Worker identity mismatch');
    // Persist returned immutable provider ID before any readback; response loss
    // without an ID checkpoint stays locked, not adopted by name or tag.
    await fence.checkpoint(intent, worker);
    const evidence = z
      .strictObject({
        worker: workerSchema,
        versionsComplete: z.literal(true),
        versions: z.array(z.unknown()).length(0),
        deploymentsComplete: z.literal(true),
        deployments: z.array(z.unknown()).length(0),
        namespacesComplete: z.literal(true),
        namespaces: z.array(z.unknown()).length(0),
      })
      .parse(await provider.readEmptyById(p, worker.id));
    const read = evidence.worker;
    const after = await provider.inventory(p);
    const matched = after.workers.filter(
      (w) => w.id === worker.id || w.name.toLowerCase() === p.workerName,
    );
    if (
      matched.length !== 1 ||
      matched[0].id !== worker.id ||
      matched[0].name !== p.workerName ||
      JSON.stringify(read) !== JSON.stringify(worker)
    )
      throw new Error('Created Worker readback mismatch');
    assertVacantTarget(p, { ...after, workers: after.workers.filter((w) => w.id !== worker.id) });
    if (JSON.stringify(ledger.status(gameId, creationId)) !== JSON.stringify(pending))
      throw new Error('Pending provision policy changed');
    assertBrokerAuthority(authority, p);
    await fence.verifyEmpty(intent, read);
    return {
      status: 'WORKER_RESERVED_NOT_LIVE' as const,
      workerId: read.id,
      next: 'BLOCKED_PROVIDER_BOUNDARY' as const,
    };
  } catch (error) {
    await fence.uncertain(intent);
    throw error;
  }
}

/** Pure read-only plan. No asset upload/activation/route mutation is exposed;
 * their remaining identity/atomicity boundaries must be reviewed before adding
 * transport. Only genuine exact public proof + route + DO namespace after
 * activation may atomically initialize the dynamic registration and receipt.
 */
export function firstWorkerReadOnlyPlan(policy: Policy) {
  return {
    workerCreate: {
      method: 'POST',
      path: `/accounts/${policy.accountId}/workers/workers`,
      body: { name: policy.workerName, subdomain: { enabled: false, previews_enabled: false } },
    },
    initialVersion: {
      mainModule: policy.mainModule,
      compatibilityDate: policy.compatibilityDate,
      compatibilityFlags: [],
      bindings: [
        { type: 'assets', name: 'ASSETS' },
        { type: 'durable_object_namespace', name: policy.binding, class_name: policy.className },
      ],
      migrations: { new_tag: policy.migrationTag, new_sqlite_classes: [policy.className] },
      assetConfig: {
        html_handling: 'auto-trailing-slash',
        not_found_handling: 'single-page-application',
        run_worker_first: false,
      },
    },
    blocked: [
      'NAME_BASED_ASSET_SESSION',
      'ROUTE_CREATE_CONFLICT_SEMANTICS',
      'UPDATE_CREDENTIAL_ADMISSION',
      'ATOMIC_FIRST_RECEIPT',
    ],
    requiredReadback: {
      routePattern: policy.routePattern,
      localClass: policy.className,
      localBinding: policy.binding,
      markerPath: 'pgs-build-id.txt',
      proofPath: policy.proofPath,
      activePercentage: 100,
    },
    ready: false,
  } as const;
}
