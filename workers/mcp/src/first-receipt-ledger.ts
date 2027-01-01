// Dormant phase 4. No GameRegistry/MCP/publisher integration, no provider transport.
// The mandatory PROVIDER_EFFECTS_VERIFIED checkpoint has no writer in this draft:
// the safe asset/route boundaries are still unresolved. Only tests seed this row.
import { z } from 'zod';
import { firstAssetEntriesSchema, firstAssetManifest } from './first-asset-proof.js';
import { assertVacantTarget, verifyInitialBuild } from './first-provision-broker.js';
import type { PendingProvisionLedger } from './pending-provision.js';
import { trustedBuildJobName, trustedBuildRequiredSteps } from './trusted-build-scaffold.js';
import { loadRegistrations, type PublisherConfig, type Registration } from './trusted-publisher.js';
import type { ReleaseReceipt } from './trusted-release.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const uuid = z.string().uuid();
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/)
  .refine((s) => Number.isFinite(Date.parse(s)));
const gameIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
type Pending = ReturnType<PendingProvisionLedger['status']>;
type Policy = Pending['policy'];
type Build = Awaited<ReturnType<typeof verifyInitialBuild>>;
const buildSchema = z.strictObject({
  sourceSha: sha,
  buildRunId: positive,
  artifactId: positive,
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  releaseRunId: positive,
  releaseSha: sha,
  proofSha256: hash,
  markerSha256: hash,
  assetManifestSha256: hash,
  assets: firstAssetEntriesSchema,
});
const checkpointSchema = z.strictObject({
  gameId: gameIdSchema,
  creationId: uuid,
  attemptId: uuid,
  pendingRevision: positive,
  workerRevision: positive,
  workerId: cfId,
  build: buildSchema,
  versionId: uuid,
  deploymentId: uuid,
  deployedAt: timestamp,
  routeId: cfId,
  namespaceId: cfId,
  assetManifestSha256: hash,
});
type Checkpoint = z.infer<typeof checkpointSchema>;
type CheckpointRow = { phase: string; revision: number; state: string };
interface VerifiedFinalization {
  pending: Pending;
  row: CheckpointRow;
  checkpoint: Checkpoint;
  registration: Registration;
  build: Build;
}
// Internal one-shot brand, minted only after actual OIDC/artifact verification
// and independent provider/public readbacks, never from caller input.
const verifiedFinalizations = new WeakMap<VerifiedFinalization, string>();
const authoritySchema = z.strictObject({
  enabled: z.literal(true),
  accountId: cfId,
  zoneId: cfId,
  workerId: cfId,
  routeId: cfId,
  updateCredentialMode: z.literal('separate-central-updater'),
  updateCredentialAccess: z.literal('verified-for-exact-worker'),
  allowGitHubArtifactStoragePool: z.literal(true),
});
interface Authority {
  staticConfig(): Pick<PublisherConfig, 'TRUSTED_PUBLISHER_REGISTRATIONS'>;
  operatorConfig(gameId: string): unknown;
  gameScopedAppReadToken(gameId: string): Promise<string | null>;
}
// Normalized read-only provider observations, obtained independently by an
// eventual authenticated adapter (not from game source, HTTP body or proof claims).
// The adapter must check HTTP success, redirect rejection, complete inventories,
// exact account/zone IDs and immutable Worker/version IDs before returning these.
interface FirstProviderReadback {
  ownerWorkerById(accountId: string, workerId: string): Promise<unknown>;
  versionById(accountId: string, workerId: string, versionId: string): Promise<unknown>;
  completeVersionHistory(accountId: string, workerId: string): Promise<unknown>;
  completeDeploymentHistory(accountId: string, workerId: string): Promise<unknown>;
  completeRouteInventory(zoneId: string): Promise<unknown>;
  completeNamespaceInventory(accountId: string, workerId: string): Promise<unknown>;
  // Stream at most maxBytes from this exact URL, no redirects/auth forwarding.
  publicAsset(url: string, maxBytes: number): Promise<unknown>;
}
const workerReadback = z.strictObject({
  accountId: cfId,
  id: cfId,
  name: z.string(),
  tags: z.array(z.string()),
  deployedAt: timestamp,
  workersDevEnabled: z.literal(false),
  previewsEnabled: z.literal(false),
});
const assetConfig = z.strictObject({
  html_handling: z.literal('auto-trailing-slash'),
  not_found_handling: z.literal('single-page-application'),
  run_worker_first: z.literal(false),
});
const bindingSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('assets'), name: z.literal('ASSETS') }),
  z.strictObject({
    type: z.literal('durable_object_namespace'),
    name: z.string(),
    class_name: z.string(),
    script_name: z.string().optional(),
    namespace_id: cfId,
  }),
]);
const versionReadback = z.strictObject({
  accountId: cfId,
  workerId: cfId,
  id: uuid,
  number: z.literal(1),
  mainModule: z.literal('worker.js'),
  compatibilityDate: z.literal('2026-05-01'),
  compatibilityFlags: z.array(z.string()).length(0),
  migrationTag: z.literal('v1'),
  assetConfig,
  // PGS canonical digest normalized independently from verified asset bytes;
  // never copy the opaque Cloudflare hash or the checkpoint into this field.
  assetManifestSha256: hash,
  bindings: z.array(bindingSchema).length(2),
  modules: z
    .array(
      z.strictObject({
        name: z.literal('worker.js'),
        contentType: z.literal('application/javascript+module'),
        bytes: z.instanceof(Uint8Array),
      }),
    )
    .length(1),
});
const versionHistory = z.strictObject({
  accountId: cfId,
  workerId: cfId,
  complete: z.literal(true),
  versions: z.array(z.strictObject({ id: uuid, number: z.literal(1) })).length(1),
});
const deploymentHistory = z.strictObject({
  accountId: cfId,
  workerId: cfId,
  complete: z.literal(true),
  deployments: z
    .array(
      z.strictObject({
        id: uuid,
        createdAt: timestamp,
        versions: z.array(z.strictObject({ id: uuid, percentage: z.literal(100) })).length(1),
      }),
    )
    .length(1),
});
const routeInventory = z.strictObject({
  zoneId: cfId,
  complete: z.literal(true),
  routes: z
    .array(z.strictObject({ id: cfId, pattern: z.string(), script: z.string().nullable() }))
    .max(10000),
});
const namespaceInventory = z.strictObject({
  accountId: cfId,
  workerId: cfId,
  complete: z.literal(true),
  namespaces: z
    .array(
      z.strictObject({
        id: cfId,
        workerId: cfId,
        className: z.string(),
        storage: z.literal('sqlite'),
      }),
    )
    .length(1),
});
const httpAsset = z.strictObject({
  url: z.string(),
  status: z.literal(200),
  redirected: z.literal(false),
  bytes: z.instanceof(Uint8Array),
});
async function sha256(bytes: Uint8Array) {
  const result = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer),
  );
  return Array.from(result, (b) => b.toString(16).padStart(2, '0')).join('');
}
function exactWorker(worker: z.infer<typeof workerReadback>, p: Policy, c: Checkpoint) {
  return (
    worker.accountId === p.accountId &&
    worker.id === c.workerId &&
    worker.name === p.workerName &&
    worker.tags.length === 1 &&
    worker.tags[0] === `pgs-provision-${c.attemptId}` &&
    worker.deployedAt === c.deployedAt
  );
}

