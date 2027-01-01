// Dormant provisioning ledger. Not wired to creation, publisher, alarms or MCP tools.
// Future callers must obtain evidence from independently authenticated API readbacks,
// never from a game repository's claimed metadata or user-supplied MCP arguments.
import { z } from 'zod';
import { loadRegistrations, type PublisherConfig } from './trusted-publisher.js';

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const uuid = z.string().uuid();
const gameId = z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
const ownerId = z.string().min(1).max(256);
// A second line of defense; admission must additionally check the complete
// current registry and provider inventory before any future external write.
const reservedSlugs = new Set([
  'platform',
  'marketing',
  'storefront',
  'admin',
  'auth',
  'mcp',
  'chess',
  'checkers',
  'pong',
  'minecrast',
  'roblix',
  'template',
  'www',
  'api',
  'console',
]);
const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const templateName = z.enum(['template-realtime', 'template-turn-based', 'template-3d-persistent']);
const reviewedTemplates = {
  'template-realtime': {
    repositoryId: 1247095094,
    sourceSha: 'bea5c38d5dc26e22cde693041a1935e028b7d801',
    binding: 'ROOM',
    className: 'RoomDO',
  },
  'template-turn-based': {
    repositoryId: 1247094985,
    sourceSha: 'f98a5e46ae57509e72605d0d744388d2eca3928a',
    binding: 'GAME',
    className: 'GameDO',
  },
  'template-3d-persistent': {
    repositoryId: 1247141806,
    sourceSha: '273becd1ca8badaa307b755ed271a312304af785',
    binding: 'WORLD',
    className: 'WorldDO',
  },
} as const;

const policySchema = z.strictObject({
  creationId: uuid,
  gameId,
  ownerId,
  template: templateName,
  templateRepoId: id,
  templateSha: sha,
  repoOwnerId: z.literal(281560872),
  accountId: cfId,
  zoneId: cfId,
  // Exact Git blob IDs computed by the reviewed platform scaffold renderer.
  buildBlob: sha,
  callerBlob: sha,
  reusableWorkflowSha: sha,
});
// Require an independently trusted operator policy for *every* transition.
// The adapter must calculate Git blob IDs from the canonical platform renderer
// for this slug/template and read the approved provider account/zone and pinned
// reusable workflow from operator configuration. Never echo caller input.
const operatorPolicySchema = policySchema.pick({
  gameId: true,
  template: true,
  templateRepoId: true,
  templateSha: true,
  repoOwnerId: true,
  accountId: true,
  zoneId: true,
  buildBlob: true,
  callerBlob: true,
  reusableWorkflowSha: true,
});
type PolicyInput = z.infer<typeof policySchema>;
export function pendingProvisionPolicy(input: unknown) {
  const value = policySchema.parse(input);
  if (reservedSlugs.has(value.gameId) || value.gameId.startsWith('template-'))
    throw new Error('Reserved provision target');
  const template = reviewedTemplates[value.template];
  if (value.templateRepoId !== template.repositoryId || value.templateSha !== template.sourceSha)
    throw new Error('Unreviewed template revision');
  return {
    ...value,
    repository: `progamestore-online/${value.gameId}`,
    ref: 'refs/heads/main',
    buildPath: '.github/workflows/pgs-build.yml',
    callerPath: '.github/workflows/pgs-release.yml',
    reusableWorkflowRef: `progamestore-online/platform/.github/workflows/pgs-trusted-release.yml@${value.reusableWorkflowSha}`,
    workerName: `pro${value.gameId}`,
    routePattern: `${value.gameId}.progamestore.online/*`,
    binding: template.binding,
    className: template.className,
    migrationTag: 'v1',
    mainModule: 'worker.js',
    compatibilityDate: '2026-05-01',
    proofPath: 'pgs-release-proof.json',
    artifactName: `pgs-${value.gameId}-release`,
  } as const;
}
type Policy = ReturnType<typeof pendingProvisionPolicy>;

const repositoryIdentity = {
  repoId: id,
  repository: z.string().min(1).max(128),
  repoOwnerId: id,
  ref: z.literal('refs/heads/main'),
};
const evidenceSchema = z.discriminatedUnion('step', [
  z.strictObject({
    step: z.literal('REPOSITORY'),
    ...repositoryIdentity,
    creationId: uuid,
    templateRepoId: id,
    templateSha: sha,
    sourceSha: sha,
    // Must be verified from the creation-specific provenance, not slug alone.
    provenanceVerified: z.literal(true),
  }),
  z.strictObject({
    step: z.literal('SCAFFOLD'),
    ...repositoryIdentity,
    parentSha: sha,
    sourceSha: sha,
    buildBlob: sha,
    buildPath: z.literal('.github/workflows/pgs-build.yml'),
    legacyDeploymentAbsent: z.literal(true),
    callerAbsent: z.literal(true),
  }),
  z.strictObject({
    step: z.literal('OWNER'),
    ...repositoryIdentity,
    ownerId,
    sourceSha: sha,
    creationId: uuid,
    ownerRecordVerified: z.literal(true),
  }),
  z.strictObject({
    step: z.literal('CALLER'),
    ...repositoryIdentity,
    parentSha: sha,
    sourceSha: sha,
    callerBlob: sha,
    callerPath: z.literal('.github/workflows/pgs-release.yml'),
    buildBlob: sha,
    reusableWorkflowRef: z.string().min(1).max(300),
    legacyDeploymentAbsent: z.literal(true),
  }),
]);
type Evidence = z.infer<typeof evidenceSchema>;
type Step = Evidence['step'];
const steps = ['REPOSITORY', 'SCAFFOLD', 'OWNER', 'CALLER'] as const;
type Phase = 'PENDING' | 'WRITE_INTENT' | 'RECONCILE_REQUIRED' | 'AWAITING_FIRST_RELEASE';
interface State {
  policy: Policy;
  phase: Phase;
  revision: number;
  completed: Evidence[];
  intent: { step: Step; attemptId: string; recordedAt: number } | null;
}

