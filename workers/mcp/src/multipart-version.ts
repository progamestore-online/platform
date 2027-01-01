// Dormant exact version plan and read-only provider verifier. No POST, traffic
// activation, receipt, live wiring or credential resource. Provider transport
// must separately enforce signed admission, exact registered target and fence.
import { z } from 'zod';
import { multipartContentType, openStagedMultipart } from './multipart-artifact.js';
import type { MultipartStageIdentity } from './multipart-stage-ledger.js';
import {
  loadRegistrations,
  type Registration,
  type TrustedRegistrationConfig,
} from './trusted-publisher.js';
import {
  CloudflareWorkerProvider,
  canonicalBindings,
  type RegisteredBinding,
} from './trusted-release.js';

const uuid = z.string().uuid(),
  sha = z.string().regex(/^[a-f0-9]{40}$/),
  hash = z.string().regex(/^[a-f0-9]{64}$/);
const baselineSchema = z.strictObject({
  gameId: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/),
  versionId: uuid,
  deploymentId: uuid,
  routeId: z.string().regex(/^[a-f0-9]{32}$/),
  sha,
  proofSha256: hash.nullable(),
});
export type StagedInput = Parameters<typeof openStagedMultipart>[0];
const maxModules = 16,
  maxModuleBytes = 5 * 1024 * 1024;
const moduleSchema = z.strictObject({
  path: z.string().regex(/^modules\/[A-Za-z0-9_./-]{1,240}\.(js|mjs|wasm)$/),
  size: z.number().int().min(0).max(maxModuleBytes),
  sha256: hash,
});
const runtimeSchema = z.strictObject({
  compatibilityDate: z.string(),
  flags: z.array(z.string()).max(32),
  migrationTag: z.string().min(1).max(128).nullable(),
  usageModel: z.string().nullable(),
  exportsDigest: hash.nullable(),
});
export const versionPlanSchema = z.strictObject({
  modules: z.array(moduleSchema).min(1).max(maxModules),
  modulesSha256: hash,
  metadataSha256: hash,
  manifestSha256: hash,
  retainedSha256: hash,
  baseline: baselineSchema,
  baselineRuntime: runtimeSchema,
  registrationSha256: hash,
  proofSha256: hash,
  indexBodySha256: hash,
});
export type VersionPlan = z.infer<typeof versionPlanSchema>;
export async function versionDigest(value: unknown) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))),
    ),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
}
const canonicalJson = (x: unknown): unknown =>
  Array.isArray(x)
    ? x.map(canonicalJson)
    : x !== null && typeof x === 'object'
      ? Object.fromEntries(
          Object.entries(x)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => [k, canonicalJson(v)]),
        )
      : x;