async function verifyProvider(p: Policy, c: Checkpoint, provider: FirstProviderReadback) {
  const before = workerReadback.parse(await provider.ownerWorkerById(p.accountId, c.workerId));
  if (!exactWorker(before, p, c)) throw new Error('First immutable Worker readback mismatch');
  const version = versionReadback.parse(
    await provider.versionById(p.accountId, c.workerId, c.versionId),
  );
  const local = version.bindings.find((b) => b.type === 'durable_object_namespace');
  if (
    version.accountId !== p.accountId ||
    version.workerId !== c.workerId ||
    version.id !== c.versionId ||
    version.assetManifestSha256 !== c.assetManifestSha256 ||
    !version.bindings.some((b) => b.type === 'assets') ||
    !local ||
    local.name !== p.binding ||
    local.class_name !== p.className ||
    (local.script_name !== undefined && local.script_name !== p.workerName) ||
    local.namespace_id !== c.namespaceId
  )
    throw new Error('First version or bindings mismatch');
  const versions = versionHistory.parse(
    await provider.completeVersionHistory(p.accountId, c.workerId),
  );
  if (
    versions.accountId !== p.accountId ||
    versions.workerId !== c.workerId ||
    versions.versions[0].id !== c.versionId
  )
    throw new Error('First version history mismatch');
  const history = deploymentHistory.parse(
    await provider.completeDeploymentHistory(p.accountId, c.workerId),
  );
  const deployment = history.deployments[0];
  if (
    history.accountId !== p.accountId ||
    history.workerId !== c.workerId ||
    deployment.id !== c.deploymentId ||
    deployment.createdAt !== c.deployedAt ||
    deployment.versions[0].id !== c.versionId
  )
    throw new Error('First 100% deployment mismatch');
  const routes = routeInventory.parse(await provider.completeRouteInventory(p.zoneId));
  const matches = routes.routes.filter((r) => r.id === c.routeId || r.pattern === p.routePattern);
  if (
    routes.zoneId !== p.zoneId ||
    matches.length !== 1 ||
    matches[0].id !== c.routeId ||
    matches[0].pattern !== p.routePattern ||
    matches[0].script !== p.workerName
  )
    throw new Error('First route mismatch');
  assertVacantTarget(p, {
    workersComplete: true,
    workers: [],
    routesComplete: true,
    routes: routes.routes.filter((r) => r.id !== c.routeId),
  });
  const namespaces = namespaceInventory.parse(
    await provider.completeNamespaceInventory(p.accountId, c.workerId),
  );
  const namespace = namespaces.namespaces[0];
  if (
    namespaces.accountId !== p.accountId ||
    namespaces.workerId !== c.workerId ||
    namespace.workerId !== c.workerId ||
    namespace.id !== c.namespaceId ||
    namespace.className !== p.className
  )
    throw new Error('First local namespace mismatch');
  const host = `https://${p.gameId}.progamestore.online`;
  // Verify *every* expected actual ZIP asset by exact served bytes, including
  // the proof itself. The archive establishes the full path/size/hash set; a
  // mutually agreeing checkpoint/native provider hash is insufficient.
  const expectedManifest = await firstAssetManifest(c.build.assets);
  if (
    expectedManifest.sha256 !== c.build.assetManifestSha256 ||
    expectedManifest.sha256 !== c.assetManifestSha256 ||
    expectedManifest.sha256 !== version.assetManifestSha256
  )
    throw new Error('First asset manifest not bound to verified ZIP');
  const observed = [];
  let marker: Uint8Array | undefined, proof: Uint8Array | undefined;
  for (const expected of expectedManifest.entries) {
    const url = `${host}/${expected.path}?sha=${c.build.sourceSha}`;
    const asset = httpAsset.parse(await provider.publicAsset(url, expected.size));
    if (asset.url !== url || asset.bytes.byteLength !== expected.size)
      throw new Error('First public asset path or size mismatch');
    const actualHash = await sha256(asset.bytes);
    if (actualHash !== expected.sha256) throw new Error('First public asset digest mismatch');
    observed.push({ path: expected.path, size: asset.bytes.byteLength, sha256: actualHash });
    if (expected.path === 'pgs-build-id.txt') marker = asset.bytes;
    if (expected.path === p.proofPath) proof = asset.bytes;
  }
  if (
    (await firstAssetManifest(observed)).sha256 !== expectedManifest.sha256 ||
    !marker ||
    !proof ||
    marker.byteLength > 64 ||
    proof.byteLength > 128 * 1024 ||
    new TextDecoder().decode(marker) !==
      `${c.build.sourceSha}
` ||
    (await sha256(marker)) !== c.build.markerSha256 ||
    (await sha256(proof)) !== c.build.proofSha256
  )
    throw new Error('First public marker or full asset proof mismatch');
  const content = z
    .strictObject({ source_sha: sha, sha256: z.record(z.string(), hash) })
    .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(proof)));
  const mod = version.modules[0];
  if (
    content.source_sha !== c.build.sourceSha ||
    content.sha256['assets/pgs-build-id.txt'] !== c.build.markerSha256 ||
    mod.bytes.byteLength === 0 ||
    mod.bytes.byteLength > 5 * 1024 * 1024 ||
    (await sha256(mod.bytes)) !== content.sha256[`modules/${p.mainModule}`]
  )
    throw new Error('First compiled module proof mismatch');
  // Verify immutable identity again after public reads so a replaced worker or
  // changed active deployment cannot silently inherit this receipt.
  const after = workerReadback.parse(await provider.ownerWorkerById(p.accountId, c.workerId));
  const finalHistory = deploymentHistory.parse(
    await provider.completeDeploymentHistory(p.accountId, c.workerId),
  );
  const finalVersions = versionHistory.parse(
    await provider.completeVersionHistory(p.accountId, c.workerId),
  );
  if (
    !exactWorker(after, p, c) ||
    JSON.stringify(history) !== JSON.stringify(finalHistory) ||
    JSON.stringify(versions) !== JSON.stringify(finalVersions)
  )
    throw new Error('First deployment drifted during verification');
  const finalRoutes = routeInventory.parse(await provider.completeRouteInventory(p.zoneId));
  if (JSON.stringify(routes) !== JSON.stringify(finalRoutes))
    throw new Error('First route drifted during verification');
  const finalNamespaces = namespaceInventory.parse(
    await provider.completeNamespaceInventory(p.accountId, c.workerId),
  );
  if (JSON.stringify(namespaces) !== JSON.stringify(finalNamespaces))
    throw new Error('First namespace drifted during verification');
}

