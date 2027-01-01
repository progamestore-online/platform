// Dormant WfP HTTP transport draft. Uses actual API shapes with synthetic-only
// credentials and injected transport. No production entrypoint, runtime flag,
// route/public host activation, provider permission change or retry exists.
import { z } from 'zod';
import { parseArtifactManifest } from './artifact-manifest.js';
import { firstAssetEntriesSchema, firstAssetManifest } from './first-asset-proof.js';
import { verifyInitialBuild } from './first-provision-broker.js';
import { PendingProvisionLedger } from './pending-provision.js';
import { statefulFirstAdmission, verifyStatefulRepository } from './stateful-first-admission.js';
import { extractArtifact, fetchTrustedArtifact } from './trusted-artifact.js';
import { assertWfpVacancy, prepareWfpFirst, wfpFirstReadOnlyPlan } from './wfp-stateful-first.js';

const cfId = z.string().regex(/^[a-f0-9]{32}$/);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
const name = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = integer.min(1);
const releaseRequest = z.strictObject({
  gameId: name,
  sourceSha: sha,
  buildRunId: positive,
  artifactId: positive,
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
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
const intentSchema = z.strictObject({
  phase: z.literal('WRITE_INTENT_NOT_EXECUTED'),
  game: name,
  creation: uuid,
  repoId: positive,
  authorizationId: uuid,
  scopeReceiptSha256: hash,
  namespaceId: uuid,
  namespaceName: name,
  plan: z.unknown(),
  pendingRevision: integer,
  build: buildSchema,
});
const scopeSchema = z.strictObject({
  profile: z.literal('wfp-namespace-upload-v1'),
  mode: z.literal('synthetic-only'),
  accountId: cfId,
  namespaceId: uuid,
  namespaceName: name,
  scopeReceiptSha256: hash,
  authorizationId: uuid,
  expiresAt: positive,
  tokenMode: z.literal('single-namespace-editor-only'),
  exclusiveWriter: z.literal(true),
  untrustedNamespace: z.literal(true),
  hostMappingAbsent: z.literal(true),
});
type Scope = z.infer<typeof scopeSchema>;
type Context = Parameters<typeof prepareWfpFirst>[0] & { namespaceUploadConfig(): unknown };
type Reader = Parameters<typeof prepareWfpFirst>[7];
type Intent = z.infer<typeof intentSchema>;
const envelope = <T extends z.ZodType>(result: T) =>
  z.strictObject({
    success: z.literal(true),
    errors: z.array(z.unknown()).length(0),
    messages: z.array(z.unknown()).length(0),
    result,
  });
const nsSchema = envelope(
  z.object({
    namespace_id: uuid,
    namespace_name: name,
    trusted_workers: z.literal(false),
    script_count: integer.max(10000),
  }),
);
const scriptListSchema = envelope(
  z
    .array(
      z.object({
        dispatch_namespace: name,
        script: z.object({ id: z.string().min(1).max(128), tag: cfId }),
      }),
    )
    .max(10000),
);
const jwt = z.string().regex(/^synthetic-wfp-[A-Za-z0-9._-]{1,256}$/);
const sessionSchema = envelope(
  z.strictObject({ jwt, buckets: z.array(z.array(cfId).min(1).max(500)).max(500) }),
);
const bucketSchema = envelope(z.strictObject({ jwt: jwt.optional() }));
const scriptSchema = z.object({
  id: name,
  tag: cfId,
  etag: z.string().min(1).max(256),
  migration_tag: z.literal('v1'),
  has_assets: z.literal(true),
  has_modules: z.literal(true),
  compatibility_date: z.string(),
  compatibility_flags: z.array(z.string()).length(0),
  tags: z.array(z.string()).length(1),
  exports: z.record(
    z.string(),
    z.object({ type: z.string(), storage: z.string().optional(), state: z.string().optional() }),
  ),
});
const uploadSchema = envelope(scriptSchema.extend({ entry_point: z.literal('worker.js') }));
const detailSchema = envelope(z.object({ dispatch_namespace: name, script: scriptSchema }));
const bindingsSchema = envelope(
  z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({ type: z.literal('assets'), name: z.literal('ASSETS') }),
        z.strictObject({
          type: z.literal('durable_object_namespace'),
          name: z.string(),
          class_name: z.string(),
          namespace_id: cfId,
          // Provider may omit local script/namespace or explicitly identify it.
          script_name: z.string().optional(),
          dispatch_namespace: z.string().optional(),
        }),
      ]),
    )
    .length(2),
);
const maxArchive = 4 * 1024 * 1024,
  maxExpanded = 12 * 1024 * 1024,
  maxResponse = 2 * 1024 * 1024;
