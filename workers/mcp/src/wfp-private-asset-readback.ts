// A private pre-publication byte observation, never a routable receipt.
// The caller must be the trusted publisher with an independently admitted
// immutable artifact and exact namespace/creation mapping. No HTTP endpoint,
// arbitrary URL, public route, credentials or provider mutation is introduced.
import { z } from 'zod';
import { assetContentType } from './artifact-manifest.js';
import { firstAssetEntriesSchema, firstAssetManifest } from './first-asset-proof.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const identitySchema = z.strictObject({
  gameId: z.enum(['venue-studio', 'car-studio']),
  creationId: z.string().uuid(),
  namespaceId: z.string().uuid(),
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  scriptTag: z.string().regex(/^[a-f0-9]{32}$/),
  scriptEtag: z.string().min(1).max(256),
  assetManifestSha256: hash,
  markerSha256: hash,
  proofSha256: hash,
  // Keep the first synchronous private observation deliberately bounded.
  // Larger builds need a separately verified resumable observation protocol.
  assets: firstAssetEntriesSchema.max(32),
});

const hashBytes = async (bytes: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('');

function mediaType(contentType: string | null): string {
  return (contentType ?? '').split(';', 1)[0].trim().toLowerCase();
}

function requestPath(path: string): string {
  // Cloudflare auto-trailing-slash canonicalizes /index.html to /. Restrict
  // the pilot to one HTML page; do not follow redirects or use SPA fallback
  // for verification of other asset paths.
  if (path === 'index.html') return '/';
  if (
    /\.html$/i.test(path) ||
    /^(?:api|_pgs)(?:\/|$)/i.test(path) ||
    /\.map$/i.test(path) ||
    !path.split('/').every((part) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part)) ||
    !assetContentType(path)
  ) {
    throw new Error('Asset not admitted for private readback');
  }
  return `/${path}`;
}

async function readExact(
  response: Response,
  size: number,
  expectedType: string,
): Promise<Uint8Array> {
  const encoding = response.headers.get('content-encoding');
  const length = response.headers.get('content-length');
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    response.headers.has('location') ||
    response.headers.has('set-cookie') ||
    response.headers.has('content-range') ||
    (encoding !== null && encoding.toLowerCase() !== 'identity') ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) !== size)) ||
    mediaType(response.headers.get('content-type')) !== mediaType(expectedType)
  ) {
    await response.body?.cancel();
    throw new Error('Private asset response rejected');
  }
  const bytes = new Uint8Array(size);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.byteLength > size - offset) {
        await reader.cancel();
        throw new Error('Private asset readback exceeds admitted length');
      }
      bytes.set(next.value, offset);
      offset += next.value.byteLength;
    }
    if (offset !== size) throw new Error('Private asset readback incomplete');
  } finally {
    reader.releaseLock();
  }
  return bytes;
}

/** Real Cloudflare DispatchNamespace binding (not public HTTPS or a game-
 * supplied endpoint). The returned observation proves fetched bytes only;
 * tags/ETags and namespace identity still MUST be independently verified
 * before and after, and exclusive writer, complete collision inventory,
 * upload fence and atomic registry commit remain separate gates.
 * No VERIFIED_IMMUTABLE_SCRIPT state is minted here.
 */
