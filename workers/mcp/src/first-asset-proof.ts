// Canonical PGS digest over independently verified asset bytes, NOT the opaque
// Cloudflare asset_manifest_sha256 value. Future provider adapters must establish
// documented equivalence or normalize from authenticated, bounded byte reads.
import { z } from 'zod';

const path = z
  .string()
  .regex(/^[A-Za-z0-9_./-]{1,240}$/)
  .refine((p) => p.split('/').every((part) => part && part !== '.' && part !== '..'));
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const firstAssetEntriesSchema = z
  .array(
    z.strictObject({
      path,
      size: z
        .number()
        .int()
        .min(0)
        .max(5 * 1024 * 1024),
      sha256: hash,
    }),
  )
  .min(1)
  .max(500)
  .refine(
    (entries) =>
      new Set(entries.map((e) => e.path)).size === entries.length &&
      entries.reduce((sum, e) => sum + e.size, 0) <= 12 * 1024 * 1024,
  );
export type FirstAssetEntry = z.infer<typeof firstAssetEntriesSchema>[number];

/** Canonical byte digest: UTF-8 domain-separated JSON of sorted exact
 * [path, byte length, SHA-256] tuples. Includes marker AND proof asset;
 * no native provider hash is assumed to use this serialization.
 */
export async function firstAssetManifest(entries: unknown) {
  const sorted = firstAssetEntriesSchema
    .parse(entries)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const encoded = new TextEncoder().encode(
    JSON.stringify(['pgs-first-assets-v1', sorted.map((e) => [e.path, e.size, e.sha256])]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded));
  return {
    entries: Object.freeze(sorted.map((e) => Object.freeze(e))),
    sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''),
  };
}