// Intentionally requires the same durable transaction for reservation checks, CAS,
// state and audit. The integration must read the creation/owner row and validated
// operator registrations in this callback, fail closed on unknown/malformed config,
// and refuse any existing or statically registered target.
interface Storage {
  sql: SqlStorage;
  transactionSync<T>(callback: () => T): T;
}
interface Admission {
  // Only a slug and reviewed template identity are exposed to this callback.
  // All provider identities, canonical workflow blobs and pin originate in
  // operator policy/renderer, not the request or persisted candidate policy.
  operatorPolicy(game: string, template: Policy['template']): unknown;
  registry(policy: Policy, repoId?: number): boolean;
  // Read only the operator's genuine static registration config (no tokens).
  staticConfig(): Pick<PublisherConfig, 'TRUSTED_PUBLISHER_REGISTRATIONS'>;
}

function verifyEvidence(current: State, input: unknown): Evidence {
  const e = evidenceSchema.parse(input);
  const p = current.policy;
  if (
    e.step !== current.intent?.step ||
    e.repository !== p.repository ||
    e.repoOwnerId !== p.repoOwnerId ||
    e.ref !== p.ref
  )
    throw new Error('Evidence does not match reserved operation');
  const repo = current.completed[0];
  if (e.step !== 'REPOSITORY' && (!repo || e.repoId !== repo.repoId))
    throw new Error('Repository identity changed');
  const scaffold = current.completed[1];
  switch (e.step) {
    case 'REPOSITORY':
      if (
        e.creationId !== p.creationId ||
        e.templateRepoId !== p.templateRepoId ||
        e.templateSha !== p.templateSha
      )
        throw new Error('Wrong repository provenance');
      break;
    case 'SCAFFOLD':
      if (
        e.parentSha !== repo.sourceSha ||
        e.sourceSha === e.parentSha ||
        e.buildBlob !== p.buildBlob
      )
        throw new Error('Wrong scaffold source');
      break;
    case 'OWNER':
      if (
        e.creationId !== p.creationId ||
        e.ownerId !== p.ownerId ||
        e.sourceSha !== scaffold.sourceSha
      )
        throw new Error('Wrong owner/source record');
      break;
    case 'CALLER':
      if (
        e.parentSha !== scaffold.sourceSha ||
        e.sourceSha === e.parentSha ||
        e.buildBlob !== p.buildBlob ||
        e.callerBlob !== p.callerBlob ||
        e.reusableWorkflowRef !== p.reusableWorkflowRef
      )
        throw new Error('Wrong trusted caller source');
      break;
  }
  return e;
}

export class PendingProvisionLedger {
  private readonly storage: Storage;
  private readonly admit: Admission;