export async function observeWfpPrivateAssetBytes(
  raw: unknown,
  privateGames: Pick<DispatchNamespace, 'get'>,
) {
  const identity = identitySchema.parse(raw);
  const expected = await firstAssetManifest(identity.assets);
  if (expected.sha256 !== identity.assetManifestSha256) {
    throw new Error('Asset manifest mismatch');
  }
  const byPath = new Map(expected.entries.map((e) => [e.path, e]));
  const marker = byPath.get('pgs-build-id.txt');
  const proof = byPath.get('pgs-release-proof.json');
  if (
    !marker ||
    marker.size !== 41 ||
    marker.sha256 !== identity.markerSha256 ||
    !proof ||
    !proof.size ||
    proof.sha256 !== identity.proofSha256 ||
    !byPath.get('index.html')?.size
  )
    throw new Error('Missing exact build evidence');

  // Validate the whole plan BEFORE invoking any tenant binding.
  const paths = expected.entries.map((e) => ({ entry: e, route: requestPath(e.path) }));
  if (new Set(paths.map(({ route }) => route)).size !== paths.length) {
    throw new Error('Ambiguous private readback route');
  }
  const scriptName = `pgs-${identity.creationId.replaceAll('-', '').toLowerCase()}`;
  const hostname = `${identity.gameId}.progamestore.online`;
  const target = privateGames.get(scriptName, {}, { limits: { cpuMs: 50, subRequests: 20 } });
  const observed = [];
  for (const { entry, route } of paths) {
    const response = await target.fetch(
      new Request(new URL(route, `https://${hostname}`), {
        method: 'GET',
        redirect: 'manual',
        headers: { 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' },
      }),
    );
    const bytes = await readExact(response, entry.size, assetContentType(entry.path)!);
    const sha256 = await hashBytes(bytes);
    if (sha256 !== entry.sha256) throw new Error('Private asset byte mismatch');
    if (
      entry.path === marker.path &&
      new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== `${identity.sourceSha}\n`
    ) {
      throw new Error('Private build marker mismatch');
    }
    observed.push({ path: entry.path, size: bytes.byteLength, sha256 });
  }
  const manifest = await firstAssetManifest(observed);
  if (manifest.sha256 !== expected.sha256) throw new Error('Observed manifest mismatch');
  return Object.freeze({
    state: 'PRIVATE_ASSET_BYTES_OBSERVED' as const,
    ...identity,
    hostname,
    scriptName,
    assets: manifest.entries,
  });
}

const providerScopeSchema = z.strictObject({
  accountId: z.string().regex(/^[a-f0-9]{32}$/),
  namespaceName: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  namespaceId: z.string().uuid(),
});
const envelope = <T extends z.ZodType>(result: T) =>
  z.object({
    success: z.literal(true),
    errors: z.array(z.unknown()).length(0),
    result,
  });
const namespaceMetadata = envelope(
  z.object({
    namespace_id: z.string().uuid(),
    namespace_name: z.string(),
    trusted_workers: z.literal(false),
  }),
);
const scriptMetadata = envelope(
  z.object({
    dispatch_namespace: z.string(),
    script: z.object({
      id: z.string(),
      tag: z.string(),
      etag: z.string(),
      has_assets: z.literal(true),
    }),
  }),
);

async function providerJson(response: Response): Promise<unknown> {
  const max = 256 * 1024;
  if (
    !response.ok ||
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    mediaType(response.headers.get('content-type')) !== 'application/json'
  ) {
    await response.body?.cancel();
    throw new Error('Private provider metadata rejected');
  }
  const len = response.headers.get('content-length');
  if (len !== null && (!/^\d+$/.test(len) || Number(len) > max)) {
    await response.body.cancel();
    throw new Error('Private provider metadata too large');
  }
  const reader = response.body.getReader();
  const buffer = new Uint8Array(max);
  let offset = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.byteLength > max - offset) {
        await reader.cancel();
        throw new Error('Private provider metadata too large');
      }
      buffer.set(next.value, offset);
      offset += next.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)));
}

/** Concrete, private, authenticated provider GET readback surrounding a byte
 * observation. No token ever enters the dispatch request. This still does
 * not prove sole writer or absence of all routes, nor native asset-manifest
 * equivalence; those and the exact durable CAS receipt remain required.
 *
 * Invocation belongs only to the approved internal publisher runtime; never
 * expose raw, rawScope or token to a public request.
 */
export async function observeWfpPrivateAssetsWithProvider(
  raw: unknown,
  rawScope: unknown,
  token: string,
  privateGames: Pick<DispatchNamespace, 'get'>,
  fetcher: typeof fetch = fetch,
) {
  const identity = identitySchema.parse(raw);
  const scope = providerScopeSchema.parse(rawScope);
  if (
    identity.namespaceId !== scope.namespaceId ||
    typeof token !== 'string' ||
    !token ||
    token.length > 1024 ||
    /[\r\n]/.test(token)
  ) {
    throw new Error('Private provider scope unavailable');
  }
  const scriptName = `pgs-${identity.creationId.replaceAll('-', '').toLowerCase()}`;
  const namespaceUrl =
    'https://api.cloudflare.com/client/v4/accounts/' +
    scope.accountId +
    '/workers/dispatch/namespaces/' +
    scope.namespaceName;
  const get = async (url: string) =>
    providerJson(
      await fetcher(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
        },
      }),
    );
  const read = async () => {
    const ns = namespaceMetadata.parse(await get(namespaceUrl)).result;
    const { script, dispatch_namespace } = scriptMetadata.parse(
      await get(`${namespaceUrl}/scripts/${scriptName}`),
    ).result;
    if (
      ns.namespace_id !== scope.namespaceId ||
      ns.namespace_name !== scope.namespaceName ||
      dispatch_namespace !== scope.namespaceName ||
      script.id !== scriptName ||
      script.tag !== identity.scriptTag ||
      script.etag !== identity.scriptEtag
    ) {
      throw new Error('Private provider metadata identity drift');
    }
  };
  await read();
  const observation = await observeWfpPrivateAssetBytes(identity, privateGames);
  await read();
  return Object.freeze({ ...observation, providerMetadataMatched: true as const });
}