type State = {
  stage: string;
  revision: number;
  sourceSha: string;
  intentSha256: string;
  tag?: string;
  doNamespaceId?: string;
  moduleSha256?: string;
};
const digest = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
const textBytes = (s: string) => new TextEncoder().encode(s);
const encode = (input: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < input.length; i += 8192)
    binary += String.fromCharCode(...input.subarray(i, i + 8192));
  return btoa(binary);
};
async function bounded(response: Response, limit: number) {
  if (!response.body || response.redirected) throw new Error('WfP response missing or redirected');
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new Error('WfP response exceeds limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, off);
    off += chunk.length;
  }
  return bytes;
}
async function json(response: Response, status = 200) {
  if (
    response.status !== status ||
    response.redirected ||
    !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')
  )
    throw new Error('WfP provider response rejected');
  return JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(await bounded(response, maxResponse)),
  );
}
function scope(ctx: Context): Scope {
  const o = scopeSchema.parse(ctx.namespaceUploadConfig()),
    now = ctx.now?.() ?? Date.now();
  if (o.expiresAt <= now || o.expiresAt - now > 30 * 60_000)
    throw new Error('WfP upload scope unavailable');
  return o;
}
/** Separate metadata read authority preserves the narrower namespace editor
 * grant. The supplied reader returns the actual documented namespace envelope;
 * its identity/capability provenance must be independently verified by the
 * eventual operator integration. No broad account read/write fallback.
 */
export interface SyntheticWfpTransport {
  mode: 'synthetic-only';
  namespaceToken: (scope: Readonly<Scope>) => Promise<string | null>;
  namespaceReadback: (scope: Readonly<Scope>) => Promise<unknown>;
  providerFetch: typeof fetch;
  occupancy: Reader;
}
function readIntent(ctx: Context, game: string, creation: string) {
  const row = ctx.storage.sql
    .exec<{ intent: string }>(
      'SELECT intent FROM wfp_stateful_first_intents WHERE game_id=? AND creation_id=?',
      game,
      creation,
    )
    .toArray()[0];
  if (!row) throw new Error('WfP first upload not fenced');
  return { raw: row.intent, intent: intentSchema.parse(JSON.parse(row.intent)) };
}
/** Every POST/PUT is preceded by a committed stage CAS; any crash, response
 * ambiguity, expiry or conflict permanently fences the attempt. No token is
 * persisted, no PUT retry or recovery/adoption is offered by this draft. */
