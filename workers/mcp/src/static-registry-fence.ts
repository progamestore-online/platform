// Dormant registry adapter contract. Existing stateful release tables and
// Cloudflare version receipts are not reused. No production database wiring,
// endpoint, provider or resource access is implemented.
import { z } from 'zod';
import type {
  PreparedStaticPublication,
  StaticAdmissionIdentity,
} from './static-artifact-admission.js';
import {
  staticGameSlug,
  staticHash,
  staticManifestSchema,
  staticPointerSchema,
} from './static-host-contract.js';
import type {
  StaticPublicationEvidence,
  StaticPublicationResult,
  VerifiedStaticPublication,
} from './static-publication.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const dig = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const gameId = z
  .string()
  .refine((value) => staticGameSlug(`${value}.progamestore.online`) === value);
const ownerId = z.string().min(1).max(256);
const etag = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const repo = z.string().regex(/^progamestore-online\/[a-z][a-z0-9-]{0,46}[a-z0-9]$/);
const prior = z.strictObject({ etag, sha256: hash, pointer: staticPointerSchema }).nullable();
export const staticDurableReceiptSchema = z.strictObject({
  schema: z.literal(1),
  hostingMode: z.literal('static-r2'),
  source: z.literal('automatic'),
  gameId,
  ownerId,
  repoId: id,
  repository: repo,
  sourceSha: sha,
  runId: id,
  artifactId: id,
  artifactDigest: dig,
  proofSha256: hash,
  manifestSha256: hash,
  pointerSha256: hash,
  pointerEtag: etag,
  indexSha256: hash,
  verifiedAt: z.string().datetime(),
});
export type StaticDurableReceipt = z.infer<typeof staticDurableReceiptSchema>;
export const staticFenceRecordSchema = z.strictObject({
  // A future platform transaction must increment this monotonic revision on
  // every relevant registration/ownership/attempt/receipt transition.
  revision: id,
  profile: z.literal('pgs-static-v1'),
  gameId,
  ownerId,
  repoId: id,
  repository: repo,
  registrationSha256: hash,
  attemptId: z.string().uuid(),
  phase: z.literal('DEPLOYING'),
  leaseExpiresAt: id,
  sourceSha: sha,
  runId: id,
  artifactId: id,
  artifactDigest: dig,
  releasingRunId: id,
  releasingSha: sha,
  previous: prior,
  priorReceipt: staticDurableReceiptSchema.nullable(),
});
export type StaticFenceRecord = z.infer<typeof staticFenceRecordSchema>;

export interface StaticFenceRegistry {
  // Read one independently provisioned STATIC registration/attempt. Existing
  // direct/stateful games and unregistered slugs must return null. This
  // interface cannot mint a lease or register a game.
  read(gameId: string): Promise<unknown>;
  // Durable activation history includes pruned revisions; no inference from
  // the last four retained manifests. Both queries fail closed on errors.
  hasActivated(gameId: string, sourceSha: string): Promise<boolean>;
  hasAnyActivation(gameId: string): Promise<boolean>;
  // Future implementation MUST atomically CAS the whole record revision,
  // attempt, owner, repo, source, artifact, policy, lease and expected prior
  // receipt against current state, reject any existing history for source,
  // and append immutable history + commit the receipt together. Never retry
  // with an updated expectation; never overwrite an existing receipt.
  commitReceipt(
    expected: Readonly<StaticFenceRecord>,
    receipt: Readonly<StaticDurableReceipt>,
  ): Promise<boolean>;
}

