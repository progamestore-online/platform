// Default-disabled pilot for the already-provisioned CommunityFeed namespace.
// No new provider binding or route configuration. Enable only after review.
import { z } from 'zod';
import {
  assetDigest,
  type OwnerAssetSummary,
  type PublicAssetSummary,
  type PublishedAsset,
} from './asset-catalogue.js';
import {
  assetDigestSchema,
  assetIdSchema,
  assetRevisionSchema,
  assetTypeSchema,
  publicAssetManifestSchema,
  publishCandidateSchema,
} from './asset-schema.js';
import type { GameRecord } from './game-registry.js';
import type { RateLimiter } from './guards.js';
import { requireCreator, requireGameOwner, requireWritePermission } from './safety.js';
import type { Env } from './tools/registration.js';

export const assetCataloguePath = '/v1/assets';
export const assetCatalogueObjectName = 'assets-v1';
export const pilotGame = 'venue-studio';
// RPC may widen tuple types. Validate every returned value at the boundary.
interface Storage {
  assetCatalogueList(input: unknown): Promise<unknown>;
  assetCatalogueGet(input: unknown): Promise<unknown>;
  assetCatalogueMine(subject: string, input: unknown): Promise<unknown>;
  assetCataloguePreparePublish(subject: string, input: unknown): Promise<unknown>;
  assetCatalogueConfirmPublish(subject: string, input: unknown): Promise<unknown>;
  assetCataloguePrepareRetire(subject: string, input: unknown): Promise<unknown>;
  assetCatalogueConfirmRetire(subject: string, input: unknown): Promise<unknown>;
}
export interface AssetPilotOptions {
  enabled: boolean;
  readOnly?: string;
  creatorIds?: string;
  game(): Promise<GameRecord | null>;
  storage(): Storage;
  writeLimiter?: RateLimiter;
}

export function assetPilotOptions(env: Env): AssetPilotOptions {
  return {
    enabled: env.ASSET_CATALOGUE_PILOT_ENABLED === '1',
    readOnly: env.MCP_READ_ONLY,
    creatorIds: env.MCP_CREATOR_IDS,
    // The real registry only, not the catalogue's synthetic legacy fallback.
    game: async () =>
      (await env.GAME_REGISTRY.getByName('games').listGames()).find(
        (game) => game.id === pilotGame,
      ) ?? null,
    storage: () => env.COMMUNITY_FEED.getByName(assetCatalogueObjectName),
    writeLimiter: env.MCP_REGISTER_LIMIT,
  };
}

