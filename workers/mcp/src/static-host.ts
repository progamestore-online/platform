// Dormant standalone fetch-handler foundation. Not imported by the MCP Worker,
// not configured in any Wrangler file, and disabled even if imported unless a
// later platform operator explicitly enables it. This module never writes,
// relays, executes, authenticates, or falls through to an origin Worker.
import { assetContentType } from './artifact-manifest.js';
import {
  type StaticActivePointer,
  type StaticAssetEntry,
  type StaticReleaseManifest,
  type StaticRevision,
  staticAssetKey,
  staticGameSlug,
  staticHash,
  staticHex,
  staticManifestKey,
  staticManifestMaxBytes,
  staticManifestSchema,
  staticPointerKey,
  staticPointerMaxBytes,
  staticPointerSchema,
  validStaticAssetPath,
} from './static-host-contract.js';

export interface StaticHostEnv {
  STATIC_HOST_ENABLED?: string;
  // This is a private serving bucket, NOT the trusted artifact-evidence bucket.
  STATIC_GAMES?: Pick<R2Bucket, 'get' | 'head'>;
  // Optional additional reserved first-level hostnames (JSON array). The
  // complete authenticated provider inventory is still a deployment gate.
  STATIC_RESERVED_HOSTS?: string;
}

const csp = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "child-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "manifest-src 'self'",
].join('; ');

const noCache = 'no-store';
const immutable = 'public, max-age=31536000, immutable';

function protectedHeaders(cache = noCache): Headers {
  return new Headers({
    'Cache-Control': cache,
    'Content-Security-Policy': csp,
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy':
      'camera=(), microphone=(), geolocation=(), payment=(), display-capture=()',
  });
}

function fault(status: number, head: boolean, allow = false): Response {
  const headers = protectedHeaders();
  headers.set('Content-Type', 'text/plain; charset=utf-8');
  if (allow) headers.set('Allow', 'GET, HEAD');
  // Never disclose the key, game inventory, proof, owner, request cookies,
  // authentication headers, bucket errors or parser exception to callers.
  return new Response(
    head
      ? null
      : status === 503
        ? 'Unavailable'
        : status === 405
          ? 'Method not allowed'
          : 'Not found',
    {
      status,
      headers,
    },
  );
}

const unavailable = Symbol('static-host-unavailable');

function extraReserved(raw: string | undefined): Set<string> {
  if (raw === undefined) return new Set();
  if (raw.length > 16 * 1024) throw unavailable;
  const input: unknown = JSON.parse(raw);
  if (
    !Array.isArray(input) ||
    input.length > 512 ||
    !input.every(
      (host) =>
        typeof host === 'string' &&
        /^[a-z][a-z0-9-]{0,46}[a-z0-9]\.progamestore\.online$/.test(host),
    )
  )
    throw unavailable;
  return new Set(input);
}

// URL serialization can normalize dot-segments before a Worker receives the
// request. No URL form can select a different R2 tenant: the game ID is
// resolved independently from the exact hostname, and only bounded, once-
// decoded ASCII asset paths may enter the per-revision prefix.
function decodedPath(raw: string): string | null {
  if (raw === '/') return '';
  if (!raw.startsWith('/') || raw.length > 1024 || raw.includes('\\') || /%(?:2f|5c|25)/i.test(raw))
    return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw.slice(1));
  } catch {
    return null;
  }
  if (decoded.length > 300 || decoded.includes('%')) return null;
  const segments = decoded.split('/');
  if (segments.at(-1) === '') segments.pop(); // trailing slash only for navigation
  if (!segments.length || !segments.every((part) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part)))
    return null;
  return decoded;
}

function documentNavigation(request: Request, pathname: string): boolean {
  const last = pathname.replace(/\/$/, '').split('/').at(-1) ?? '';
  const acceptsHtml = (request.headers.get('Accept') ?? '').split(',').some((value) => {
    const [media, ...parameters] = value.trim().toLowerCase().split(';');
    const quality = parameters.find((p) => p.trim().startsWith('q='));
    return media.trim() === 'text/html' && (!quality || Number(quality.trim().slice(2)) > 0);
  });
  return (
    request.headers.get('Sec-Fetch-Mode') === 'navigate' &&
    request.headers.get('Sec-Fetch-Dest') === 'document' &&
    acceptsHtml &&
    !last.includes('.')
  );
}

async function boundedJson(
  bucket: Pick<R2Bucket, 'get'>,
  key: string,
  max: number,
): Promise<{ data: unknown; digest: string } | null> {
  const object = await bucket.get(key);
  if (object === null) return null;
  if (
    object.key !== key ||
    !Number.isSafeInteger(object.size) ||
    object.size < 1 ||
    object.size > max
  )
    throw unavailable;
  const bytes = await object.arrayBuffer();
  if (bytes.byteLength !== object.size) throw unavailable;
  return {
    data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
    digest: await staticHash(bytes),
  };
}

async function currentPointer(
  bucket: Pick<R2Bucket, 'get'>,
  id: string,
): Promise<StaticActivePointer | null> {
  const object = await boundedJson(bucket, staticPointerKey(id), staticPointerMaxBytes);
  if (!object) return null;
  const pointer = staticPointerSchema.parse(object.data);
  if (pointer.gameId !== id) throw unavailable;
  return pointer;
}

