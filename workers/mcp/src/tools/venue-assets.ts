import { z } from 'zod';
import { readVersionedText, replaceVersionedText, WRITE_FILE_LIMIT } from '../github.js';
import { requireGameOwner, requireWritePermission } from '../safety.js';
import { gameInfo, type Registry } from './catalog.js';

export const venueManifestPath = 'public/creator-venues.json';
const finite = (min: number, max: number) => z.number().finite().min(min).max(max);
const vec = (min: number, max: number) =>
  z.tuple([finite(min, max), finite(min, max), finite(min, max)]);
const color = z.string().regex(/^#[a-f0-9]{6}$/i);
const shape = z
  .strictObject({
    shape: z.enum([
      'box',
      'sphere',
      'cylinder',
      'torus',
      'arch',
      'column',
      'sofa',
      'chandelier',
      'plant',
      'rug',
      'window',
      'table',
      'lamp',
      'mesh',
    ]),
    at: vec(-15, 15),
    size: vec(0.005, 20),
    rotation: vec(-360, 360).optional(),
    color,
    finish: z.enum(['matte', 'wood', 'marble', 'metal', 'velvet', 'glass']),
    vertices: z.array(finite(-10, 10)).min(9).max(12000).optional(),
    triangles: z.array(z.number().int().nonnegative()).min(3).max(24000).optional(),
  })
  .superRefine((o, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (o.shape === 'mesh') {
      if (
        !o.vertices ||
        !o.triangles ||
        o.vertices.length % 3 ||
        o.triangles.length % 3 ||
        o.triangles.some((i) => i >= (o.vertices?.length ?? 0) / 3)
      )
        issue('Invalid mesh indices');
    } else if (o.vertices !== undefined || o.triangles !== undefined)
      issue('Mesh data is only allowed on mesh objects');
  });
export const venueAssetSchema = z
  .strictObject({
    schema: z.literal(1),
    id: z.string().regex(/^venue-[a-z0-9-]{3,60}$/),
    revision: z.number().int().min(1).max(1000000),
    theme: z.enum([
      'Victorian',
      'Mid-century',
      'Art Deco',
      'Modern',
      'Parisian',
      'Minimalist',
      'Garden',
      'Japanese',
    ]),
    kind: z.enum(['Hotel lobby', 'Café', 'Restaurant', 'Gallery', 'Studio', 'Boutique', 'Garden']),
    background: color,
    objects: z.array(shape).min(1).max(240),
    lighting: z
      .array(
        z.strictObject({
          at: vec(-15, 15),
          color,
          intensity: finite(0, 6),
          distance: finite(1, 15),
        }),
      )
      .max(6)
      .optional(),
  })
  .superRefine((a, ctx) => {
    const vertices = a.objects.reduce((n, o) => n + (o.vertices?.length ?? 0) / 3, 0);
    const faces = a.objects.reduce((n, o) => n + (o.triangles?.length ?? 0) / 3, 0);
    if (vertices > 8000 || faces > 12000)
      ctx.addIssue({ code: 'custom', message: 'Mesh budget exceeded' });
  });
const manifestSchema = z
  .strictObject({ schema: z.literal(1), assets: z.array(venueAssetSchema).max(40) })
  .superRefine((m, ctx) => {
    const refs = new Set<string>();
    for (const a of m.assets) {
      const ref = `${a.id}:${a.revision}`;
      if (refs.has(ref)) ctx.addIssue({ code: 'custom', message: 'Duplicate asset revision' });
      refs.add(ref);
    }
  });

export const venueAssetGuide = {
  manifest: venueManifestPath,
  schema: 1,
  description:
    'Append a validated immutable scene revision to a game that already has the venue manifest. Only the registered game owner may publish. No private drafts, arbitrary text, images, URLs or executable content. Run dry_run first and pass its manifest_sha with confirm to publish the exact candidate. The resulting main commit still needs the game release to succeed.',
  shapeExamples: {
    asset: {
      schema: 1,
      id: 'venue-victorian-lobby',
      revision: 1,
      theme: 'Victorian',
      kind: 'Hotel lobby',
      background: '#ead7ca',
      objects: [
        {
          shape: 'box',
          at: [0, -0.05, 0],
          size: [10, 0.1, 10],
          color: '#ecd8bc',
          finish: 'marble',
        },
      ],
      lighting: [],
    },
    supportedShapes: [
      'box',
      'sphere',
      'cylinder',
      'torus',
      'arch',
      'column',
      'sofa',
      'chandelier',
      'plant',
      'rug',
      'window',
      'table',
      'lamp',
      'mesh',
    ],
  },
};

export async function publishVenueAsset(
  registry: Registry,
  userId: string,
  input: {
    game_id: string;
    asset: unknown;
    dry_run: boolean;
    confirm?: boolean;
    expected_manifest_sha?: string;
  },
  readOnly?: string,
  token?: string,
) {
  requireWritePermission(readOnly, input.dry_run || input.confirm === true);
  const game = await gameInfo(registry, input.game_id);
  requireGameOwner(userId, input.game_id, game);
  const asset = venueAssetSchema.parse(input.asset);
  const current = await readVersionedText(game.repo, venueManifestPath, token);
  const manifest = manifestSchema.parse(JSON.parse(current.content));
  const same = manifest.assets.find((a) => a.id === asset.id && a.revision === asset.revision);
  if (same) {
    if (JSON.stringify(same) !== JSON.stringify(asset))
      throw new Error('Asset revision is immutable; increment revision');
    return {
      already_published: true,
      asset_id: asset.id,
      revision: asset.revision,
      manifest_sha: current.sha,
    };
  }
  const latest = Math.max(
    0,
    ...manifest.assets.filter((a) => a.id === asset.id).map((a) => a.revision),
  );
  if (asset.revision !== latest + 1)
    throw new Error('Publish the next revision; no automatic migration');
  const next = manifestSchema.parse({ ...manifest, assets: [...manifest.assets, asset] });
  const content = `${JSON.stringify(next, null, 2)}\n`;
  const bytes = new TextEncoder().encode(content).length;
  if (bytes > WRITE_FILE_LIMIT) throw new Error('Venue catalogue size limit exceeded');
  const plan = {
    asset_id: asset.id,
    revision: asset.revision,
    schema: asset.schema,
    objects: asset.objects.length,
    bytes,
    manifest_sha: current.sha,
  };
  if (input.dry_run) return { ...plan, dry_run: true };
  if (input.expected_manifest_sha !== current.sha)
    throw new Error('Catalogue changed; repeat dry run');
  const sha = await replaceVersionedText(
    game.repo,
    venueManifestPath,
    content,
    current.sha,
    `Publish venue ${asset.id} r${asset.revision}`,
    token,
  );
  return { ...plan, sha, release_pending: true };
}
