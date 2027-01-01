import { z } from 'zod';

const gameId = z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const date = z.string().datetime({ offset: true });
const owner = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:@|/-]+$/);
const template = z.enum(['template-realtime', 'template-turn-based', 'template-3d-persistent']);
const policySchema = z.strictObject({
  authorizationId: uuid,
  gameId,
  repoId: id,
  repoOwnerId: id,
  ownerId: owner,
  template,
  reviewedAt: date,
  expiresAt: date,
  // The policy is an operator review of the linkage between the authenticated
  // PGS subject and the verified GitHub administrator, never caller input.
  admin: z.strictObject({
    login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
    userId: id,
    mode: z.enum(['github-readback', 'operator-attested']),
    evidenceDigest: digest,
  }),
  baseline: z.strictObject({
    sourceSha: sha,
    versionId: uuid,
    deploymentId: uuid,
    routeId: cfId,
    targetDigest: digest,
  }),
});
export type LegacyAdoptionPolicy = z.infer<typeof policySchema>;
export const legacyAdoptionMaxAge = 5 * 60_000;
const maxPolicyAge = 30 * 60_000;

/** Explicitly reviewed legacy adoption candidates, not automatic catalogue entries.
 * Fixed protected games are not adoptable. Every candidate still requires its
 * own fresh operator policy, immutable repo/owner IDs and full live baseline.
 */
const adoptableLegacy = Object.freeze({
  influenca: { id: 'influenca', name: 'Influenca', repo: 'progamestore-online/influenca' },
  'kpop-world': { id: 'kpop-world', name: 'K-pop World', repo: 'progamestore-online/kpop-world' },
  'pop-world': { id: 'pop-world', name: 'Pop World', repo: 'progamestore-online/pop-world' },
});
export function knownLegacyGame(id: string): { id: string; name: string; repo: string } | null {
  return Object.hasOwn(adoptableLegacy, id)
    ? adoptableLegacy[id as keyof typeof adoptableLegacy]
    : null;
}

export function loadLegacyAdoptionPolicy(
  config: { LEGACY_GAME_ADOPTION?: string },
  now = Date.now(),
): LegacyAdoptionPolicy | null {
  try {
    const raw = config.LEGACY_GAME_ADOPTION;
    if (!raw || raw.length > 8192) return null;
    const p = policySchema.parse(JSON.parse(raw));
    const reviewed = Date.parse(p.reviewedAt);
    const expires = Date.parse(p.expiresAt);
    if (
      reviewed > now ||
      expires <= now ||
      expires <= reviewed ||
      expires - reviewed > maxPolicyAge ||
      p.baseline.versionId === p.baseline.deploymentId ||
      !knownLegacyGame(p.gameId)
    )
      return null;
    return p;
  } catch {
    return null;
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}
export function legacyAdoptionCanonical(value: unknown): string {
  return JSON.stringify(canonical(value));
}
export async function legacyAdoptionDigest(value: unknown): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(legacyAdoptionCanonical(value))),
  );
  return `sha256:${Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')}`;
}

export interface LegacyGameRow {
  id: string;
  name: string;
  repo: string;
  ownerId: string | null;
  state: string;
  createdAt: string | null;
  description: string | null;
  category: string | null;
}
export interface LegacyCreationRow {
  creationId: string;
  gameId: string;
  name: string;
  template: string;
  ownerId: string;
  state: string;
  reserveStep: string;
  repoStep: string;
  scaffoldStep: string;
  ownerStep: string;
  repoId: number | null;
  error: string | null;
  description: string | null;
  category: string | null;
}
export interface LegacyAdoptionAudit {
  gameId: string;
  ownerId: string;
  authorizationId: string;
  confirmationDigest: string;
  creationId: string;
  repoId: number;
  template: string;
}
export interface LegacySnapshot {
  game: LegacyGameRow | null;
  creation: LegacyCreationRow | null;
  releaseExists: boolean;
  audit: LegacyAdoptionAudit | null;
}
export interface LegacyAdoptionEvidence {
  gameId: string;
  ownerId: string;
  authorizationId: string;
  repoId: number;
  template: string;
  policyDigest: string;
  registrationDigest: string;
  snapshot: LegacySnapshot;
  github: {
    repoId: number;
    repoOwnerId: number;
    sourceSha: string;
    adminMode: 'github-readback' | 'operator-attested';
    adminLogin: string;
    adminUserId: number;
    adminEvidenceDigest: string;
  };
  target: {
    accountId: string;
    workerName: string;
    zoneId: string;
    routeId: string;
    routePattern: string;
  };
  baseline: LegacyAdoptionPolicy['baseline'];
  observedAt: string;
}

const completeCreation = (c: LegacyCreationRow | null, p: LegacyAdoptionPolicy): boolean =>
  !!c &&
  c.gameId === p.gameId &&
  c.ownerId === p.ownerId &&
  c.repoId === p.repoId &&
  c.template === p.template &&
  c.state === 'complete' &&
  [c.reserveStep, c.repoStep, c.scaffoldStep, c.ownerStep].every(
    (s) => s === 'done' || s === 'already',
  ) &&
  c.error === null;

/** Refuse unknown, non-null owner, conflicting template, active or recorded release. */
export function adoptionState(
  snapshot: LegacySnapshot,
  p: LegacyAdoptionPolicy,
): 'READY' | 'ALREADY_ADOPTED' {
  const known = knownLegacyGame(p.gameId);
  const g = snapshot.game;
  const c = snapshot.creation;
  const a = snapshot.audit;
  if (!known || (g && (g.id !== known.id || g.repo !== known.repo)))
    throw new Error('Legacy adoption state changed');
  if (a) {
    if (
      a.gameId === p.gameId &&
      a.ownerId === p.ownerId &&
      a.authorizationId === p.authorizationId &&
      a.repoId === p.repoId &&
      a.template === p.template &&
      g?.ownerId === p.ownerId &&
      completeCreation(c, p) &&
      c?.creationId === a.creationId
    )
      return 'ALREADY_ADOPTED';
    throw new Error('Legacy adoption already recorded');
  }
  if (
    snapshot.releaseExists ||
    (g && g.ownerId !== null) ||
    (g && !['unknown', 'ready', 'published'].includes(g.state)) ||
    (c && (!g || !completeCreation(c, p)))
  )
    throw new Error('Legacy adoption state changed');
  return 'READY';
}

export function validObservation(
  observedAt: string,
  policy: LegacyAdoptionPolicy,
  now: number,
): boolean {
  const t = Date.parse(observedAt);
  return (
    Number.isFinite(t) &&
    t >= Date.parse(policy.reviewedAt) &&
    t <= now &&
    now - t <= legacyAdoptionMaxAge &&
    now < Date.parse(policy.expiresAt)
  );
}