interface Storage {
  sql: SqlStorage;
  transactionSync<T>(callback: () => T): T;
}
interface FirstRecord {
  workerId: string;
  creationId: string;
  ownerId: string;
  attemptId: string;
  registration: Registration;
  firstReceipt: ReleaseReceipt;
}
function collisions(a: Registration, b: Registration): boolean {
  return (
    a.gameId === b.gameId ||
    a.repoId === b.repoId ||
    (a.target.accountId === b.target.accountId && a.target.workerName === b.target.workerName) ||
    a.target.routePattern === b.target.routePattern ||
    (a.target.zoneId === b.target.zoneId && a.target.routeId === b.target.routeId) ||
    a.target.bindingResources.some(
      (x) =>
        x.type === 'durable_object_namespace' &&
        b.target.bindingResources.some(
          (y) => y.type === 'durable_object_namespace' && x.namespace_id === y.namespace_id,
        ),
    )
  );
}
function registered(p: Policy, c: Checkpoint, repoId: number): Registration {
  const candidate = {
    gameId: p.gameId,
    repoId,
    repoOwnerId: p.repoOwnerId,
    oidcSubjectMode: 'immutable',
    audience: 'https://mcp.progamestore.online/release',
    jobWorkflowRef: p.reusableWorkflowRef,
    jobWorkflowSha: p.reusableWorkflowSha,
    releaseWorkflowPath: p.callerPath,
    buildWorkflowPath: p.buildPath,
    buildWorkflowBlobSha: p.buildBlob,
    buildJobName: trustedBuildJobName,
    buildRequiredSteps: [...trustedBuildRequiredSteps],
    artifactName: p.artifactName,
    proofPath: p.proofPath,
    allowGitHubArtifactStoragePool: true,
    target: {
      accountId: p.accountId,
      zoneId: p.zoneId,
      workerName: p.workerName,
      routeId: c.routeId,
      routePattern: p.routePattern,
      bindings: ['ASSETS', p.binding],
      bindingResources: [
        { type: 'assets', name: 'ASSETS' },
        {
          type: 'durable_object_namespace',
          name: p.binding,
          class_name: p.className,
          script_name: p.workerName,
          namespace_id: c.namespaceId,
        },
      ],
      mainModule: p.mainModule,
      compatibilityDate: p.compatibilityDate,
      compatibilityFlags: [],
      assetConfig: {
        html_handling: 'auto-trailing-slash',
        not_found_handling: 'single-page-application',
        run_worker_first: false,
      },
    },
  };
  const parsed = loadRegistrations({
    TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([candidate]),
  });
  if (!parsed || parsed.length !== 1) throw new Error('First registration invalid');
  return parsed[0];
}
function receipt(p: Policy, c: Checkpoint): ReleaseReceipt {
  return {
    sha: c.build.sourceSha,
    deploymentId: c.deploymentId,
    deployedAt: c.deployedAt,
    source: 'automatic',
    evidence: {
      versionId: c.versionId,
      routeId: c.routeId,
      artifactId: c.build.artifactId,
      runId: c.build.buildRunId,
      artifactDigest: c.build.artifactDigest,
      proofPath: p.proofPath,
      proofSha256: c.build.proofSha256,
    },
  };
}
const receiptSchema = z.strictObject({
  sha,
  deploymentId: uuid,
  deployedAt: timestamp,
  source: z.literal('automatic'),
  evidence: z.strictObject({
    versionId: uuid,
    routeId: cfId,
    artifactId: positive,
    runId: positive,
    artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    proofPath: z.literal('pgs-release-proof.json'),
    proofSha256: hash,
  }),
});
const recordSchema = z.strictObject({
  workerId: cfId,
  creationId: uuid,
  ownerId: z.string().min(1).max(256),
  attemptId: uuid,
  registration: z.unknown(),
  firstReceipt: receiptSchema,
});
const recordFromJson = (raw: string): FirstRecord => {
  const data = recordSchema.parse(JSON.parse(raw));
  const reg = loadRegistrations({
    TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([data.registration]),
  });
  if (
    !reg ||
    reg.length !== 1 ||
    data.firstReceipt.evidence.routeId !== reg[0].target.routeId ||
    data.firstReceipt.evidence.proofPath !== reg[0].proofPath
  )
    throw new Error('Dynamic registration invalid');
  return { ...data, registration: reg[0] };
};

