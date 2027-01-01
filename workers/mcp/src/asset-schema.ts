// Dormant shared catalogue v1: original, bounded declarative geometry only.
// Reuse the reviewed venue shape validators without altering the existing game-local tool.
import { z } from 'zod';
import { venueAssetSchema } from './tools/venue-assets.js';

export const MAX_ASSET_BYTES = 512 * 1024;
export const assetIdSchema = z.string().regex(/^asset-[a-f0-9]{32}$/);
export const assetRevisionSchema = z.number().int().min(1).max(20);
export const assetTypeSchema = z.enum(['venue', 'vehicle', 'furniture', 'accessory']);
export const assetDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const shape = venueAssetSchema.shape;
const provenance = z.strictObject({
  origin: z.literal('creator-original'),
  permission: z.literal('pgs-reuse-permitted'),
});
const common = { schemaVersion: z.literal(1), provenance, objects: shape.objects };
const venue = z.strictObject({
  ...common,
  type: z.literal('venue'),
  theme: shape.theme,
  kind: shape.kind,
  background: shape.background,
  lighting: shape.lighting,
});
const vehicle = z.strictObject({
  ...common,
  type: z.literal('vehicle'),
  kind: z.enum(['Car', 'Van', 'Scooter']),
});
const furniture = z.strictObject({
  ...common,
  type: z.literal('furniture'),
  kind: z.enum(['Chair', 'Sofa', 'Table', 'Lamp', 'Shelf']),
});
const accessory = z.strictObject({
  ...common,
  type: z.literal('accessory'),
  kind: z.enum(['Bag', 'Glasses', 'Decoration']),
});

export const assetContentSchema = z
  .discriminatedUnion('type', [venue, vehicle, furniture, accessory])
  .superRefine((asset, ctx) => {
    const vertices = asset.objects.reduce(
      (sum, object) => sum + (object.vertices?.length ?? 0) / 3,
      0,
    );
    const faces = asset.objects.reduce(
      (sum, object) => sum + (object.triangles?.length ?? 0) / 3,
      0,
    );
    if (vertices > 8000 || faces > 12000) {
      ctx.addIssue({ code: 'custom', message: 'Mesh budget exceeded' });
    }
    if (new TextEncoder().encode(JSON.stringify(asset)).byteLength > MAX_ASSET_BYTES) {
      ctx.addIssue({ code: 'custom', message: 'Asset exceeds serialized byte budget' });
    }
  });
export type AssetContent = z.infer<typeof assetContentSchema>;
export type AssetType = z.infer<typeof assetTypeSchema>;

export const publishCandidateSchema = z.strictObject({
  assetId: assetIdSchema,
  expectedRevision: z.number().int().min(0).max(19),
  content: assetContentSchema,
});
export type PublishCandidate = z.infer<typeof publishCandidateSchema>;

// Alias is system generated, not an authentication profile's private display name.
export const publicAssetManifestSchema = z.strictObject({
  assetId: assetIdSchema,
  revision: assetRevisionSchema,
  creatorAlias: z.string().regex(/^Creator-[a-f0-9]{24}$/),
  publishedAt: z.string().datetime(),
  content: assetContentSchema,
});
export type PublicAssetManifest = z.infer<typeof publicAssetManifestSchema>;

export function assetTitle(content: AssetContent): string {
  return content.type === 'venue' ? `${content.theme} ${content.kind}` : content.kind;
}

/** Sort object keys, preserve array order; schemas reject undefined, nonfinite and other input. */
export function canonicalAssetJson(value: unknown): string {
  function canonical(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === 'object') {
      return Object.fromEntries(
        Object.entries(input)
          .filter(([, item]) => item !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, canonical(item)]),
      );
    }
    return input;
  }
  return JSON.stringify(canonical(value));
}