function metadataNoToken(
  value: Awaited<ReturnType<CloudflareWorkerProvider['createAssetMetadata']>>,
) {
  const { jwt: _, ...assets } = value.assets;
  return { ...value, assets };
}
export interface VersionReadContext {
  config: TrustedRegistrationConfig;
  approvedBaseline: unknown;
  cloudflareReadToken: string;
  cloudflareFetch: typeof fetch;
  // Future signed source / exact owner / runtime routing / retained admission.
  assertAdmission: () => Promise<void>;
  // Independent immutable-version adapter must read actual module bytes and
  // provider asset manifest/config, not echo the requested plan or ETag.
  verifyImmutableContents: (
    expected: Readonly<{
      versionId: string;
      modules: VersionPlan['modules'];
      modulesSha256: string;
      manifestSha256: string;
      assetConfig: Registration['target']['assetConfig'];
      proofSha256: string;
    }>,
  ) => Promise<boolean>;
}
async function context(i: MultipartStageIdentity, ctx: VersionReadContext) {
  await ctx.assertAdmission();
  const entry = loadRegistrations(ctx.config)?.find((x) => x.gameId === i.gameId),
    baseline = baselineSchema.parse(ctx.approvedBaseline);
  if (
    !entry ||
    !ctx.cloudflareReadToken ||
    entry.repoId !== i.repoId ||
    entry.artifactName !== `pgs-${i.gameId}-index` ||
    entry.proofPath !== 'pgs-release-proof.json' ||
    baseline.gameId !== i.gameId ||
    baseline.sha === i.sourceSha ||
    baseline.routeId !== entry.target.routeId ||
    (await versionDigest(entry)) !== i.registrationSha256 ||
    (await versionDigest(baseline)) !== i.baselineSha256
  )
    throw new Error('Version operator admission mismatch');
  const provider = new CloudflareWorkerProvider(
      ctx.cloudflareReadToken,
      entry.target,
      ctx.cloudflareFetch,
    ),
    base = `https://api.cloudflare.com/client/v4/accounts/${entry.target.accountId}/workers/scripts/${entry.target.workerName}`;
  const get = async (path: string) => {
    const response = await ctx.cloudflareFetch(base + path, {
      method: 'GET',
      headers: { Authorization: `Bearer ${ctx.cloudflareReadToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok || response.redirected || !response.body)
      throw new Error('Version read unavailable');
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const x = await reader.read();
        if (x.done) break;
        length += x.value.length;
        if (length > 1024 * 1024) {
          await reader.cancel();
          throw new Error('Version read too large');
        }
        chunks.push(x.value);
      }
    } finally {
      reader.releaseLock();
    }
    const data = new Uint8Array(length);
    let off = 0;
    for (const chunk of chunks) {
      data.set(chunk, off);
      off += chunk.length;
    }
    return z
      .object({ success: z.literal(true), result: z.unknown() })
      .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))).result;
  };
  const checkBase = async () => {
    if (
      !(await provider.verifyCurrentDeployment(baseline)) ||
      (await provider.publicAssetHash(entry.proofPath)) !== baseline.proofSha256
    )
      throw new Error('Active version baseline drift');
  };
  const checkLatest = async (expected: string) => {
    const list = z
      .object({ items: z.array(z.object({ id: uuid })).length(1) })
      .parse(await get('/versions?page=1&per_page=1&deployable=false'));
    if (list.items[0].id !== expected) throw new Error('Latest version drift');
  };
  const readRuntime = async (versionId: string) => {
    const v = z
      .object({
        id: uuid,
        number: z.number().int().positive(),
        resources: z.object({
          bindings: z.array(z.unknown()).max(32),
          script_runtime: z.object({
            compatibility_date: z.string(),
            compatibility_flags: z.array(z.string()).max(32).optional(),
            migration_tag: z.string().min(1).max(128).optional(),
            usage_model: z.string().optional(),
            exports: z.unknown().optional(),
            limits: z.unknown().optional(),
          }),
        }),
      })
      .parse(await get(`/versions/${versionId}`));
    const runtime = v.resources.script_runtime,
      flags = [...(runtime.compatibility_flags ?? [])].sort(),
      r = entry.target;
    const actual = canonicalBindings(v.resources.bindings as RegisteredBinding[], r.workerName);
    if (
      v.id !== versionId ||
      !actual ||
      actual !== canonicalBindings(r.bindingResources) ||
      runtime.compatibility_date !== r.compatibilityDate ||
      JSON.stringify(flags) !== JSON.stringify([...r.compatibilityFlags].sort()) ||
      new Set(flags).size !== flags.length ||
      runtime.limits !== undefined ||
      (r.bindingResources.some((b) => b.type === 'durable_object_namespace') &&
        !runtime.migration_tag)
    )
      throw new Error('Version bindings/runtime mismatch');
    return {
      number: v.number,
      runtime: runtimeSchema.parse({
        compatibilityDate: runtime.compatibility_date,
        flags,
        migrationTag: runtime.migration_tag ?? null,
        usageModel: runtime.usage_model ?? null,
        exportsDigest:
          runtime.exports === undefined
            ? null
            : await versionDigest(canonicalJson(runtime.exports)),
      }),
    };
  };
  return { entry, baseline, provider, base, checkBase, checkLatest, readRuntime };
}
export async function deriveMultipartVersionPlan(
  i: MultipartStageIdentity,
  input: StagedInput,
  manifestSha256: string,
  retainedSha256: string,
  ctx: VersionReadContext,
): Promise<VersionPlan> {
  const c = await context(i, ctx),
    staged = await openStagedMultipart(input),
    s = staged.summary;
  if (
    s.attemptId !== i.attemptId ||
    s.repoId !== i.repoId ||
    s.sourceSha !== i.sourceSha ||
    s.runId !== i.runId ||
    s.indexArtifactId !== i.indexArtifactId ||
    s.indexArtifactDigest !== i.indexArtifactDigest ||
    s.repo !== `progamestore-online/${i.gameId}` ||
    s.proofSha256 === c.baseline.proofSha256
  )
    throw new Error('Version artifact anchor mismatch');
  const modules = staged.files
    .filter((f) => f.path.startsWith('modules/'))
    .map((f) => moduleSchema.parse(f))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (
    !modules.length ||
    modules.length > maxModules ||
    modules.reduce((n, f) => n + f.size, 0) > maxModuleBytes ||
    !modules.some((f) => f.path === `modules/${c.entry.target.mainModule}`)
  )
    throw new Error('Version modules exceed reviewed bounds');
  await c.checkBase();
  await c.checkLatest(c.baseline.versionId);
  const prior = await c.readRuntime(c.baseline.versionId);
  const metadata = metadataNoToken(
    await c.provider.createAssetMetadata(c.entry.target, 'pgs-placeholder-not-token'),
  );
  await ctx.assertAdmission();
  return versionPlanSchema.parse({
    modules,
    modulesSha256: await versionDigest(modules),
    metadataSha256: await versionDigest(metadata),
    manifestSha256,
    retainedSha256,
    baseline: c.baseline,
    baselineRuntime: prior.runtime,
    registrationSha256: i.registrationSha256,
    proofSha256: s.proofSha256,
    indexBodySha256: s.indexBodySha256,
  });
}
export async function buildDormantVersionForm(
  i: MultipartStageIdentity,
  input: StagedInput,
  plan: VersionPlan,
  completionJwt: string,
  ctx: VersionReadContext,
) {
  const actual = await deriveMultipartVersionPlan(
    i,
    input,
    plan.manifestSha256,
    plan.retainedSha256,
    ctx,
  );
  if ((await versionDigest(actual)) !== (await versionDigest(plan)))
    throw new Error('Version plan drift');
  const c = await context(i, ctx),
    staged = await openStagedMultipart(input),
    metadata = await c.provider.createAssetMetadata(c.entry.target, completionJwt);
  if ((await versionDigest(metadataNoToken(metadata))) !== plan.metadataSha256)
    throw new Error('Version metadata drift');
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  const wanted = new Map(plan.modules.map((f) => [f.path, f]));
  let count = 0;
  await staged.walk(new Set(wanted.keys()), async (f, bytes) => {
    const p = wanted.get(f.path);
    if (!p || p.size !== bytes.length || p.sha256 !== f.sha256)
      throw new Error('Version module mismatch');
    const name = f.path.slice(8);
    form.append(
      name,
      new Blob([new Uint8Array(bytes)], {
        type: /\.m?js$/i.test(name)
          ? 'application/javascript+module'
          : multipartContentType(f.path)!,
      }),
      name,
    );
    count++;
  });
  if (count !== plan.modules.length) throw new Error('Missing version modules');
  await c.checkBase();
  await c.checkLatest(c.baseline.versionId);
  await ctx.assertAdmission();
  return {
    url: `${c.base}/versions${c.entry.target.bindingResources.some((b) => b.type === 'secret_text') ? '?bindings_inherit=strict' : ''}`,
    form,
  };
}
export async function verifyDormantUploadedVersion(
  i: MultipartStageIdentity,
  plan: VersionPlan,
  candidateId: string,
  ctx: VersionReadContext,
) {
  uuid.parse(candidateId);
  if (candidateId === plan.baseline.versionId || candidateId === plan.baseline.deploymentId)
    throw new Error('Candidate version identity invalid');
  const c = await context(i, ctx);
  if (
    (await versionDigest(c.baseline)) !== (await versionDigest(plan.baseline)) ||
    i.registrationSha256 !== plan.registrationSha256
  )
    throw new Error('Version baseline mismatch');
  await c.checkBase();
  await c.checkLatest(candidateId);
  const before = await c.readRuntime(c.baseline.versionId),
    after = await c.readRuntime(candidateId);
  if (
    after.number !== before.number + 1 ||
    (await versionDigest(before.runtime)) !== (await versionDigest(plan.baselineRuntime)) ||
    (await versionDigest(after.runtime)) !== (await versionDigest(plan.baselineRuntime))
  )
    throw new Error('Candidate runtime drift');
  if (
    (await ctx.verifyImmutableContents(
      Object.freeze({
        versionId: candidateId,
        modules: structuredClone(plan.modules),
        modulesSha256: plan.modulesSha256,
        manifestSha256: plan.manifestSha256,
        assetConfig: structuredClone(c.entry.target.assetConfig),
        proofSha256: plan.proofSha256,
      }),
    )) !== true
  )
    throw new Error('Candidate immutable bytes/assets proof unavailable');
  await c.checkBase();
  await c.checkLatest(candidateId);
  await ctx.assertAdmission();
  return {
    versionId: candidateId,
    versionNumber: after.number,
    routeId: c.baseline.routeId,
    proofSha256: plan.proofSha256,
    modulesSha256: plan.modulesSha256,
    manifestSha256: plan.manifestSha256,
  };
}
