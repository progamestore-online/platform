// Dormant Workers for Platforms admission only. No provider mutation, route
// publication, credential handling, dispatch worker or production entrypoint.
import { z } from 'zod';
import { assertVacantTarget, verifyInitialBuild } from './first-provision-broker.js';
import { PendingProvisionLedger, type pendingProvisionPolicy } from './pending-provision.js';
import {
  type RegistryContext,
  scopedInventory,
  statefulFirstAdmission,
  verifyStatefulRepository,
} from './stateful-first-admission.js';

const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const name = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
type Policy = ReturnType<typeof pendingProvisionPolicy>;
type Canonical = Awaited<ReturnType<typeof statefulFirstAdmission>>;
const operatorSchema = z.strictObject({
  profile: z.literal('stateful-wfp-first-v1'),
  mode: z.literal('mock-only'),
  authorizationId: z.string().uuid(),
  expiresAt: positive,
  accountId: cfId,
  zoneId: cfId,
  namespaceId: z.string().uuid(),
  namespaceName: name,
  trustedWorkers: z.literal(false),
  tokenMode: z.literal('single-namespace-editor-only'),
  exclusiveWriter: z.literal(true),
  scopeReceiptSha256: hash,
  dispatcherWorker: name,
  dispatcherRouteId: cfId,
  dispatcherBinding: z.literal('GAMES'),
  dispatcherPattern: z.literal('*.progamestore.online/*'),
});
type Operator = z.infer<typeof operatorSchema>;
const requestSchema = z.strictObject({
  gameId: name,
  sourceSha: sha,
  buildRunId: positive,
  artifactId: positive,
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
const occupancySchema = z.strictObject({
  accountId: cfId,
  namespaceId: z.string().uuid(),
  namespaceName: name,
  trustedWorkers: z.literal(false),
  scriptsComplete: z.literal(true),
  scripts: z.array(z.strictObject({ name, tag: cfId })).max(10000),
  dispatcher: z.strictObject({
    worker: name,
    routeId: cfId,
    binding: z.literal('GAMES'),
    namespaceName: name,
  }),
  hostClaimsComplete: z.literal(true),
  hostClaims: z
    .array(z.strictObject({ hostname: z.string(), scriptName: name, tag: cfId }))
    .max(10000),
  // Separately verified complete account/zone baseline, including routes,
  // custom domains, DNS, existing standard Workers and their DO namespaces.
  baseline: z.unknown(),
});
interface WfpContext extends RegistryContext {
  wfpOperatorConfig(): unknown;
}
interface MockNamespaceReader {
  mode: 'mock-only';
  inventory(policy: Policy): Promise<unknown>;
}
function readOperator(ctx: WfpContext, canonical: Canonical) {
  const o = operatorSchema.parse(ctx.wfpOperatorConfig()),
    now = ctx.now?.() ?? Date.now();
  if (
    o.expiresAt <= now ||
    o.expiresAt - now > 30 * 60_000 ||
    o.accountId !== canonical.policy.accountId ||
    o.zoneId !== canonical.policy.zoneId
  )
    throw new Error('WfP operator scope not admitted');
  return o;
}
export function wfpFirstReadOnlyPlan(p: Policy, raw: unknown) {
  const o = operatorSchema.parse(raw);
  if (o.accountId !== p.accountId || o.zoneId !== p.zoneId) throw new Error('WfP scope mismatch');
  // The script is creation-derived, never a raw public Host or game-supplied
  // arbitrary name. The approved dispatcher needs its own exact host mapping.
  const scriptName = 'pgs-' + p.creationId.replaceAll('-', '').toLowerCase();
  const scriptPath = `/accounts/${o.accountId}/workers/dispatch/namespaces/${o.namespaceName}/scripts/${scriptName}`;
  return {
    provider: 'cloudflare-wfp' as const,
    scriptName,
    hostname: `${p.gameId}.progamestore.online`,
    scriptPath,
    assetSessionPath: scriptPath + '/assets-upload-session',
    method: 'PUT' as const,
    semantics: 'upsert-not-atomic-create-only' as const,
    metadata: {
      main_module: p.mainModule,
      compatibility_date: p.compatibilityDate,
      migrations: { new_tag: p.migrationTag, new_sqlite_classes: [p.className] },
      bindings: [{ type: 'durable_object_namespace', name: p.binding, class_name: p.className }],
    },
    dispatcher: {
      worker: o.dispatcherWorker,
      route: o.dispatcherRouteId,
      pattern: o.dispatcherPattern,
      publication: 'BLOCKED' as const,
    },
    blocked: [
      'No real upload adapter',
      'No atomic provider create-only operation',
      'No host mapping publication or receipt',
      'No credential supplied',
    ],
  };
}
/** The zone-wide wildcard intercepts ordinary Custom Domains too, unless
 * a more-specific no-Worker route excludes that hostname. This plan is
 * read-only: missing exclusions stay blockers, not authorization to create.
 * Preserve existing exact-host routes unchanged; never infer Custom Domain
 * preservation from a non-null Worker route or a path/scheme-only exclusion.
 */
export function wfpDispatcherPreservationPlan(
  baseline: ReturnType<typeof scopedInventory>,
  dispatcherRouteId: string,
) {
  const suffix = '.progamestore.online';
  const exactHost = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
  const preservedRoutes: { id: string; pattern: string; script: string | null }[] = [];
  const existingExclusions: { hostname: string; routeId: string }[] = [];
  const proposedExclusions: { hostname: string; pattern: string; script: null }[] = [];
  const blockers: string[] = [];
  const relevant = (host: string) => host.endsWith(suffix);
  const otherRoutes = baseline.routes.filter((r) => r.id !== dispatcherRouteId);
  for (const r of otherRoutes) {
    const parsed = /^(?:https?:\/\/)?(\*?\.?[a-z0-9.-]+)(?:\/[^?#]*)?$/i.exec(r.pattern);
    if (!parsed) {
      blockers.push('Unresolved route: ' + r.id);
      continue;
    }
    const host = parsed[1].toLowerCase();
    if (host.includes('*')) {
      const tail = host.replace(/^\*\.?/, '');
      if (
        tail === 'progamestore.online' ||
        tail.endsWith(suffix) ||
        'progamestore.online'.endsWith('.' + tail)
      ) {
        blockers.push('Overlapping wildcard route: ' + r.id);
      }
      continue;
    }
    if (!exactHost.test(host)) {
      blockers.push('Unresolved route: ' + r.id);
      continue;
    }
    if (relevant(host)) preservedRoutes.push(r);
  }
  const seen = new Set<string>();
  for (const d of baseline.customDomains) {
    const h = d.hostname;
    if (!exactHost.test(h) || h !== h.toLowerCase() || h.includes('..')) {
      blockers.push('Unresolved custom domain: ' + d.id);
      continue;
    }
    if (!relevant(h)) continue;
    if (seen.has(h)) {
      blockers.push('Duplicate custom domain: ' + d.id);
      continue;
    }
    seen.add(h);
    // A scheme-free, whole-host route is needed to protect HTTP and HTTPS.
    // Existing exact route to another Worker is not proof that requests still
    // reach the Custom Domain origin; require independent operator review.
    const pattern = `${h}/*`;
    const routes = otherRoutes.filter((r) => r.pattern.toLowerCase() === pattern);
    if (routes.length === 1 && routes[0].script === null) {
      existingExclusions.push({ hostname: h, routeId: routes[0].id });
      continue;
    }
    if (routes.length) {
      blockers.push('Existing exact route needs review: ' + d.id);
      continue;
    }
    proposedExclusions.push({ hostname: h, pattern, script: null });
    blockers.push('Missing whole-host exclusion: ' + d.id);
  }
  return { preservedRoutes, existingExclusions, proposedExclusions, blockers };
}
export function assertWfpVacancy(c: Canonical, o: Operator, raw: unknown) {
  const v = occupancySchema.parse(raw),
    plan = wfpFirstReadOnlyPlan(c.policy, o);
  if (
    v.accountId !== o.accountId ||
    v.namespaceId !== o.namespaceId ||
    v.namespaceName !== o.namespaceName ||
    v.dispatcher.worker !== o.dispatcherWorker ||
    v.dispatcher.routeId !== o.dispatcherRouteId ||
    v.dispatcher.namespaceName !== o.namespaceName ||
    new Set(v.scripts.map((s) => s.name)).size !== v.scripts.length ||
    new Set(v.scripts.map((s) => s.tag)).size !== v.scripts.length ||
    new Set(v.hostClaims.map((h) => h.hostname.toLowerCase())).size !== v.hostClaims.length ||
    v.scripts.some((s) => s.name === plan.scriptName) ||
    v.hostClaims.some(
      (h) =>
        !v.scripts.some((s) => s.name === h.scriptName && s.tag === h.tag) ||
        h.hostname.toLowerCase() === plan.hostname ||
        h.scriptName === plan.scriptName,
    )
  )
    throw new Error('WfP namespace or host claim occupancy uncertain');
  const baseline = scopedInventory(c.policy, c.operator, v.baseline);
  const matches = baseline.routes.filter(
    (r) =>
      r.id === o.dispatcherRouteId &&
      r.pattern === o.dispatcherPattern &&
      r.script === o.dispatcherWorker,
  );
  if (matches.length !== 1) throw new Error('WfP dispatcher route not verified');
  const preservation = wfpDispatcherPreservationPlan(baseline, o.dispatcherRouteId);
  if (preservation.blockers.length)
    throw new Error('WfP existing route or Custom Domain preservation unresolved');
  // Only the exact approved dispatcher wildcard is excluded. Every other
  // conflicting route, including existing direct Worker routes, still blocks.
  assertVacantTarget(c.policy, {
    ...baseline,
    routes: baseline.routes.filter((r) => r.id !== o.dispatcherRouteId),
  });
  return plan;
}
function hasTable(ctx: WfpContext, name: string) {
  return (
    ctx.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name)
      .toArray().length === 1
  );
}
/** Verify signed build and canonical creation before fencing a *mock* intent.
 * There is deliberately no provider write or writable return value. WfP PUT
 * is an upsert; an uncertain operation must never be automatically replayed.
 */
export async function prepareWfpFirst(
  ctx: WfpContext,
  game: string,
  creation: string,
  raw: unknown,
  oidc: string,
  scopedAppReadToken: (game: string) => Promise<string | null>,
  githubFetch: typeof fetch,
  provider: MockNamespaceReader,
) {
  const request = requestSchema.parse(raw);
  if (request.gameId !== game || provider.mode !== 'mock-only')
    throw new Error('WfP request refused');
  const canonical = await statefulFirstAdmission(ctx, game, creation);
  const o = readOperator(ctx, canonical),
    { policy, admission, repoId } = canonical;
  const ledger = new PendingProvisionLedger(ctx.storage, admission);
  const pending = ledger.status(game, creation);
  if (pending.phase !== 'AWAITING_FIRST_RELEASE')
    throw new Error('WfP trusted creation provenance incomplete');
  const token = await scopedAppReadToken(game);
  if (!token) throw new Error('WfP scoped GitHub App unavailable');
  await verifyStatefulRepository(policy, repoId, creation, token, githubFetch);
  const { gameId: _gameId, ...buildRequest } = request;
  const build = await verifyInitialBuild(pending, buildRequest, oidc, token, githubFetch, true);
  const plan = assertWfpVacancy(canonical, o, await provider.inventory(policy));
  if (JSON.stringify(readOperator(ctx, canonical)) !== JSON.stringify(o))
    throw new Error('WfP operator scope changed');
  await verifyStatefulRepository(policy, repoId, creation, token, githubFetch);
  // Repeat complete namespace/route inventory just before same-DO fencing.
  assertWfpVacancy(canonical, o, await provider.inventory(policy));
  if (JSON.stringify(readOperator(ctx, canonical)) !== JSON.stringify(o))
    throw new Error('WfP scope changed');
  const intent = JSON.stringify({
    phase: 'WRITE_INTENT_NOT_EXECUTED',
    game,
    creation,
    repoId,
    authorizationId: o.authorizationId,
    scopeReceiptSha256: o.scopeReceiptSha256,
    namespaceId: o.namespaceId,
    namespaceName: o.namespaceName,
    plan,
    pendingRevision: pending.revision,
    build,
  });
  const sql = ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS wfp_stateful_first_intents (
    game_id TEXT PRIMARY KEY,creation_id TEXT UNIQUE NOT NULL,repo_id INTEGER UNIQUE NOT NULL,
    script_key TEXT UNIQUE NOT NULL,hostname TEXT UNIQUE NOT NULL,intent TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS wfp_stateful_first_audit (
    creation_id TEXT PRIMARY KEY,intent TEXT NOT NULL)`);
  return ctx.storage.transactionSync(() => {
    if (
      !admission.registry(policy, repoId) ||
      JSON.stringify(readOperator(ctx, canonical)) !== JSON.stringify(o)
    )
      throw new Error('WfP registry or authorization drift');
    const row = sql
      .exec<{ state: string; revision: number }>(
        'SELECT state,revision FROM pending_provision_targets WHERE game_id=? AND creation_id=?',
        game,
        creation,
      )
      .toArray()[0];
    if (!row || row.revision !== pending.revision || row.state !== JSON.stringify(pending))
      throw new Error('WfP pending proof drift');
    if (
      hasTable(ctx, 'first_worker_provision') &&
      sql
        .exec(
          'SELECT game_id FROM first_worker_provision WHERE game_id=? OR creation_id=?',
          game,
          creation,
        )
        .toArray().length
    )
      throw new Error('Ordinary first-create already fenced');
    const scriptKey = o.namespaceId + '/' + plan.scriptName;
    const existing = sql
      .exec<{ intent: string }>(
        'SELECT intent FROM wfp_stateful_first_intents WHERE game_id=? OR creation_id=? OR repo_id=? OR script_key=? OR hostname=?',
        game,
        creation,
        repoId,
        scriptKey,
        plan.hostname,
      )
      .toArray();
    if (existing.length) {
      if (existing.length === 1 && existing[0].intent === intent)
        return { disposition: 'ALREADY_FENCED' as const, plan };
      throw new Error('WfP conflicting first intent');
    }
    sql.exec(
      'INSERT INTO wfp_stateful_first_intents VALUES(?,?,?,?,?,?)',
      game,
      creation,
      repoId,
      scriptKey,
      plan.hostname,
      intent,
    );
    sql.exec('INSERT INTO wfp_stateful_first_audit VALUES(?,?)', creation, intent);
    return { disposition: 'FENCED_WITHOUT_PROVIDER_WRITE' as const, plan };
  });
}