async function revisionManifest(
  bucket: Pick<R2Bucket, 'get'>,
  pointer: StaticActivePointer,
  revision: StaticRevision,
): Promise<StaticReleaseManifest> {
  const object = await boundedJson(
    bucket,
    staticManifestKey(pointer.gameId, revision.sha),
    staticManifestMaxBytes,
  );
  if (!object || object.digest !== revision.manifestSha256) throw unavailable;
  const manifest = staticManifestSchema.parse(object.data);
  const marker = manifest.assets.find((entry) => entry.path === 'pgs-build-id.txt');
  const exactMarker = new TextEncoder().encode(`${revision.sha}\n`);
  if (
    manifest.gameId !== pointer.gameId ||
    manifest.repoId !== pointer.repoId ||
    manifest.ownerId !== pointer.ownerId ||
    manifest.sourceSha !== revision.sha ||
    marker?.sha256 !== (await staticHash(exactMarker.buffer as ArrayBuffer))
  )
    throw unavailable;
  return manifest;
}

function objectMatches(object: R2Object, key: string, entry: StaticAssetEntry): boolean {
  // R2 verifies SHA-256 supplied to put() against the uploaded bytes. This
  // compares that provider checksum; arbitrary customMetadata isn't proof.
  const checksum = object.checksums?.sha256;
  return (
    object.key === key &&
    object.size === entry.size &&
    checksum instanceof ArrayBuffer &&
    staticHex(checksum) === entry.sha256
  );
}

// Stable entry points are intentionally tiny. A trusted static build must
// use /_pgs/r/<SHA>/ for its assets, including service-worker script URLs.
// Keeping scripts off the root prevents a game service worker from claiming
// the whole hostname and pins concurrent old pages to their own version.
// The platform never supplies Service-Worker-Allowed.
const stableFiles = new Set(['index.html', 'pgs-build-id.txt', 'pgs-release-proof.json']);

async function serveAsset(
  request: Request,
  bucket: Pick<R2Bucket, 'get' | 'head'>,
  id: string,
  revision: StaticRevision,
  entry: StaticAssetEntry,
  generation: boolean,
): Promise<Response> {
  const key = staticAssetKey(id, revision.sha, entry.path);
  const head = request.method === 'HEAD';
  const headers = protectedHeaders(generation ? immutable : noCache);
  // Do not copy object HTTP metadata: it is not allowed to set cookies, CORS,
  // content encoding/disposition, CSP, or service-worker scope on this origin.
  const type = assetContentType(entry.path);
  if (typeof type !== 'string') throw unavailable;
  headers.set('Content-Type', type);
  headers.set('Content-Length', String(entry.size));
  const etag = `"${entry.sha256}"`;
  headers.set('ETag', etag);
  if (head) {
    const object = await bucket.head(key);
    if (!object || !objectMatches(object, key, entry)) throw unavailable;
    return new Response(null, { status: 200, headers });
  }
  const object = await bucket.get(key);
  if (!object || !objectMatches(object, key, entry)) throw unavailable;
  if (generation && request.headers.get('If-None-Match') === etag) {
    await object.body.cancel();
    headers.delete('Content-Length');
    return new Response(null, { status: 304, headers });
  }
  // Range is intentionally unsupported in this foundation; HTTP permits
  // returning the whole verified object. Never serve unverified partial bytes.
  return new Response(object.body, { status: 200, headers });
}

export async function staticHostFetch(request: Request, env: StaticHostEnv): Promise<Response> {
  const head = request.method === 'HEAD';
  if (request.method !== 'GET' && !head) return fault(405, head, true);
  if (env.STATIC_HOST_ENABLED !== 'true' || !env.STATIC_GAMES) return fault(503, head);
  try {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.port)
      return fault(404, head);
    const id = staticGameSlug(url.hostname);
    const actualHost = request.headers.get('Host');
    if (
      !id ||
      extraReserved(env.STATIC_RESERVED_HOSTS).has(url.hostname) ||
      (actualHost !== null && actualHost.toLowerCase() !== url.hostname)
    )
      return fault(404, head);
    const path = decodedPath(url.pathname);
    if (path === null || /^api(?:\/|$)/i.test(path)) return fault(404, head);
    const generation = /^_pgs\/r\/([a-f0-9]{40})\/(.+)$/.exec(path);
    if (/^_pgs(?:\/|$)/i.test(path) && !generation) return fault(404, head);
    if (generation && !validStaticAssetPath(generation[2])) return fault(404, head);
    // Unknown/invalid requests never select the R2 keyspace of another game.
    const bucket = env.STATIC_GAMES;
    const pointer = await currentPointer(bucket, id);
    if (!pointer) return fault(404, head);
    const revision = generation
      ? [pointer.active, ...pointer.retained].find((x) => x.sha === generation[1])
      : pointer.active;
    if (!revision) return fault(404, head);
    const manifest = await revisionManifest(bucket, pointer, revision);
    let assetPath = generation ? generation[2] : path || 'index.html';
    if (!generation && !stableFiles.has(assetPath)) {
      if (manifest.navigation !== 'spa' || !documentNavigation(request, assetPath))
        return fault(404, head);
      assetPath = 'index.html';
    }
    const entry = manifest.assets.find((x) => x.path === assetPath);
    if (!entry) return fault(404, head);
    return await serveAsset(request, bucket, id, revision, entry, generation !== null);
  } catch {
    return fault(503, head);
  }
}

export default { fetch: staticHostFetch };