class UploadFence {
  private readonly ctx: Context;
  private readonly game: string;
  private readonly creation: string;
  private readonly exactIntent: string;
  constructor(ctx: Context, game: string, creation: string, exactIntent: string) {
    this.ctx = ctx;
    this.game = game;
    this.creation = creation;
    this.exactIntent = exactIntent;
  }
  private get() {
    const r = this.ctx.storage.sql
      .exec<{ state: string }>(
        'SELECT state FROM wfp_namespace_upload WHERE game_id=? AND creation_id=?',
        this.game,
        this.creation,
      )
      .toArray()[0];
    return r ? (JSON.parse(r.state) as State) : null;
  }
  private ensure() {
    if (readIntent(this.ctx, this.game, this.creation).raw !== this.exactIntent)
      throw new Error('WfP first intent changed');
  }
  private audit(s: State) {
    this.ctx.storage.sql.exec(
      'INSERT INTO wfp_namespace_upload_audit VALUES(?,?,?)',
      this.creation,
      s.revision,
      JSON.stringify(s),
    );
  }
  acquire(sourceSha: string, intentSha256: string) {
    const sql = this.ctx.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS wfp_namespace_upload(game_id TEXT PRIMARY KEY,creation_id TEXT UNIQUE NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS wfp_namespace_upload_audit(creation_id TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(creation_id,revision))',
    );
    return this.ctx.storage.transactionSync(() => {
      this.ensure();
      if (this.get()) throw new Error('WfP upload permanently fenced');
      const s = { stage: 'ACQUIRED', revision: 0, sourceSha, intentSha256 };
      sql.exec(
        'INSERT INTO wfp_namespace_upload VALUES(?,?,?,?)',
        this.game,
        this.creation,
        s.revision,
        JSON.stringify(s),
      );
      this.audit(s);
      return s;
    });
  }
  advance(
    old: State,
    stage: string,
    extra: Partial<Pick<State, 'tag' | 'doNamespaceId' | 'moduleSha256'>> = {},
  ) {
    return this.ctx.storage.transactionSync(() => {
      this.ensure();
      if (JSON.stringify(this.get()) !== JSON.stringify(old))
        throw new Error('WfP upload fence changed');
      const next = { ...old, ...extra, stage, revision: old.revision + 1 };
      const changed = this.ctx.storage.sql
        .exec(
          'UPDATE wfp_namespace_upload SET revision=?,state=? WHERE game_id=? AND creation_id=? AND revision=? RETURNING revision',
          next.revision,
          JSON.stringify(next),
          this.game,
          this.creation,
          old.revision,
        )
        .toArray();
      if (changed.length !== 1) throw new Error('WfP upload CAS failed');
      this.audit(next);
      return next;
    });
  }
}
async function reloadArtifact(
  intent: Intent,
  p: Awaited<ReturnType<typeof statefulFirstAdmission>>['policy'],
  token: string,
  fetcher: typeof fetch,
) {
  const policy = {
    repo: p.repository,
    repoId: intent.repoId,
    workflowPath: p.buildPath,
    allowGitHubArtifactStoragePool: true,
  };
  const archive = await fetchTrustedArtifact(
    policy,
    {
      runId: intent.build.buildRunId,
      sha: intent.build.sourceSha,
      artifactName: p.artifactName,
      artifactId: intent.build.artifactId,
      expectedDigest: intent.build.artifactDigest,
      maxBytes: maxArchive,
    },
    token,
    fetcher,
  );
  if (
    !archive.ok ||
    archive.digest !== intent.build.artifactDigest ||
    archive.artifactId !== intent.build.artifactId
  )
    throw new Error('WfP source archive rejected');
  const artifact = await parseArtifactManifest(
    await extractArtifact(new Uint8Array(archive.bytes).buffer, policy, maxExpanded),
  );
  const m = artifact.modules[0],
    proof = artifact.assets.find((a) => a.path === p.proofPath),
    marker = artifact.assets.find((a) => a.path === 'pgs-build-id.txt');
  if (
    artifact.modules.length !== 1 ||
    !m ||
    m.path !== p.mainModule ||
    !proof ||
    !marker ||
    proof.sha256 !== intent.build.proofSha256 ||
    marker.sha256 !== intent.build.markerSha256 ||
    new TextDecoder().decode(marker.bytes) !== intent.build.sourceSha + '\n'
  )
    throw new Error('WfP archive proof mismatch');
  const manifest = await firstAssetManifest(
    artifact.assets.map((a) => ({ path: a.path, size: a.bytes.length, sha256: a.sha256 })),
  );
  const proofData = z
    .strictObject({ source_sha: sha, sha256: z.record(z.string(), hash) })
    .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(proof.bytes)));
  const entries = [
    ...artifact.modules.map((a) => ['modules/' + a.path, a.sha256]),
    ...artifact.assets.filter((a) => a !== proof).map((a) => ['assets/' + a.path, a.sha256]),
  ];
  if (
    manifest.sha256 !== intent.build.assetManifestSha256 ||
    JSON.stringify(manifest.entries) !== JSON.stringify(intent.build.assets) ||
    proofData.source_sha !== intent.build.sourceSha ||
    Object.keys(proofData.sha256).length !== entries.length ||
    entries.some(([path, d]) => proofData.sha256[path] !== d)
  )
    throw new Error('WfP artifact byte proof rejected');
  return artifact;
}
/** Real HTTP shapes, synthetic-only transport. Never returns a live/public
 * receipt: full attached asset bytes cannot yet be independently read via
 * documented namespace metadata alone. No dispatcher mapping is writable. */
