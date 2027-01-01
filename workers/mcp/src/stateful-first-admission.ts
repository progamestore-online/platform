// Dormant adapter for the stateful first-create path. Never wired into the
// live MCP/creation alarm. Only accepts an explicitly mock-only operator
// authority and provider. The existing durable ledgers own write fences.
import { z } from 'zod';
import {
  assertVacantTarget,
  DurableFirstWorkerFence,
  firstWorkerReadOnlyPlan,
  reserveFirstWorker,
} from './first-provision-broker.js';
import { PendingProvisionLedger, pendingProvisionPolicy } from './pending-provision.js';
import { staticGameSlug } from './static-host-contract.js';
import { renderTrustedBuildWorkflow } from './trusted-build-scaffold.js';
import { loadRegistrations, type TrustedRegistrationConfig } from './trusted-publisher.js';

const id = z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const uuid = z.string().uuid();
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const template = z.enum(['template-realtime', 'template-turn-based', 'template-3d-persistent']);
const operatorSchema = z.strictObject({
  enabled: z.literal(true),
  profile: z.literal('stateful-first-v1'),
  mode: z.literal('mock-only'),
  authorizationId: uuid,
  expiresAt: z.number().int().positive(),
  accountId: cfId,
  zoneId: cfId,
  // Distinct descriptions of future grants; no credential value or actual
  // production credential scope is accepted by this dormant adapter.
  provisionCredentialMode: z.literal('separate-central-provisioner'),
  updateCredentialMode: z.literal('separate-central-updater'),
  reusableWorkflowSha: sha,
  allowGitHubArtifactStoragePool: z.literal(true),
  reviewedTemplates: z
    .array(
      z.strictObject({
        template,
        templateRepoId: positive,
        templateSha: sha,
      }),
    )
    .min(1)
    .max(3)
    .refine((rows) => new Set(rows.map((r) => r.template)).size === rows.length),
  protectedSlugs: z
    .array(id)
    .max(500)
    .refine((rows) => new Set(rows).size === rows.length),
  // Exact known baseline wildcard DNS record, if there is one. Wildcard
  // DNS alone is not a route/Worker vacancy proof.
  approvedWildcardDnsId: cfId.nullable(),
});
const creationSchema = z.strictObject({
  creationId: uuid,
  gameId: id,
  ownerId: z.string().min(1).max(256),
  template,
  repoId: positive,
  repo: z.string(),
  state: z.literal('complete'),
  gameState: z.literal('ready'),
  error: z.null(),
  reserveStep: z.enum(['done', 'already']),
  repoStep: z.enum(['done', 'already']),
  scaffoldStep: z.enum(['done', 'already']),
  ownerStep: z.enum(['done', 'already']),
});
type Policy = ReturnType<typeof pendingProvisionPolicy>;
type Operator = z.infer<typeof operatorSchema>;
export interface StatefulAdmissionStorage {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
}
export interface RegistryContext {
  storage: StatefulAdmissionStorage;
  // This must originate in operator-owned config, NOT in a game HTTP request.
  operatorConfig(): unknown;
  staticConfig(): TrustedRegistrationConfig;
  // Future shared static registry must provide a complete independent read.
  // A callback merely claiming an empty inventory is not a production adapter.
  staticClaims(): unknown;
  now?(): number;
}
const staticClaimsSchema = z.strictObject({
  complete: z.literal(true),
  claims: z
    .array(z.strictObject({ gameId: id, repoId: positive }))
    .max(10000)
    .refine(
      (rows) =>
        new Set(rows.map((r) => r.gameId)).size === rows.length &&
        new Set(rows.map((r) => r.repoId)).size === rows.length,
    ),
});
const requestSchema = z.strictObject({
  gameId: id,
  sourceSha: sha,
  buildRunId: positive,
  artifactId: positive,
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

/** Exact canonical caller admitted only after the signed build gate installs.
 * It has no repo checkout, no provider credential and no privileged script.
 * Future integration must route pending first-release invocations separately;
 * the current existing-worker publisher will not accept a missing registration.
 */
export function renderStatefulFirstCaller(game: string, pin: string): string {
  id.parse(game);
  sha.parse(pin);
  return [
    'name: PGS Game Release',
    '',
    'on:',
    '  workflow_run:',
    '    workflows: [PGS Game Build]',
    '    types: [completed]',
    '    branches: [main]',
    '',
    'permissions:',
    '  actions: read',
    '  id-token: write',
    '',
    'concurrency:',
    `  group: pgs-${game}-release`,
    '  cancel-in-progress: false',
    '',
    'jobs:',
    '  publish:',
    '    if: >-',
    "      vars.PGS_STATEFUL_FIRST_RELEASE_ENABLED == 'true' &&",
    "      github.event.workflow_run.conclusion == 'success' &&",
    "      github.event.workflow_run.event == 'push' &&",
    "      github.event.workflow_run.head_branch == 'main' &&",
    '      github.event.workflow_run.head_repository.id == github.event.repository.id',
    `    uses: progamestore-online/platform/.github/workflows/pgs-trusted-release.yml@${pin}`,
    '',
  ].join('\n');
}

// Git object identity is SHA-1 by Git format; artifact integrity remains SHA-256.
export async function gitBlobIdentity(source: string): Promise<string> {
  const text = new TextEncoder().encode(source);
  const header = new TextEncoder().encode(`blob ${text.byteLength}\0`);
  const bytes = new Uint8Array(header.length + text.length);
  bytes.set(header);
  bytes.set(text, header.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));
  return Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('');
}

function readOperator(ctx: RegistryContext): Operator {
  const v = operatorSchema.parse(ctx.operatorConfig());
  const now = ctx.now?.() ?? Date.now();
  if (v.expiresAt <= now || v.expiresAt - now > 30 * 60_000)
    throw new Error('Stateful first provisioning operator authorization unavailable');
  return v;
}
function row(ctx: RegistryContext, game: string, creation: string) {
  const rows = ctx.storage.sql
    .exec(
      `SELECT c.creation_id AS creationId,c.game_id AS gameId,c.owner_id AS ownerId,
       c.template,c.repo_id AS repoId,g.repo,c.state,g.state AS gameState,c.error,
       c.reserve_step AS reserveStep,c.repo_step AS repoStep,
       c.scaffold_step AS scaffoldStep,c.owner_step AS ownerStep
       FROM creations c JOIN games g ON g.id=c.game_id AND g.owner_id=c.owner_id
       WHERE c.game_id=? COLLATE NOCASE AND c.creation_id=?`,
      game,
      creation,
    )
    .toArray();
  if (rows.length !== 1) throw new Error('Canonical PGS creation unavailable');
  const value = creationSchema.parse(rows[0]);
  if (value.gameId !== game || value.repo !== `progamestore-online/${game}`)
    throw new Error('Canonical PGS creation identity mismatched');
  return value;
}
function table(storage: StatefulAdmissionStorage, name: string): boolean {
  return (
    storage.sql
      .exec('SELECT name FROM sqlite_master WHERE type=? AND name=?', 'table', name)
      .toArray().length === 1
  );
}
function absent(sql: SqlStorage, query: string, ...args: SqlStorageValue[]) {
  return sql.exec(query, ...args).toArray().length === 0;
}
function admitted(
  ctx: RegistryContext,
  expected: ReturnType<typeof row>,
  p: Policy,
  op: Operator,
  repoId?: number,
): boolean {
  try {
    if (
      JSON.stringify(readOperator(ctx)) !== JSON.stringify(op) ||
      JSON.stringify(row(ctx, p.gameId, p.creationId)) !== JSON.stringify(expected) ||
      (repoId !== undefined && repoId !== expected.repoId) ||
      p.ownerId !== expected.ownerId ||
      p.template !== expected.template ||
      !staticGameSlug(`${p.gameId}.progamestore.online`) ||
      op.protectedSlugs.includes(p.gameId)
    )
      return false;
    const sql = ctx.storage.sql;
    // Require actual same-DO schema, never fabricate an empty inventory if a
    // dynamic registration or legacy/receipt table is absent/unreadable.
    if (
      ![
        'legacy_game_adoptions',
        'trusted_releases',
        'trusted_release_history',
        'dynamic_release_registrations',
        'first_provider_publication',
      ].every((name) => table(ctx.storage, name))
    )
      return false;
    if (
      !absent(
        sql,
        'SELECT id FROM games WHERE (id=? COLLATE NOCASE OR repo=? COLLATE NOCASE) AND id<>?',
        p.gameId,
        p.repository,
        p.gameId,
      ) ||
      !absent(
        sql,
        'SELECT creation_id FROM creations WHERE repo_id=? AND creation_id<>?',
        expected.repoId,
        p.creationId,
      ) ||
      !absent(
        sql,
        'SELECT game_id FROM legacy_game_adoptions WHERE game_id=? COLLATE NOCASE OR repo_id=?',
        p.gameId,
        expected.repoId,
      ) ||
      !absent(
        sql,
        'SELECT game_id FROM trusted_releases WHERE game_id=? COLLATE NOCASE',
        p.gameId,
      ) ||
      !absent(
        sql,
        'SELECT game_id FROM trusted_release_history WHERE game_id=? COLLATE NOCASE',
        p.gameId,
      ) ||
      !absent(
        sql,
        'SELECT game_id FROM first_provider_publication WHERE game_id=? COLLATE NOCASE',
        p.gameId,
      ) ||
      !absent(
        sql,
        'SELECT game_id FROM dynamic_release_registrations WHERE game_id=? COLLATE NOCASE OR repo_id=? OR worker_key=?',
        p.gameId,
        expected.repoId,
        `${p.accountId}/${p.workerName}`,
      )
    )
      return false;
    const statics = loadRegistrations(ctx.staticConfig());
    if (
      !statics ||
      statics.some(
        (r) =>
          r.gameId === p.gameId ||
          r.repoId === expected.repoId ||
          r.target.routePattern === p.routePattern ||
          (r.target.accountId === p.accountId &&
            r.target.workerName.toLowerCase() === p.workerName),
      )
    )
      return false;
    const dynamics = sql
      .exec<{ state: string }>('SELECT state FROM dynamic_release_registrations')
      .toArray();
    for (const entry of dynamics) {
      const parsed = loadRegistrations({
        TRUSTED_PUBLISHER_REGISTRATIONS: JSON.stringify([JSON.parse(entry.state).registration]),
      });
      if (
        !parsed ||
        parsed.length !== 1 ||
        parsed.some(
          (r) =>
            r.gameId === p.gameId ||
            r.repoId === expected.repoId ||
            r.target.routePattern === p.routePattern ||
            (r.target.accountId === p.accountId &&
              r.target.workerName.toLowerCase() === p.workerName),
        )
      )
        return false;
    }
    const claims = staticClaimsSchema.parse(ctx.staticClaims());
    return !claims.claims.some((r) => r.gameId === p.gameId || r.repoId === expected.repoId);
  } catch {
    return false;
  }
}

/** Bind the dormant ledger to the actual canonical PGS registry and operator
 * policy. We deliberately do not import or settle provenance from an existing
 * legacy scaffold: observed repository/scaffold/owner/caller effects still
 * must be independently verified by the future trusted creation orchestrator.
 */
export async function statefulFirstAdmission(ctx: RegistryContext, game: string, creation: string) {
  id.parse(game);
  uuid.parse(creation);
  const op = readOperator(ctx);
  const actual = ctx.storage.transactionSync(() => row(ctx, game, creation));
  if (!staticGameSlug(`${game}.progamestore.online`) || op.protectedSlugs.includes(game))
    throw new Error('Stateful first target reserved');
  const reviewed = op.reviewedTemplates.find((r) => r.template === actual.template);
  if (!reviewed) throw new Error('Stateful first template not reviewed');
  const buildBlob = await gitBlobIdentity(renderTrustedBuildWorkflow(game));
  const callerBlob = await gitBlobIdentity(renderStatefulFirstCaller(game, op.reusableWorkflowSha));
  const candidate = {
    creationId: creation,
    gameId: game,
    ownerId: actual.ownerId,
    ...reviewed,
    repoOwnerId: 281560872 as const,
    accountId: op.accountId,
    zoneId: op.zoneId,
    reusableWorkflowSha: op.reusableWorkflowSha,
    buildBlob,
    callerBlob,
  };
  const policy = pendingProvisionPolicy(candidate);
  const { creationId: _creationId, ownerId: _ownerId, ...operator } = candidate;
  const admission = {
    operatorPolicy: (g: string, t: Policy['template']) =>
      g === game &&
      t === actual.template &&
      JSON.stringify(readOperator(ctx)) === JSON.stringify(op)
        ? operator
        : null,
    registry: (p: Policy, repoId?: number) =>
      JSON.stringify(p) === JSON.stringify(policy) && admitted(ctx, actual, p, op, repoId),
    staticConfig: () => ctx.staticConfig(),
  };
  if (!ctx.storage.transactionSync(() => admission.registry(policy, actual.repoId)))
    throw new Error('Stateful first registry admission rejected');
  return {
    candidate,
    policy,
    admission,
    operator: op,
    repoId: actual.repoId,
    readOnlyPlan: firstWorkerReadOnlyPlan(policy),
  };
}

type ExistingProvider = Parameters<typeof reserveFirstWorker>[8];
const inventorySchema = z.strictObject({
  accountId: cfId,
  zoneId: cfId,
  workersComplete: z.literal(true),
  routesComplete: z.literal(true),
  customDomainsComplete: z.literal(true),
  dnsComplete: z.literal(true),
  namespacesComplete: z.literal(true),
  workers: z.array(z.strictObject({ id: cfId, name: z.string().min(1).max(128) })).max(10000),
  routes: z
    .array(
      z.strictObject({
        id: cfId,
        pattern: z.string().min(1).max(300),
        script: z.string().nullable(),
      }),
    )
    .max(10000),
  customDomains: z
    .array(z.strictObject({ id: cfId, hostname: z.string().min(1).max(253) }))
    .max(10000),
  dns: z.array(z.strictObject({ id: cfId, name: z.string().min(1).max(253) })).max(10000),
  namespaces: z
    .array(
      z.strictObject({
        id: cfId,
        scriptName: z.string().min(1).max(128),
        className: z.string().min(1).max(128),
      }),
    )
    .max(10000),
});
export interface MockStatefulFirstProvider extends Omit<ExistingProvider, 'inventory'> {
  mode: 'mock-only';
  inventory(policy: Policy): Promise<unknown>;
}
export function scopedInventory(p: Policy, op: Operator, input: unknown) {
  const data = inventorySchema.parse(input),
    host = `${p.gameId}.progamestore.online`;
  const distinct = (xs: { id: string }[]) => new Set(xs.map((x) => x.id)).size === xs.length;
  const hostOverlap = (s: string) => {
    const h = s.toLowerCase().replace(/\.$/, '');
    if (!/^(?:\*\.)?[a-z0-9.-]+$/.test(h)) return true;
    return h === host || (h.startsWith('*.') && host.endsWith(h.slice(1)));
  };
  if (
    data.accountId !== p.accountId ||
    data.zoneId !== p.zoneId ||
    ![data.workers, data.routes, data.customDomains, data.dns, data.namespaces].every(distinct) ||
    new Set(data.workers.map((w) => w.name.toLowerCase())).size !== data.workers.length ||
    data.customDomains.some((r) => hostOverlap(r.hostname)) ||
    data.dns.some(
      (r) =>
        hostOverlap(r.name) &&
        !(
          r.id === op.approvedWildcardDnsId &&
          r.name.toLowerCase().replace(/\.$/, '') === '*.progamestore.online'
        ),
    ) ||
    data.namespaces.some((n) => n.scriptName.toLowerCase() === p.workerName)
  )
    throw new Error('Stateful first provider occupancy is uncertain');
  const inventory = {
    workersComplete: true,
    routesComplete: true,
    workers: data.workers,
    routes: data.routes,
    customDomains: data.customDomains,
  };
  // Worker/route vacancy is checked by the existing broker against complete
  // current inventory, both before the write and after exact Worker readback.
  return inventory;
}

/** No production implementation, token, URL, or provider is admitted here.
 * All effects run through the previous mock-only create-only boundary.
 * The exact signed artifact and existing pending proof cannot be replaced by
 * HTTP data, caller booleans, a bare GitHub creation row, or an empty catalog.
 */
export async function reserveAdmittedStatefulWorker(
  ctx: RegistryContext,
  game: string,
  creation: string,
  raw: unknown,
  oidc: string,
  gameScopedAppReadToken: (game: string) => Promise<string | null>,
  githubFetch: typeof fetch,
  provider: MockStatefulFirstProvider,
) {
  const request = requestSchema.parse(raw);
  if (request.gameId !== game || provider.mode !== 'mock-only')
    throw new Error('Stateful first request not admitted');
  const configured = await statefulFirstAdmission(ctx, game, creation);
  const { policy, admission, operator: op, repoId } = configured;
  const ledger = new PendingProvisionLedger(ctx.storage, admission);
  // Do not manufacture the pending proof or skip creation provenance. This
  // fails closed for every legacy/current game with no proven trusted caller.
  const pending = ledger.status(game, creation);
  if (pending.phase !== 'AWAITING_FIRST_RELEASE')
    throw new Error('Stateful trusted creation provenance incomplete');
  const token = await gameScopedAppReadToken(game);
  if (!token) throw new Error('Stateful scoped GitHub App unavailable');
  const verifyRepository = () =>
    verifyStatefulRepository(policy, repoId, creation, token, githubFetch);
  await verifyRepository();
  const brokerAuthority = {
    operatorConfig(g: string) {
      if (g !== game || JSON.stringify(readOperator(ctx)) !== JSON.stringify(op)) return null;
      return {
        enabled: true,
        accountId: op.accountId,
        zoneId: op.zoneId,
        provisionCredentialMode: op.provisionCredentialMode,
        updateCredentialMode: op.updateCredentialMode,
        allowGitHubArtifactStoragePool: true,
      };
    },
    gameScopedAppReadToken: async (g: string) => (g === game ? token : null),
  };
  const fence = new DurableFirstWorkerFence(ctx.storage);
  const checkedProvider: ExistingProvider = {
    inventory: async (p) => {
      if (JSON.stringify(p) !== JSON.stringify(policy)) throw new Error('Stateful target changed');
      return scopedInventory(p, op, await provider.inventory(p));
    },
    createOnly: async (p, tag) => {
      if (provider.mode !== 'mock-only' || JSON.stringify(readOperator(ctx)) !== JSON.stringify(op))
        throw new Error('Stateful operator authorization changed');
      await verifyRepository();
      // Repeat all occupancy checks immediately before the mocked atomic
      // create-only operation. No generic PUT, route mutation or activation.
      assertVacantTarget(p, scopedInventory(p, op, await provider.inventory(p)));
      if (JSON.stringify(ledger.status(game, creation)) !== JSON.stringify(pending))
        throw new Error('Stateful registry provenance changed');
      return provider.createOnly(p, tag);
    },
    readEmptyById: (p, id) => provider.readEmptyById(p, id),
  };
  const { gameId: _gameId, ...build } = request;
  return reserveFirstWorker(
    ledger,
    game,
    creation,
    build,
    oidc,
    brokerAuthority,
    githubFetch,
    fence,
    checkedProvider,
  );
}

export async function verifyStatefulRepository(
  policy: Policy,
  repoId: number,
  creation: string,
  token: string,
  githubFetch: typeof fetch,
) {
  const response = await githubFetch(`https://api.github.com/repos/${policy.repository}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pgs-stateful-first-admission',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Stateful repository identity unavailable');
  const r = z
    .object({
      id: positive,
      full_name: z.string(),
      default_branch: z.literal('main'),
      archived: z.literal(false),
      disabled: z.literal(false),
      description: z.string(),
      owner: z.object({
        id: positive,
        login: z.literal('progamestore-online'),
        type: z.literal('Organization'),
      }),
      template_repository: z.object({ id: positive, full_name: z.string() }),
    })
    .parse(await response.json());
  if (
    r.id !== repoId ||
    r.full_name !== policy.repository ||
    r.owner.id !== policy.repoOwnerId ||
    r.description !== `PGS creation ${creation}` ||
    r.template_repository.id !== policy.templateRepoId ||
    r.template_repository.full_name !== `progamestore-online/${policy.template}`
  )
    throw new Error('Stateful exact GitHub creation provenance rejected');
}