export class FirstReceiptLedger {
  private readonly storage: Storage;
  private readonly pending: Pick<PendingProvisionLedger, 'status'>;
  private readonly authority: Authority;
  private readonly provider: FirstProviderReadback;
  constructor(
    storage: Storage,
    pending: Pick<PendingProvisionLedger, 'status'>,
    authority: Authority,
    provider: FirstProviderReadback,
  ) {
    this.storage = storage;
    this.pending = pending;
    this.authority = authority;
    this.provider = provider;
    // Future provider broker must persist exact fenced positive effect here,
    // under reviewed safe boundaries. NO method to manufacture it exists.
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS first_provider_publication (
      game_id TEXT PRIMARY KEY, creation_id TEXT NOT NULL UNIQUE, phase TEXT NOT NULL,
      revision INTEGER NOT NULL,state TEXT NOT NULL
    )`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS dynamic_release_registrations (
      game_id TEXT PRIMARY KEY, repo_id INTEGER UNIQUE NOT NULL, worker_id TEXT UNIQUE NOT NULL,
      worker_key TEXT UNIQUE NOT NULL, route_key TEXT UNIQUE NOT NULL, namespace_id TEXT UNIQUE NOT NULL,
      state TEXT NOT NULL
    )`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS first_receipt_audit (
      creation_id TEXT PRIMARY KEY, attempt_id TEXT UNIQUE NOT NULL, provider_revision INTEGER NOT NULL,
      state TEXT NOT NULL
    )`);
  }
  private statics() {
    const regs = loadRegistrations(this.authority.staticConfig());
    if (!regs) throw new Error('Static registry unavailable');
    return regs;
  }
  private assertAuthority(p: Policy, c: Checkpoint) {
    const op = authoritySchema.parse(this.authority.operatorConfig(p.gameId));
    if (
      op.accountId !== p.accountId ||
      op.zoneId !== p.zoneId ||
      op.workerId !== c.workerId ||
      op.routeId !== c.routeId
    )
      throw new Error('First receipt operator authority mismatched');
  }
  private providerRow(gameId: string, creationId: string): CheckpointRow {
    const row = this.storage.sql
      .exec<CheckpointRow>(
        'SELECT phase,revision,state FROM first_provider_publication WHERE game_id=? AND creation_id=?',
        gameId,
        creationId,
      )
      .toArray()[0];
    if (
      !row ||
      !Number.isSafeInteger(row.revision) ||
      row.revision <= 0 ||
      !['PROVIDER_EFFECTS_VERIFIED', 'FINALIZED'].includes(row.phase)
    )
      throw new Error('First provider effects not verified');
    return row;
  }
  private assertOwner(p: Policy, repoId: number) {
    const rows = this.storage.sql
      .exec<{ repoId: number; ownerId: string; repo: string; template: string; state: string }>(
        `SELECT c.repo_id AS repoId,c.owner_id AS ownerId,g.repo,c.template,c.state
       FROM creations c JOIN games g ON g.id=c.game_id AND g.owner_id=c.owner_id
       WHERE c.game_id=? AND c.creation_id=? AND c.owner_step IN ('done','already')`,
        p.gameId,
        p.creationId,
      )
      .toArray();
    if (
      rows.length !== 1 ||
      rows[0].repoId !== repoId ||
      rows[0].ownerId !== p.ownerId ||
      rows[0].repo !== p.repository ||
      rows[0].template !== p.template ||
      rows[0].state !== 'complete'
    )
      throw new Error('First receipt owner or repo changed');
  }
  private checkpoint(pending: Pending, row: CheckpointRow, build?: Build): Checkpoint {
    const p = pending.policy,
      c = checkpointSchema.parse(JSON.parse(row.state));
    const worker = this.storage.sql
      .exec<{ state: string; revision: number; workerId: string }>(
        'SELECT state,revision,worker_id AS workerId FROM first_worker_provision WHERE game_id=? AND creation_id=?',
        p.gameId,
        p.creationId,
      )
      .toArray()[0];
    if (!worker) throw new Error('First Worker fence missing');
    const w = z
      .object({
        phase: z.literal('WORKER_RESERVED_NOT_LIVE'),
        revision: positive,
        intent: z.object({
          attemptId: uuid,
          creationId: uuid,
          gameId: gameIdSchema,
          pendingRevision: positive,
          policy: z.unknown(),
          build: buildSchema,
        }),
        worker: z.object({ id: cfId, name: z.string(), tags: z.array(z.string()) }),
      })
      .parse(JSON.parse(worker.state));
    const actual = this.storage.sql
      .exec<{ state: string; revision: number }>(
        'SELECT state,revision FROM pending_provision_targets WHERE game_id=? AND creation_id=?',
        p.gameId,
        p.creationId,
      )
      .toArray()[0];
    const [repo, , , caller] = pending.completed;
    if (
      !actual ||
      actual.state !== JSON.stringify(pending) ||
      actual.revision !== pending.revision ||
      pending.phase !== 'AWAITING_FIRST_RELEASE' ||
      pending.intent ||
      pending.completed.length !== 4 ||
      repo.step !== 'REPOSITORY' ||
      caller.step !== 'CALLER' ||
      caller.sourceSha !== c.build.sourceSha ||
      c.gameId !== p.gameId ||
      c.creationId !== p.creationId ||
      c.pendingRevision !== pending.revision ||
      w.intent.gameId !== p.gameId ||
      w.intent.creationId !== p.creationId ||
      w.intent.pendingRevision !== pending.revision ||
      JSON.stringify(w.intent.policy) !== JSON.stringify(p) ||
      w.intent.attemptId !== c.attemptId ||
      c.workerRevision !== worker.revision ||
      w.revision !== worker.revision ||
      w.worker.id !== worker.workerId ||
      c.workerId !== w.worker.id ||
      w.worker.name !== p.workerName ||
      w.worker.tags.length !== 1 ||
      w.worker.tags[0] !== `pgs-provision-${c.attemptId}` ||
      JSON.stringify(w.intent.build) !== JSON.stringify(c.build) ||
      (build && JSON.stringify(build) !== JSON.stringify(c.build)) ||
      c.assetManifestSha256 !== c.build.assetManifestSha256 ||
      c.versionId === c.deploymentId
    )
      throw new Error('First receipt fence mismatched');
    this.assertOwner(p, repo.repoId);
    this.assertAuthority(p, c);
    return c;
  }
  private dynamicRows(): FirstRecord[] {
    return this.storage.sql
      .exec<{
        state: string;
        gameId: string;
        repoId: number;
        workerId: string;
        workerKey: string;
        routeKey: string;
        namespaceId: string;
      }>(
        'SELECT state,game_id AS gameId,repo_id AS repoId,worker_id AS workerId,worker_key AS workerKey,route_key AS routeKey,namespace_id AS namespaceId FROM dynamic_release_registrations',
      )
      .toArray()
      .map((row) => {
        const record = recordFromJson(row.state),
          r = record.registration;
        if (
          row.gameId !== r.gameId ||
          row.repoId !== r.repoId ||
          row.workerId !== record.workerId ||
          row.workerKey !== `${r.target.accountId}/${r.target.workerName}` ||
          row.routeKey !== `${r.target.zoneId}/${r.target.routeId}` ||
          !r.target.bindingResources.some(
            (b) => b.type === 'durable_object_namespace' && b.namespace_id === row.namespaceId,
          )
        )
          throw new Error('Dynamic registration index mismatch');
        return record;
      });
  }
  private firstReceiptPreserved(record: FirstRecord): boolean {
    const first = record.firstReceipt;
    const rows = this.storage.sql
      .exec<{
        phase: string;
        sha: string;
        deploymentId: string;
        deployedAt: string;
        evidence: string;
      }>(
        'SELECT phase,artifact_sha AS sha,deployment_id AS deploymentId,deployed_at AS deployedAt,evidence FROM trusted_releases WHERE game_id=?',
        record.registration.gameId,
      )
      .toArray();
    if (rows.length !== 1) return false;
    const active = rows[0];
    if (active.phase === 'DEPLOYED' && active.sha === first.sha)
      return (
        active.deploymentId === first.deploymentId &&
        active.deployedAt === first.deployedAt &&
        active.evidence === JSON.stringify(first.evidence)
      );
    const old = this.storage.sql
      .exec<{ receipt: string }>(
        'SELECT receipt FROM trusted_release_history WHERE game_id=? AND source_sha=?',
        record.registration.gameId,
        first.sha,
      )
      .toArray();
    return old.length === 1 && old[0].receipt === JSON.stringify(first);
  }
  /** Static registrations take precedence; malformed/overlapping dynamic state
   * never interferes with a valid static record. Unknown static config blocks all. */
  resolve(
    gameId: string,
  ): { source: 'static' | 'dynamic'; registration: Registration; workerId?: string } | null {
    try {
      gameIdSchema.parse(gameId);
      const statics = this.statics(),
        existing = statics.find((r) => r.gameId === gameId);
      if (existing) return { source: 'static', registration: existing };
      const all = this.dynamicRows(),
        match = all.find((r) => r.registration.gameId === gameId);
      if (
        !match ||
        statics.some((r) => collisions(r, match.registration)) ||
        all.some(
          (r) =>
            r !== match &&
            (r.workerId === match.workerId || collisions(r.registration, match.registration)),
        ) ||
        !this.firstReceiptPreserved(match)
      )
        return null;
      // A finalized registration is immutable and independent of subsequent
      // template/operator-pin rotation. Verify its durable initial reservation
      // and audit instead of reopening current pending creation policy.
      const pendingRow = this.storage.sql
        .exec<{ state: string; revision: number }>(
          'SELECT state,revision FROM pending_provision_targets WHERE game_id=? AND creation_id=?',
          gameId,
          match.creationId,
        )
        .toArray()[0];
      if (!pendingRow) return null;
      const pending = JSON.parse(pendingRow.state) as Pending,
        p = pending.policy;
      const finalRow = this.providerRow(gameId, match.creationId);
      const c = checkpointSchema.parse(JSON.parse(finalRow.state));
      const audit = this.storage.sql
        .exec<{ state: string; providerRevision: number; attemptId: string }>(
          'SELECT state,provider_revision AS providerRevision,attempt_id AS attemptId FROM first_receipt_audit WHERE creation_id=?',
          match.creationId,
        )
        .toArray()[0];
      if (
        finalRow.phase !== 'FINALIZED' ||
        !audit ||
        audit.providerRevision + 1 !== finalRow.revision ||
        audit.attemptId !== c.attemptId ||
        audit.state !== JSON.stringify(match) ||
        pending.phase !== 'AWAITING_FIRST_RELEASE' ||
        pending.revision !== pendingRow.revision ||
        c.pendingRevision !== pending.revision ||
        c.gameId !== gameId ||
        c.creationId !== match.creationId ||
        c.workerId !== match.workerId ||
        c.attemptId !== match.attemptId ||
        p.ownerId !== match.ownerId ||
        p.repository !== `progamestore-online/${match.registration.gameId}` ||
        JSON.stringify(registered(p, c, pending.completed[0].repoId)) !==
          JSON.stringify(match.registration) ||
        JSON.stringify(receipt(p, c)) !== JSON.stringify(match.firstReceipt)
      )
        return null;
      this.assertOwner(p, match.registration.repoId);
      return { source: 'dynamic', registration: match.registration, workerId: match.workerId };
    } catch {
      return null;
    }
  }

  async finalize(
    gameId: string,
    creationId: string,
    raw: unknown,
    oidc: string,
    fetcher: typeof fetch,
  ) {
    const pending = this.pending.status(gameId, creationId),
      p = pending.policy;
    const row = this.providerRow(gameId, creationId),
      c = this.checkpoint(pending, row);
    const statics = this.statics(),
      reg = registered(p, c, pending.completed[0].repoId);
    if (statics.some((r) => collisions(r, reg))) throw new Error('Static target collision');
    const token = await this.authority.gameScopedAppReadToken(gameId);
    if (!token) throw new Error('Game-scoped GitHub App unavailable');
    // Re-verify actual signed invocation and exact bounded completed build/ZIP
    // independently; no API accepts a caller-supplied verified receipt or proof.
    const build = await verifyInitialBuild(pending, raw, oidc, token, fetcher, true);
    this.checkpoint(pending, row, build);
    await verifyProvider(p, c, this.provider);
    const main = await fetcher(`https://api.github.com/repos/${p.repository}/commits/main`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'progamestore-mcp',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!main.ok || z.object({ sha }).parse(await main.json()).sha !== build.sourceSha)
      throw new Error('First receipt source moved');
    if (JSON.stringify(this.pending.status(gameId, creationId)) !== JSON.stringify(pending))
      throw new Error('Pending reservation changed');
    // Only this private path is reached after fresh independent proof. No
    // exported commit method, no standalone "success" or simulated receipt input.
    const verified: VerifiedFinalization = Object.freeze({
      pending,
      row,
      checkpoint: c,
      registration: reg,
      build,
    });
    verifiedFinalizations.set(verified, JSON.stringify(verified));
    return this.#commit(verified);
  }
  #commit(verified: VerifiedFinalization) {
    if (verifiedFinalizations.get(verified) !== JSON.stringify(verified))
      throw new Error('First finalization evidence not verified');
    verifiedFinalizations.delete(verified);
    const { pending, row: expected, checkpoint: c, registration: reg, build } = verified;
    return this.storage.transactionSync(() => {
      const p = pending.policy,
        actual = this.providerRow(p.gameId, p.creationId);
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error('First publication fence changed');
      this.checkpoint(pending, actual, build);
      const statics = this.statics();
      if (statics.some((r) => collisions(r, reg))) throw new Error('Static target collision');
      const dynamic = this.dynamicRows();
      const first = receipt(p, c);
      const record: FirstRecord = {
        workerId: c.workerId,
        creationId: p.creationId,
        ownerId: p.ownerId,
        attemptId: c.attemptId,
        registration: reg,
        firstReceipt: first,
      };
      const duplicate = dynamic.find((r) => r.registration.gameId === p.gameId);
      if (actual.phase === 'FINALIZED') {
        const audit = this.storage.sql
          .exec<{ state: string; providerRevision: number; attemptId: string }>(
            'SELECT state,provider_revision AS providerRevision,attempt_id AS attemptId FROM first_receipt_audit WHERE creation_id=?',
            p.creationId,
          )
          .toArray()[0];
        if (
          !duplicate ||
          JSON.stringify(duplicate) !== JSON.stringify(record) ||
          !this.firstReceiptPreserved(record) ||
          !audit ||
          audit.providerRevision + 1 !== actual.revision ||
          audit.attemptId !== c.attemptId ||
          audit.state !== JSON.stringify(record)
        )
          throw new Error('First receipt replay mismatch');
        return { status: 'COMPLETED' as const, receipt: first };
      }
      if (dynamic.some((r) => r.workerId === c.workerId || collisions(r.registration, reg)))
        throw new Error('Dynamic target collision');
      for (const table of [
        'trusted_releases',
        'trusted_release_history',
        'trusted_release_abandonments',
        'legacy_game_adoptions',
      ])
        if (
          this.storage.sql
            .exec(`SELECT game_id FROM ${table} WHERE game_id=? COLLATE NOCASE`, p.gameId)
            .toArray().length
        )
          throw new Error('Existing release history or foreign ownership');
      this.storage.sql.exec(
        'INSERT INTO dynamic_release_registrations VALUES(?,?,?,?,?,?,?)',
        p.gameId,
        reg.repoId,
        c.workerId,
        `${p.accountId}/${p.workerName}`,
        `${p.zoneId}/${c.routeId}`,
        c.namespaceId,
        JSON.stringify(record),
      );
      this.storage.sql.exec(
        "INSERT INTO trusted_releases(game_id,phase,artifact_sha,deployment_id,deployed_at,evidence) VALUES(?,'DEPLOYED',?,?,?,?)",
        p.gameId,
        first.sha,
        first.deploymentId,
        first.deployedAt,
        JSON.stringify(first.evidence),
      );
      this.storage.sql.exec(
        'INSERT INTO first_receipt_audit VALUES(?,?,?,?)',
        p.creationId,
        c.attemptId,
        actual.revision,
        JSON.stringify(record),
      );
      const updated = this.storage.sql
        .exec<{ revision: number }>(
          "UPDATE first_provider_publication SET phase='FINALIZED',revision=revision+1 WHERE game_id=? AND creation_id=? AND phase='PROVIDER_EFFECTS_VERIFIED' AND revision=? AND state=? RETURNING revision",
          p.gameId,
          p.creationId,
          actual.revision,
          actual.state,
        )
        .toArray();
      if (updated.length !== 1) throw new Error('First publication fence changed');
      return { status: 'COMPLETED' as const, receipt: first };
    });
  }
}
