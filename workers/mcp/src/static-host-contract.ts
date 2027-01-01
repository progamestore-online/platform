// Dormant PGS static-R2 hosting contract. Only the future trusted publisher
// may create these records after verifying a registered STATIC build. Nothing
// from a game request, repository claim, or R2 HTTP metadata grants admission.
import { z } from 'zod';
import { assetContentType } from './artifact-manifest.js';

const slugPattern = /^[a-z][a-z0-9-]{0,46}[a-z0-9]$/;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const owner = z.string().min(1).max(256);
const repo = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const gameId = z.string().regex(slugPattern);
export const staticAssetMaxBytes = 5 * 1024 * 1024;
export const staticArchiveExpandedMaxBytes = 12 * 1024 * 1024;
export const staticPointerMaxBytes = 16 * 1024;
export const staticManifestMaxBytes = 256 * 1024;

// Direct route inventory checked 2027-01-01 plus existing stateful repo
// venue-studio (do not adopt it) and platform-reserved infrastructure names.
// This is a conservative floor, not authoritative Cloudflare inventory. The
// operator must recheck complete DNS, Worker Routes and Custom Domains before
// any future route setup; additional reserved first-level hosts are injectable.
const reserved = new Set([
  'admin',
  'api',
  'auth',
  'assets',
  'billing',
  'canvas-club',
  'cdn',
  'checkers',
  'chess',
  'console',
  'docs',
  'host',
  'influenca',
  'jade-arena',
  'kpop-world',
  'mail',
  'marketing',
  'mcp',
  'meme-garden',
  'minecrast',
  'pong',
  'pop-world',
  'roblix',
  'static',
  'status',
  'storefront',
  'support',
  'venue-studio',
  'www',
]);

export function staticGameSlug(hostname: string): string | null {
  const match = /^([a-z][a-z0-9-]{0,46}[a-z0-9])\.progamestore\.online$/.exec(hostname);
  return match && !reserved.has(match[1]) ? match[1] : null;
}

export function validStaticAssetPath(path: string): boolean {
  if (
    typeof path !== 'string' ||
    path.length < 1 ||
    path.length > 240 ||
    !path.split('/').every((part) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part)) ||
    /^(?:api|_pgs)(?:\/|$)/i.test(path) ||
    /\.map$/i.test(path)
  ) {
    return false;
  }
  // The pre-existing shared MIME table is a plain object. Guard its
  // runtime type here so inherited property names cannot be admitted.
  return typeof assetContentType(path) === 'string';
}

export const staticAssetEntrySchema = z.strictObject({
  path: z.string().refine(validStaticAssetPath),
  size: z.number().int().min(0).max(staticAssetMaxBytes),
  sha256: hash,
});
const assets = z
  .array(staticAssetEntrySchema)
  .min(3)
  .max(500)
  .refine((entries) => {
    const unique = new Set(entries.map((x) => x.path));
    return (
      unique.size === entries.length &&
      entries.reduce((n, x) => n + x.size, 0) <= staticArchiveExpandedMaxBytes &&
      entries.some((x) => x.path === 'index.html' && x.size > 0) &&
      entries.some((x) => x.path === 'pgs-build-id.txt' && x.size === 41) &&
      entries.some((x) => x.path === 'pgs-release-proof.json' && x.size > 0)
    );
  });

export const staticRevisionSchema = z.strictObject({
  sha,
  // SHA-256 of the exact UTF-8 manifest bytes in private R2, including
  // identity, navigation mode, and all audited asset sizes/checksums.
  manifestSha256: hash,
});

export const staticPointerSchema = z
  .strictObject({
    schema: z.literal(1),
    hostingMode: z.literal('static-r2'),
    gameId,
    ownerId: owner,
    repoId: repo,
    active: staticRevisionSchema,
    // Only previously activated/verified revisions, never staging uploads.
    retained: z.array(staticRevisionSchema).max(4),
  })
  .refine(
    (p) => new Set([p.active.sha, ...p.retained.map((r) => r.sha)]).size === p.retained.length + 1,
  );

export const staticManifestSchema = z.strictObject({
  schema: z.literal(1),
  hostingMode: z.literal('static-r2'),
  gameId,
  ownerId: owner,
  repoId: repo,
  sourceSha: sha,
  artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  navigation: z.enum(['files', 'spa']),
  assets,
});

export type StaticAssetEntry = z.infer<typeof staticAssetEntrySchema>;
export type StaticRevision = z.infer<typeof staticRevisionSchema>;
export type StaticActivePointer = z.infer<typeof staticPointerSchema>;
export type StaticReleaseManifest = z.infer<typeof staticManifestSchema>;

function checkedGame(id: string): string {
  if (!slugPattern.test(id) || reserved.has(id)) throw new Error('Invalid static game');
  return id;
}
function checkedSha(value: string): string {
  return sha.parse(value);
}

export function staticPointerKey(id: string): string {
  return `games/${checkedGame(id)}/active.json`;
}

export function staticManifestKey(id: string, revision: string): string {
  return `games/${checkedGame(id)}/releases/${checkedSha(revision)}/manifest.json`;
}

export function staticAssetKey(id: string, revision: string, path: string): string {
  if (!validStaticAssetPath(path)) throw new Error('Invalid static asset');
  return `games/${checkedGame(id)}/releases/${checkedSha(revision)}/assets/${path}`;
}

export function staticRevisionBase(revision: string): string {
  return `/_pgs/r/${checkedSha(revision)}/`;
}

// The publisher stage must send R2 put({sha256: expectedHash}) and read
// back the provider-validated checksums, not caller-controlled custom metadata.
export function staticHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function staticHash(bytes: ArrayBuffer): Promise<string> {
  return staticHex(await crypto.subtle.digest('SHA-256', bytes));
}