export async function uploadWfpNamespaceFirst(
  ctx: Context,
  game: string,
  creation: string,
  raw: unknown,
  oidc: string,
  scopedAppReadToken: (game: string) => Promise<string | null>,
  githubFetch: typeof fetch,
  transport: SyntheticWfpTransport,
) {
  const input = releaseRequest.parse(raw),
    o = scope(ctx);
  if (
    input.gameId !== game ||
    transport.mode !== 'synthetic-only' ||
    transport.providerFetch === globalThis.fetch
  )
    throw new Error('WfP synthetic-only transport required');
  const candidate = await statefulFirstAdmission(ctx, game, creation),
    p = candidate.policy;
  const plan = wfpFirstReadOnlyPlan(p, ctx.wfpOperatorConfig());
  if (
    p.accountId !== o.accountId ||
    !plan.scriptPath.includes('/namespaces/' + o.namespaceName + '/')
  )
    throw new Error('WfP upload target rejected');
  const token = jwt.parse(await transport.namespaceToken(o));
  const approvedScope = JSON.stringify(o),
    approvedOperator = JSON.stringify(ctx.wfpOperatorConfig());
  const current = () => {
    if (
      JSON.stringify(scope(ctx)) !== approvedScope ||
      JSON.stringify(ctx.wfpOperatorConfig()) !== approvedOperator
    )
      throw new Error('WfP upload scope changed');
  };
  current();
  await prepareWfpFirst(
    ctx,
    game,
    creation,
    input,
    oidc,
    scopedAppReadToken,
    githubFetch,
    transport.occupancy,
  );
  const saved = readIntent(ctx, game, creation),
    intent = saved.intent;
  if (
    intent.game !== game ||
    intent.creation !== creation ||
    intent.repoId !== candidate.repoId ||
    intent.namespaceId !== o.namespaceId ||
    intent.namespaceName !== o.namespaceName ||
    intent.authorizationId !== o.authorizationId ||
    intent.scopeReceiptSha256 !== o.scopeReceiptSha256 ||
    JSON.stringify(intent.plan) !== JSON.stringify(plan)
  )
    throw new Error('WfP upload authority does not match exact intent');
  const ledger = new PendingProvisionLedger(ctx.storage, candidate.admission);
  const pending = ledger.status(game, creation),
    appToken = await scopedAppReadToken(game);
  if (!appToken || pending.revision !== intent.pendingRevision)
    throw new Error('WfP pending proof changed');
  const { gameId: _gameId, ...buildInput } = input;
  const verified = await verifyInitialBuild(pending, buildInput, oidc, appToken, githubFetch, true);
  if (JSON.stringify(verified) !== JSON.stringify(intent.build))
    throw new Error('WfP signed build drift');
  const artifact = await reloadArtifact(intent, p, appToken, githubFetch);
  const manifest: Record<string, { hash: string; size: number }> = Object.create(null);
  const byHash = new Map<string, (typeof artifact.assets)[number]>();
  for (const a of artifact.assets) {
    // SHA256 of base64 + extension is a provider dedupe key, never PGS proof.
    const ext = a.path.split('.').at(-1) ?? '',
      key = (await digest(textBytes(encode(a.bytes) + ext))).slice(0, 32);
    const old = byHash.get(key);
    if (old && (old.sha256 !== a.sha256 || old.contentType !== a.contentType))
      throw new Error('WfP asset hash collision');
    manifest['/' + a.path] = { hash: key, size: a.bytes.length };
    byHash.set(key, a);
  }
  const identity = await digest(textBytes(saved.raw));
  const fence = new UploadFence(ctx, game, creation, saved.raw);
  const base = 'https://api.cloudflare.com/client/v4',
    scriptsPath = plan.scriptPath.slice(0, plan.scriptPath.lastIndexOf('/'));
  const call = (
    path: string,
    method: string,
    bearer: string,
    body?: BodyInit,
    headers: Record<string, string> = {},
  ) => {
    const bucketPath = `/accounts/${o.accountId}/workers/assets/upload?base64=true`;
    const allowed =
      path === bucketPath
        ? method === 'POST' && bearer !== token && jwt.safeParse(bearer).success
        : bearer === token &&
          ((method === 'GET' &&
            (path === scriptsPath ||
              path === plan.scriptPath ||
              path === plan.scriptPath + '/bindings' ||
              path === plan.scriptPath + '/content')) ||
            (method === 'POST' && path === plan.assetSessionPath) ||
            (method === 'PUT' && path === plan.scriptPath));
    if (!allowed) throw new Error('WfP endpoint, method or credential outside scope');
    return transport.providerFetch(base + path, {
      method,
      headers: { Authorization: 'Bearer ' + bearer, ...headers },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  };
  const check = async () => {
    current();
    if (
      readIntent(ctx, game, creation).raw !== saved.raw ||
      JSON.stringify(ledger.status(game, creation)) !== JSON.stringify(pending)
    )
      throw new Error('WfP durable identity changed');
    await verifyStatefulRepository(p, intent.repoId, creation, appToken, githubFetch);
    const headResponse = await githubFetch(
      'https://api.github.com/repos/' + p.repository + '/commits/main',
      {
        headers: {
          Authorization: 'Bearer ' + appToken,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'pgs-wfp-first',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      },
    );
    if (
      !headResponse.ok ||
      z.object({ sha }).parse(await headResponse.json()).sha !== input.sourceSha
    )
      throw new Error('WfP source changed');
    current();
  };
  const inventory = async (expectTag?: string) => {
    await check();
    // Namespace GET is deliberately separate read-only attestation; never
    // widen the Editor token or fall back to an account-wide credential.
    const ns = nsSchema.parse(await transport.namespaceReadback(o)).result;
    if (ns.namespace_id !== o.namespaceId || ns.namespace_name !== o.namespaceName)
      throw new Error('WfP namespace identity changed');
    const list = scriptListSchema.parse(await json(await call(scriptsPath, 'GET', token))).result;
    if (
      list.length !== ns.script_count ||
      list.some((s) => s.dispatch_namespace !== o.namespaceName) ||
      new Set(list.map((s) => s.script.id)).size !== list.length ||
      new Set(list.map((s) => s.script.tag)).size !== list.length
    )
      throw new Error('WfP incomplete or foreign script inventory');
    const match = list.find((s) => s.script.id === plan.scriptName);
    if (expectTag ? match?.script.tag !== expectTag : !!match)
      throw new Error('WfP script collision or readback mismatch');
    const snapshot = z
      .looseObject({ scripts: z.array(z.object({ name: z.string(), tag: cfId })) })
      .parse(await transport.occupancy.inventory(p));
    const checked = snapshot.scripts;
    if (
      checked.length !== list.length ||
      checked.some((s) => !list.some((r) => r.script.id === s.name && r.script.tag === s.tag))
    )
      throw new Error('WfP namespace inventory drift');
    // After PUT exclude only the already-read exact script tag. Still reject
    // host claims to it, new colliding routes/DNS/domains, dispatcher drift
    // and every other ambiguity. There is no host activation in this adapter.
    assertWfpVacancy(candidate, ctx.wfpOperatorConfig() as Parameters<typeof assertWfpVacancy>[1], {
      ...snapshot,
      scripts: checked.filter(
        (s) => !(expectTag && s.name === plan.scriptName && s.tag === expectTag),
      ),
    });
    current();
    return list;
  };
  await inventory();
  let state = fence.acquire(input.sourceSha, identity); // permanent: no serial or concurrent second writer
  const step = (next: string, extra?: Parameters<UploadFence['advance']>[2]) => {
    state = fence.advance(state, next, extra);
  };
  try {
    await inventory();
    step('ASSET_SESSION_WRITE_INTENT');
    const session = sessionSchema.parse(
      await json(
        await call(plan.assetSessionPath, 'POST', token, JSON.stringify({ manifest }), {
          'Content-Type': 'application/json',
        }),
      ),
    ).result;
    if (session.jwt === token) throw new Error('WfP session credential not isolated');
    const seen = new Set<string>();
    for (const bucket of session.buckets) {
      let size = 0;
      for (const key of bucket) {
        const a = byHash.get(key);
        if (!a || seen.has(key)) throw new Error('WfP invalid asset bucket');
        seen.add(key);
        size += a.bytes.length;
      }
      if (size > maxExpanded) throw new Error('WfP asset bucket exceeds cap');
    }
    step('ASSET_SESSION_RESPONSE_VERIFIED');
    let completion = session.jwt;
    for (let i = 0; i < session.buckets.length; i++) {
      const form = new FormData();
      for (const key of session.buckets[i]) {
        const a = byHash.get(key)!;
        form.append(key, new Blob([encode(a.bytes)], { type: a.contentType }), key);
      }
      await inventory();
      step('ASSET_BUCKET_' + i + '_WRITE_INTENT');
      const last = i === session.buckets.length - 1;
      const response = bucketSchema.parse(
        await json(
          await call(
            `/accounts/${o.accountId}/workers/assets/upload?base64=true`,
            'POST',
            session.jwt,
            form,
          ),
          last ? 201 : 202,
        ),
      ).result;
      if (last ? !response.jwt || response.jwt === token : response.jwt !== undefined)
        throw new Error('WfP unexpected asset completion');
      if (last) completion = response.jwt!;
      step('ASSET_BUCKET_' + i + '_RESPONSE_VERIFIED');
    }
    await inventory();
    const tag = 'pgs-first-' + identity.slice(0, 32);
    const metadata = {
      main_module: p.mainModule,
      compatibility_date: p.compatibilityDate,
      compatibility_flags: [],
      bindings: [
        { type: 'assets', name: 'ASSETS' },
        { type: 'durable_object_namespace', name: p.binding, class_name: p.className },
      ],
      migrations: { new_tag: p.migrationTag, new_sqlite_classes: [p.className] },
      tags: [tag],
      assets: {
        jwt: completion,
        config: {
          html_handling: 'auto-trailing-slash',
          not_found_handling: 'single-page-application',
          run_worker_first: false,
        },
      },
    };
    const form = new FormData();
    form.append(
      'metadata',
      new Blob([JSON.stringify(metadata)], { type: 'application/json' }),
      'metadata.json',
    );
    form.append(
      p.mainModule,
      new Blob([new Uint8Array(artifact.modules[0].bytes)], {
        type: 'application/javascript+module',
      }),
      p.mainModule,
    );
    // PUT is upsert. No documented atomic create-only guarantee; the synthetic
    // scope and exclusive writer + final complete vacancy + durable intent
    // are mandatory. No production admission or retry permitted.
    step('SCRIPT_PUT_WRITE_INTENT');
    const result = uploadSchema.parse(
      await json(await call(plan.scriptPath, 'PUT', token, form)),
    ).result;
    const validateScript = (s: z.infer<typeof scriptSchema>) => {
      const cls = s.exports[p.className];
      if (
        s.id !== plan.scriptName ||
        s.compatibility_date !== p.compatibilityDate ||
        s.tags[0] !== tag ||
        cls?.type !== 'durable-object' ||
        cls.storage !== 'sqlite' ||
        (cls.state !== undefined && cls.state !== 'created')
      )
        throw new Error('WfP script migration or identity not verified');
    };
    validateScript(result);
    step('SCRIPT_PUT_RESPONSE_VERIFIED', {
      tag: result.tag,
      moduleSha256: artifact.modules[0].sha256,
    });
    await inventory(result.tag);
    const detail = detailSchema.parse(await json(await call(plan.scriptPath, 'GET', token))).result;
    validateScript(detail.script);
    if (
      detail.dispatch_namespace !== o.namespaceName ||
      detail.script.tag !== result.tag ||
      detail.script.etag !== result.etag
    )
      throw new Error('WfP script detail drift');
    const bindings = bindingsSchema.parse(
      await json(await call(plan.scriptPath + '/bindings', 'GET', token)),
    ).result;
    const local = bindings.find((b) => b.type === 'durable_object_namespace');
    if (
      !bindings.some((b) => b.type === 'assets') ||
      !local ||
      local.name !== p.binding ||
      local.class_name !== p.className ||
      (local.script_name !== undefined && local.script_name !== plan.scriptName) ||
      (local.dispatch_namespace !== undefined && local.dispatch_namespace !== o.namespaceName)
    )
      throw new Error('WfP wrong local DO or assets binding');
    const content = await call(plan.scriptPath + '/content', 'GET', token);
    if (
      content.status !== 200 ||
      !content.headers.get('content-type')?.startsWith('multipart/form-data;')
    )
      throw new Error('WfP module readback format unverified');
    const boundedBytes = await bounded(content, 6 * 1024 * 1024);
    const readback = await new Response(boundedBytes, {
      headers: { 'Content-Type': content.headers.get('content-type')! },
    }).formData();
    const parts = [...readback.entries()];
    const value = parts[0]?.[1];
    if (
      parts.length !== 1 ||
      parts[0][0] !== p.mainModule ||
      !(value instanceof Blob) ||
      value.type !== 'application/javascript+module' ||
      (await digest(new Uint8Array(await value.arrayBuffer()))) !== artifact.modules[0].sha256
    )
      throw new Error('WfP module readback mismatch');
    await inventory(result.tag);
    step('BLOCKED_ASSET_BYTES_AND_PUBLICATION_UNVERIFIED', { doNamespaceId: local.namespace_id });
    return {
      status: 'BLOCKED_ASSET_BYTES_AND_PUBLICATION_UNVERIFIED' as const,
      scriptTag: result.tag,
      doNamespaceId: local.namespace_id,
      moduleSha256: artifact.modules[0].sha256,
      assetManifestSha256: intent.build.assetManifestSha256,
    };
  } catch {
    // Never expose response text, JWT, token or original error. If a crash
    // interrupts this checkpoint, its preceding intent remains permanently fenced.
    try {
      step('AMBIGUOUS_OR_REJECTED_NO_RETRY');
    } catch {
      /* prior fence remains */
    }
    throw new Error('WfP namespace upload fenced; no automatic retry');
  }
}