export interface StaticFenceContext {
  registry: StaticFenceRegistry;
  // Independently verified current main and descendant lineage (new source
  // cannot be a rollback or rewritten history). Held under the same trusted
  // release admission; no request-supplied boolean. External registry changes
  // must invalidate the lease and increment its revision.
  assertCurrentSource(record: Readonly<StaticFenceRecord>): Promise<void>;
  // Independently fetch live HTTPS root/index, marker and proof, generation
  // index and private active pointer with correct origin/provider identities.
  // Must never trust request/receipt or cached public proof. No actual
  // provider calls in this dormant adapter.
  observeLive(record: Readonly<StaticFenceRecord>): Promise<unknown>;
}
const observedSchema = z.strictObject({
  gameId,
  ownerId,
  repoId: id,
  repository: repo,
  sourceSha: sha,
  proofSha256: hash,
  indexSha256: hash,
  generationIndexSha256: hash,
  manifestSha256: hash,
  pointerSha256: hash,
  pointerEtag: etag,
});
async function digest(value: unknown): Promise<string> {
  return staticHash(new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer);
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function createStaticFenceAdapter(game: string, attemptId: string, ctx: StaticFenceContext) {
  gameId.parse(game);
  z.string().uuid().parse(attemptId);
  async function read(): Promise<StaticFenceRecord> {
    const r = freeze(staticFenceRecordSchema.parse(await ctx.registry.read(game)));
    if (
      r.gameId !== game ||
      r.attemptId !== attemptId ||
      r.repository !== `progamestore-online/${game}` ||
      r.leaseExpiresAt <= Date.now() ||
      r.runId === r.releasingRunId
    )
      throw Error('Stale static release fence');
    if (r.previous === null) {
      if (r.priorReceipt !== null || (await ctx.registry.hasAnyActivation(game)) !== false)
        throw Error('Static previous receipt/history mismatch');
    } else {
      const p = r.previous.pointer,
        q = r.priorReceipt;
      if (
        !q ||
        p.gameId !== game ||
        p.ownerId !== r.ownerId ||
        p.repoId !== r.repoId ||
        q.gameId !== game ||
        q.ownerId !== r.ownerId ||
        q.repoId !== r.repoId ||
        q.repository !== r.repository ||
        q.sourceSha !== p.active.sha ||
        q.manifestSha256 !== p.active.manifestSha256 ||
        q.pointerSha256 !== r.previous.sha256 ||
        q.pointerEtag !== r.previous.etag ||
        [p.active, ...p.retained].some((v) => v.sha === r.sourceSha) ||
        (await ctx.registry.hasAnyActivation(game)) !== true ||
        (await ctx.registry.hasActivated(game, q.sourceSha)) !== true
      )
        throw Error('Static previous receipt/history mismatch');
    }
    if ((await ctx.registry.hasActivated(game, r.sourceSha)) !== false)
      throw Error('Static source already in activation history');
    await ctx.assertCurrentSource(r);
    // Re-read exact snapshot after asynchronous lineage/history checks;
    // neither stale records nor lease expiration can become a valid fence.
    if (
      !same(staticFenceRecordSchema.parse(await ctx.registry.read(game)), r) ||
      r.leaseExpiresAt <= Date.now()
    )
      throw Error('Stale static release fence');
    return r;
  }
  async function assertIdentity(identity: StaticAdmissionIdentity): Promise<StaticFenceRecord> {
    const r = await read();
    const { registration, request } = identity;
    if (
      registration.profile !== r.profile ||
      registration.gameId !== r.gameId ||
      registration.ownerId !== r.ownerId ||
      registration.repoId !== r.repoId ||
      (await digest(registration)) !== r.registrationSha256 ||
      request.gameId !== r.gameId ||
      request.sourceSha !== r.sourceSha ||
      request.buildRunId !== r.runId ||
      request.artifactId !== r.artifactId ||
      request.artifactDigest !== r.artifactDigest ||
      identity.releasingRunId !== r.releasingRunId ||
      identity.releasingSha !== r.releasingSha ||
      !same(prior.parse(identity.previous), r.previous)
    )
      throw Error('Static admission identity drift');
    return r;
  }
  function assertAdmission(admission: Readonly<VerifiedStaticPublication>, r: StaticFenceRecord) {
    const manifest = staticManifestSchema.parse(admission.manifest);
    const proof = manifest.assets.find((asset) => asset.path === 'pgs-release-proof.json');
    if (
      !proof ||
      manifest.gameId !== r.gameId ||
      manifest.ownerId !== r.ownerId ||
      manifest.repoId !== r.repoId ||
      manifest.sourceSha !== r.sourceSha ||
      manifest.artifactDigest !== r.artifactDigest ||
      admission.repository !== r.repository ||
      admission.runId !== r.runId ||
      admission.artifactId !== r.artifactId ||
      admission.proofSha256 !== proof.sha256 ||
      !same(prior.parse(admission.previous), r.previous)
    )
      throw Error('Static publication admission identity mismatch');
  }
  return {
    // Phase3 reads the independently registered static identity; the actual
    // signature and artifact verification remain in prepareStaticPublication.
    async readCurrentGame() {
      const r = await read();
      return {
        profile: r.profile,
        gameId: r.gameId,
        ownerId: r.ownerId,
        repoId: r.repoId,
        repository: r.repository,
      };
    },
    async assertReleaseFence(identity: StaticAdmissionIdentity): Promise<void> {
      await assertIdentity(identity);
    },
    // Phase2 callback is pinned to exactly the verified phase3 admission and
    // same releasing workflow/attempt, never a fresh request.
    bindPublication(prepared: PreparedStaticPublication) {
      const expected = freeze(structuredClone(prepared.admission));
      const identity = freeze(structuredClone(prepared.identity));
      return async (candidate: Readonly<VerifiedStaticPublication>) => {
        if (!same(candidate, expected)) throw Error('Static publication admission drift');
        assertAdmission(candidate, await assertIdentity(identity));
      };
    },
    async commitVerifiedReceipt(
      prepared: PreparedStaticPublication,
      result: StaticPublicationResult,
    ): Promise<StaticDurableReceipt> {
      if (result.status !== 'verified') throw Error('Static activation not verified');
      const admission = freeze(structuredClone(prepared.admission));
      const identity = freeze(structuredClone(prepared.identity));
      const r = await assertIdentity(identity);
      const manifest = staticManifestSchema.parse(admission.manifest);
      const manifestSha256 = await digest(manifest);
      const pointer = staticPointerSchema.parse({
        schema: 1,
        hostingMode: 'static-r2',
        gameId: r.gameId,
        ownerId: r.ownerId,
        repoId: r.repoId,
        active: { sha: r.sourceSha, manifestSha256 },
        retained: r.previous
          ? [r.previous.pointer.active, ...r.previous.pointer.retained].slice(0, 4)
          : [],
      });
      const index = manifest.assets.find((asset) => asset.path === 'index.html');
      const proof = manifest.assets.find((asset) => asset.path === 'pgs-release-proof.json');
      if (
        !index ||
        !proof ||
        manifest.gameId !== r.gameId ||
        manifest.ownerId !== r.ownerId ||
        manifest.repoId !== r.repoId ||
        manifest.sourceSha !== r.sourceSha ||
        manifest.artifactDigest !== r.artifactDigest ||
        admission.repository !== r.repository ||
        admission.runId !== r.runId ||
        admission.artifactId !== r.artifactId ||
        admission.proofSha256 !== proof.sha256 ||
        !same(prior.parse(admission.previous), r.previous)
      )
        throw Error('Static receipt admission mismatch');
      const expected: StaticPublicationEvidence = {
        gameId: r.gameId,
        ownerId: r.ownerId,
        repoId: r.repoId,
        repository: r.repository,
        sourceSha: r.sourceSha,
        runId: r.runId,
        artifactId: r.artifactId,
        artifactDigest: r.artifactDigest,
        proofSha256: proof.sha256,
        manifestSha256,
        pointerSha256: await digest(pointer),
        pointerEtag: etag.parse(result.evidence.pointerEtag),
      };
      // Field order of evidence isn't authoritative; strict receipt parse
      // below rejects extras, then compare against independently recomputed
      // values, not the reported provider evidence alone.
      const candidateReceipt = freeze(
        staticDurableReceiptSchema.parse({
          schema: 1,
          hostingMode: 'static-r2',
          source: 'automatic',
          ...result.evidence,
          indexSha256: index.sha256,
          verifiedAt: new Date().toISOString(),
        }),
      );
      for (const k of Object.keys(expected) as Array<keyof StaticPublicationEvidence>) {
        if (candidateReceipt[k] !== expected[k]) throw Error('Static pointer evidence mismatch');
      }
      const live = observedSchema.parse(await ctx.observeLive(r));
      if (
        !same(
          live,
          observedSchema.parse({
            gameId: r.gameId,
            ownerId: r.ownerId,
            repoId: r.repoId,
            repository: r.repository,
            sourceSha: r.sourceSha,
            proofSha256: proof.sha256,
            indexSha256: index.sha256,
            generationIndexSha256: index.sha256,
            manifestSha256,
            pointerSha256: expected.pointerSha256,
            pointerEtag: expected.pointerEtag,
          }),
        )
      )
        throw Error('Static live readback mismatch');
      const final = await assertIdentity(identity);
      if (!same(final, r)) throw Error('Stale static receipt fence');
      const receipt = freeze(
        staticDurableReceiptSchema.parse({
          ...candidateReceipt,
          verifiedAt: new Date().toISOString(),
        }),
      );
      if ((await ctx.registry.commitReceipt(final, receipt)) !== true)
        throw Error('Static receipt CAS conflict; reconciliation required');
      return receipt;
    },
  };
}