export const assetListInput = z.strictObject({
  type: assetTypeSchema.optional(),
  kind: z
    .string()
    .regex(/^[A-Za-z -]{1,40}$/)
    .optional(),
  before: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
export const assetPinInput = z.strictObject({
  assetId: assetIdSchema,
  revision: assetRevisionSchema,
});
const summary = z.strictObject({
  assetId: assetIdSchema,
  revision: assetRevisionSchema,
  creatorAlias: z.string().regex(/^Creator-[a-f0-9]{24}$/),
  type: assetTypeSchema,
  title: z.string().min(1).max(80),
  publishedAt: z.string().datetime(),
  digest: assetDigestSchema,
});
const pageNext = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable();
const publicPage = z.strictObject({ assets: z.array(summary).max(24), next: pageNext });
const ownerPage = z.strictObject({
  assets: z.array(summary.extend({ retired: z.boolean() })).max(24),
  next: pageNext,
});
const publicPin = z.strictObject({
  manifest: publicAssetManifestSchema,
  digest: assetDigestSchema,
});
const ownList = z.strictObject({ before: assetListInput.shape.before });
export const prepareAssetInput = publishCandidateSchema.extend({
  assetId: assetIdSchema.optional(),
});
export const confirmAssetInput = z.strictObject({
  candidate: publishCandidateSchema,
  expectedCandidateDigest: assetDigestSchema,
  confirm: z.literal(true),
});
export const prepareRetireAssetInput = z.strictObject({ assetId: assetIdSchema });
export const confirmRetireAssetInput = z.strictObject({
  assetId: assetIdSchema,
  expectedRevision: assetRevisionSchema,
  expectedDigest: assetDigestSchema,
  confirm: z.literal(true),
});
const preparedAsset = z.strictObject({
  candidate: publishCandidateSchema,
  expectedCandidateDigest: assetDigestSchema,
  alreadyPublished: z.boolean(),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
const confirmedAsset = publicPin.extend({ alreadyPublished: z.boolean() });
const preparedRetire = confirmRetireAssetInput
  .omit({ confirm: true })
  .extend({ alreadyRetired: z.boolean() });
const confirmedRetire = z.strictObject({ retired: z.literal(true), alreadyRetired: z.boolean() });

type PrivateAction =
  | 'mine'
  | 'preparePublish'
  | 'confirmPublish'
  | 'prepareRetire'
  | 'confirmRetire';

function requireEnabled(options: AssetPilotOptions) {
  if (!options.enabled) throw new Error('Shared asset pilot unavailable');
}
async function requirePilotOwner(options: AssetPilotOptions, verifiedSubject: string) {
  requireEnabled(options);
  requireCreator(verifiedSubject, options.creatorIds);
  const game = await options.game();
  requireGameOwner(verifiedSubject, pilotGame, game);
  if (
    game?.repo !== 'progamestore-online/venue-studio' ||
    !['ready', 'published'].includes(game.state)
  )
    throw new Error('Shared asset pilot unavailable');
}
const writable = new Set<PrivateAction>(['preparePublish', 'confirmPublish', 'confirmRetire']);
async function rateWrite(options: AssetPilotOptions, verifiedSubject: string) {
  if (!options.writeLimiter) throw new Error('Shared asset write guard unavailable');
  const key = await assetDigest({ purpose: 'pgs-shared-asset-write-v1', subject: verifiedSubject });
  if (!(await options.writeLimiter.limit({ key: `shared-assets:${key}` })).success)
    throw new Error('Shared asset write limit reached');
}
// Never expose internal SQL errors or supplied candidate contents in errors.
const safeErrors = new Set([
  'Shared asset pilot unavailable',
  'Shared asset write guard unavailable',
  'Shared asset write limit reached',
  'Authentication required',
  'Game creation is not enabled for this user',
  'Game ownership required',
  'MCP is read-only',
  'Confirmation required',
  'Verified creator required',
  'Asset unavailable',
  'Asset type is immutable',
  'Asset revision is immutable',
  'Asset changed or retired; prepare again',
  'Creator catalogue revision limit reached',
  'Asset ID required for update',
  'Creation intent limit reached; wait for expiry or confirm an existing intent',
  'Creation intent unavailable or expired; prepare again',
  'Candidate confirmation mismatch',
  'Creator alias changed; prepare again',
  'Asset changed; prepare retirement again',
]);
function safeError(error: unknown): Error {
  if (error instanceof z.ZodError) return new Error('Invalid shared asset request');
  if (error instanceof Error && safeErrors.has(error.message)) return new Error(error.message);
  return new Error('Shared asset request unavailable');
}

/** Verified subject comes exclusively from the authenticated server adapter.
 * No game ID, owner or credential is read from public input. */
export async function privateAssetPilot(
  options: AssetPilotOptions,
  verifiedSubject: string,
  action: PrivateAction,
  input: unknown,
  audit?: (work: () => Promise<unknown>) => Promise<unknown>,
): Promise<unknown> {
  try {
    await requirePilotOwner(options, verifiedSubject);
    if (writable.has(action)) {
      requireWritePermission(options.readOnly, true);
      await rateWrite(options, verifiedSubject);
    }
    const execute = async () => {
      const storage = options.storage();
      switch (action) {
        case 'mine': {
          const page = ownerPage.parse(
            await storage.assetCatalogueMine(verifiedSubject, ownList.parse(input)),
          );
          return page as { assets: OwnerAssetSummary[]; next: number | null };
        }
        case 'preparePublish': {
          const request = prepareAssetInput.parse(input);
          const plan = preparedAsset.parse(
            await storage.assetCataloguePreparePublish(verifiedSubject, request),
          );
          if (
            plan.candidate.expectedRevision !== request.expectedRevision ||
            (request.assetId !== undefined && plan.candidate.assetId !== request.assetId) ||
            (request.assetId === undefined &&
              (plan.alreadyPublished || plan.expiresAt === undefined)) ||
            (request.assetId !== undefined && plan.expiresAt !== undefined) ||
            (await assetDigest(plan.candidate.content)) !== (await assetDigest(request.content)) ||
            (await assetDigest({
              purpose: 'pgs-shared-asset-publish-v1',
              owner: verifiedSubject,
              candidate: plan.candidate,
            })) !== plan.expectedCandidateDigest
          )
            throw new Error('Shared asset integrity failed');
          return plan;
        }
        case 'confirmPublish': {
          const request = confirmAssetInput.parse(input);
          const result = confirmedAsset.parse(
            await storage.assetCatalogueConfirmPublish(verifiedSubject, request),
          );
          if (
            result.manifest.assetId !== request.candidate.assetId ||
            result.manifest.revision !== request.candidate.expectedRevision + 1 ||
            (await assetDigest(result.manifest)) !== result.digest ||
            (await assetDigest(result.manifest.content)) !==
              (await assetDigest(request.candidate.content))
          )
            throw new Error('Shared asset integrity failed');
          return result;
        }
        case 'prepareRetire': {
          const request = prepareRetireAssetInput.parse(input);
          const plan = preparedRetire.parse(
            await storage.assetCataloguePrepareRetire(verifiedSubject, request),
          );
          if (plan.assetId !== request.assetId) throw new Error('Shared asset integrity failed');
          return plan;
        }
        case 'confirmRetire':
          return confirmedRetire.parse(
            await storage.assetCatalogueConfirmRetire(
              verifiedSubject,
              confirmRetireAssetInput.parse(input),
            ),
          );
        default:
          throw new Error('Shared asset pilot unavailable');
      }
    };
    // Fail closed before any audit or catalogue write when disabled, revoked,
    // wrong owner, read-only or rate-limited. Audits record actual attempts.
    return await (audit && writable.has(action) ? audit(execute) : execute());
  } catch (error) {
    throw safeError(error);
  }
}

export async function publicAssetList(options: AssetPilotOptions, input: unknown) {
  try {
    requireEnabled(options);
    return publicPage.parse(
      await options.storage().assetCatalogueList(assetListInput.parse(input)),
    ) as {
      assets: PublicAssetSummary[];
      next: number | null;
    };
  } catch (error) {
    throw safeError(error);
  }
}
export async function publicAssetGet(
  options: AssetPilotOptions,
  input: unknown,
): Promise<PublishedAsset | null> {
  try {
    requireEnabled(options);
    const pin = assetPinInput.parse(input);
    const raw = await options.storage().assetCatalogueGet(pin);
    if (raw === null) return null;
    const result = publicPin.parse(raw);
    if (
      result.manifest.assetId !== pin.assetId ||
      result.manifest.revision !== pin.revision ||
      (await assetDigest(result.manifest)) !== result.digest
    )
      throw new Error('Shared asset integrity failed');
    return result;
  } catch (error) {
    throw safeError(error);
  }
}

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'ETag',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};
function response(body: unknown, status = 200, additional: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { ...headers, ...additional } });
}
function positive(value: string | null): number {
  if (value === null || !/^[1-9][0-9]{0,15}$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('Invalid filter');
  return Number(value);
}
function parseQuery(query: URLSearchParams) {
  const keys = [...query.keys()];
  if (new Set(keys).size !== keys.length) throw new Error('Duplicate filter');
  if (query.has('id') || query.has('revision')) {
    if (keys.length !== 2 || !query.has('id') || !query.has('revision'))
      throw new Error('Invalid pin');
    return {
      pin: assetPinInput.parse({
        assetId: query.get('id'),
        revision: positive(query.get('revision')),
      }),
    };
  }
  if (
    keys.some((key) => !['type', 'kind', 'before', 'schemaVersion'].includes(key)) ||
    (query.has('schemaVersion') && query.get('schemaVersion') !== '1')
  )
    throw new Error('Invalid filter');
  return {
    filter: assetListInput.parse({
      ...(query.has('type') ? { type: query.get('type') } : {}),
      ...(query.has('kind') ? { kind: query.get('kind') } : {}),
      ...(query.has('before') ? { before: positive(query.get('before')) } : {}),
    }),
  };
}
/** Public catalogue branch: only GET, no request credential/identity consulted. */
export async function handleAssetCatalogue(
  request: Request,
  options: AssetPilotOptions,
): Promise<Response> {
  if (!options.enabled) return response({ error: 'Asset catalogue unavailable' }, 404);
  if (request.method !== 'GET')
    return response({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
  const url = new URL(request.url);
  if (url.pathname !== assetCataloguePath)
    return response({ error: 'Asset catalogue unavailable' }, 404);
  let query: ReturnType<typeof parseQuery>;
  try {
    query = parseQuery(url.searchParams);
  } catch {
    return response({ error: 'Invalid catalogue filter' }, 400);
  }
  try {
    if (query.pin) {
      const asset = await publicAssetGet(options, query.pin);
      if (!asset) return response({ error: 'Asset unavailable' }, 404);
      const etag = `"${asset.digest}"`;
      const cache = { ETag: etag, 'Cache-Control': 'public, max-age=86400, immutable' };
      if (request.headers.get('If-None-Match') === etag)
        return new Response(null, { status: 304, headers: { ...headers, ...cache } });
      return response({ asset }, 200, cache);
    }
    return response(await publicAssetList(options, query.filter));
  } catch {
    return response({ error: 'Asset catalogue unavailable' }, 503);
  }
}