  constructor(storage: Storage, admit: Admission) {
    this.storage = storage;
    this.admit = admit;
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS pending_provision_targets (
      game_id TEXT PRIMARY KEY COLLATE NOCASE, creation_id TEXT NOT NULL UNIQUE,
      repo_id INTEGER UNIQUE, worker_key TEXT NOT NULL UNIQUE, route_key TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL, state TEXT NOT NULL
    )`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS pending_provision_audit (
      creation_id TEXT NOT NULL, revision INTEGER NOT NULL, event TEXT NOT NULL,
      state TEXT NOT NULL, PRIMARY KEY(creation_id, revision)
    )`);
  }

  private read(game: string): State | null {
    const row = this.storage.sql
      .exec<{ state: string }>(
        'SELECT state FROM pending_provision_targets WHERE game_id = ?',
        game,
      )
      .toArray()[0];
    return row ? (JSON.parse(row.state) as State) : null;
  }

  private requireAdmission(policy: Policy, repoId?: number) {
    const expected = operatorPolicySchema.safeParse(
      this.admit.operatorPolicy(policy.gameId, policy.template),
    );
    if (
      !expected.success ||
      Object.entries(expected.data).some(([key, value]) => policy[key as keyof Policy] !== value)
    )
      throw new Error('Provision operator policy not verified');
    const registrations = loadRegistrations(this.admit.staticConfig());
    if (
      !registrations ||
      registrations.some(
        (r) =>
          r.gameId === policy.gameId ||
          (repoId !== undefined && r.repoId === repoId) ||
          r.target.routePattern === policy.routePattern ||
          (r.target.accountId === policy.accountId && r.target.workerName === policy.workerName),
      ) ||
      !this.admit.registry(policy, repoId)
    )
      throw new Error('Provision target not admitted');
  }

  private audit(state: State, event: string) {
    this.storage.sql.exec(
      'INSERT INTO pending_provision_audit VALUES (?, ?, ?, ?)',
      state.policy.creationId,
      state.revision,
      event,
      JSON.stringify(state),
    );
  }

  reserve(input: PolicyInput): State {
    const p = pendingProvisionPolicy(input);
    return this.storage.transactionSync(() => {
      const existing = this.read(p.gameId);
      this.requireAdmission(p, existing?.completed[0]?.repoId);
      if (existing) {
        if (JSON.stringify(existing.policy) !== JSON.stringify(p))
          throw new Error('Provision reservation conflict');
        return existing;
      }
      const state: State = {
        policy: p,
        phase: 'PENDING',
        revision: 0,
        completed: [],
        intent: null,
      };
      this.storage.sql.exec(
        'INSERT INTO pending_provision_targets VALUES (?, ?, NULL, ?, ?, ?, ?)',
        p.gameId,
        p.creationId,
        `${p.accountId}/${p.workerName}`,
        `${p.zoneId}/${p.routePattern}`,
        state.revision,
        JSON.stringify(state),
      );
      this.audit(state, 'RESERVED');
      return state;
    });
  }

  private current(game: string, creation: string): State {
    const state = this.read(gameId.parse(game));
    if (!state || state.policy.creationId !== uuid.parse(creation))
      throw new Error('Unknown provision reservation');
    this.requireAdmission(state.policy, state.completed[0]?.repoId);
    return state;
  }

  private write(previous: State, next: State, event: string): State {
    const result = this.storage.sql
      .exec<{ revision: number }>(
        `UPDATE pending_provision_targets SET repo_id = ?, revision = ?, state = ?
         WHERE game_id = ? AND creation_id = ? AND revision = ? RETURNING revision`,
        next.completed[0]?.repoId ?? null,
        next.revision,
        JSON.stringify(next),
        previous.policy.gameId,
        previous.policy.creationId,
        previous.revision,
      )
      .toArray();
    if (result.length !== 1) throw new Error('Provision fence changed');
    this.audit(next, event);
    return next;
  }

  status(game: string, creation: string): State {
    return this.storage.transactionSync(() => this.current(game, creation));
  }

  // Repeating begin never grants a second writer. A crashed/expired intent is
  // permanently fenced until an independent readback proves the exact effect.
  begin(game: string, creation: string, expectedRevision: number, step: Step) {
    return this.storage.transactionSync(() => {
      const old = this.current(game, creation);
      if (old.intent) return { disposition: 'FENCED' as const, state: old };
      if (
        old.revision !== expectedRevision ||
        old.phase !== 'PENDING' ||
        steps[old.completed.length] !== step
      )
        throw new Error('Out-of-order or stale provision request');
      const state = this.write(
        old,
        {
          ...old,
          phase: 'WRITE_INTENT',
          revision: old.revision + 1,
          intent: { step, attemptId: crypto.randomUUID(), recordedAt: Date.now() },
        },
        'WRITE_INTENT',
      );
      return { disposition: 'ACQUIRED' as const, state };
    });
  }

  markUncertain(game: string, creation: string, revision: number, attempt: string): State {
    return this.storage.transactionSync(() => {
      const old = this.current(game, creation);
      if (
        old.revision !== revision ||
        old.phase !== 'WRITE_INTENT' ||
        old.intent?.attemptId !== uuid.parse(attempt)
      )
        throw new Error('Stale provision fence');
      return this.write(
        old,
        { ...old, phase: 'RECONCILE_REQUIRED', revision: old.revision + 1 },
        'UNCERTAIN',
      );
    });
  }

  // Reconciliation accepts positive, exact independently verified effect only;
  // missing/ambiguous evidence leaves the intent fenced, never permits replay.
  settle(
    game: string,
    creation: string,
    revision: number,
    attempt: string,
    input: unknown,
    mode: 'readback' | 'reconcile',
  ): State {
    if (mode !== 'readback' && mode !== 'reconcile') throw new Error('Unknown evidence mode');
    return this.storage.transactionSync(() => {
      const old = this.current(game, creation);
      if (
        old.revision !== revision ||
        old.intent?.attemptId !== uuid.parse(attempt) ||
        (mode === 'readback' ? old.phase !== 'WRITE_INTENT' : old.phase !== 'RECONCILE_REQUIRED')
      )
        throw new Error('Stale provision fence');
      const e = verifyEvidence(old, input);
      this.requireAdmission(old.policy, e.repoId);
      const completed = [...old.completed, e];
      return this.write(
        old,
        {
          ...old,
          phase: completed.length === steps.length ? 'AWAITING_FIRST_RELEASE' : 'PENDING',
          revision: old.revision + 1,
          completed,
          intent: null,
        },
        mode === 'readback' ? 'VERIFIED_EFFECT' : 'RECONCILED_EFFECT',
      );
    });
  }
}
