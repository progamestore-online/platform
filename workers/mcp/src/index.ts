// Adapted from freegamestore-online/platform workers/mcp at 7e9e556130495e19bad34c2917dd598b7e154fc2 (MIT).
import { WorkerEntrypoint } from 'cloudflare:workers';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpAgent } from 'agents/mcp';
import { z } from 'zod';
import {
  assetCataloguePath,
  assetListInput,
  assetPilotOptions,
  assetPinInput,
  confirmAssetInput,
  confirmRetireAssetInput,
  handleAssetCatalogue,
  prepareAssetInput,
  prepareRetireAssetInput,
  privateAssetPilot,
  publicAssetGet,
  publicAssetList,
} from './asset-catalogue-pilot.js';
import authHandler, { refuseRevokedGrant } from './auth-handler.js';

import {
  type CommunityOptions,
  communityPath,
  creatorCommunityPosts,
  handleCommunity,
  influencaCommunityStatus,
  publishInfluencaPost,
  removeInfluencaPost,
} from './community.js';
import { SUPPORTED_COMMUNITY_SOURCES } from './community-route.js';
import { creationStatus } from './creation.js';
import { githubToken } from './github-app.js';
import { withBoundedBody, withOriginPolicy, withRateLimits } from './guards.js';
import { whoami } from './identity.js';
import { confirmLegacyAdoption, inspectLegacyAdoption } from './legacy-adoption.js';
import { handleMusic, musicClipsPath } from './music.js';
import { MCP_ACCESS_TOKEN_TTL_SECONDS } from './oauth-config.js';
import { publicInventory } from './public-inventory.js';
import { requireCreator, requireGameOwner, requireWritePermission } from './safety.js';
import { wireStaticRelease } from './static-release-wiring.js';
import { audited } from './tools/audit.js';
import { gameInfo, listGames, templates } from './tools/catalog.js';
import { createGame } from './tools/create-game.js';
import { callDesign, designReadInput, designWriteInput } from './tools/creative-assets.js';
import { deleteFile, listFiles, readFile, searchFiles, writeFiles } from './tools/game-files.js';
import { platformGuide, sdkReference } from './tools/guide.js';
import type { Env, McpProps } from './tools/registration.js';
import { deployStatus, publishGame } from './tools/release.js';
import { toolResult as result } from './tools/result.js';
import { publishVenueAsset, venueAssetGuide } from './tools/venue-assets.js';
import { handleTrustedPublisher } from './trusted-publisher.js';
import { confirmTrustedRecovery, inspectTrustedRecovery } from './trusted-recovery.js';

export { CommunityFeed } from './community-feed.js';
export { SUPPORTED_COMMUNITY_SOURCES } from './community-route.js';
export { GameRegistry } from './game-registry.js';

export class PgsMcpAgent extends McpAgent<Env, unknown, McpProps> {
  server = new McpServer({ name: 'Pro Game Store', version: '0.1.0' });
  async setAuth(props: McpProps): Promise<void> {
    this.props = props;
    await this.ctx.storage.put('props', props);
  }
  async init(): Promise<void> {
    const registry = this.env.GAME_REGISTRY.get(this.env.GAME_REGISTRY.idFromName('games'));
    const token = async (repo?: string, scope: 'read' | 'write' | 'scaffold' = 'read') => {
      if (repo) await gameInfo(registry, repo);
      return githubToken(this.env, repo, fetch, Date.now(), scope);
    };
    const ownerToken = async (user: string, gameId: string, scope: 'read' | 'write' = 'write') => {
      requireGameOwner(user, gameId, await gameInfo(registry, gameId));
      return token(gameId, scope);
    };
    const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
    this.server.registerTool(
      'community_get_creator_posts',
      {
        description:
          'Match a public display name in the newest page. Names are not unique identities; child mode returns no posts.',
        inputSchema: {
          authorName: z.string().min(1).max(48),
          source: z.enum(SUPPORTED_COMMUNITY_SOURCES),
          limit: z.number().int().min(1).max(24).optional(),
          audience: z.literal('child').optional(),
        },
        annotations,
      },
      async ({ authorName, source, limit, audience }) =>
        result(() =>
          creatorCommunityPosts(communityOptions(this.env), authorName, source, limit, audience),
        ),
    );
    this.server.registerTool(
      'related_community_posts',
      {
        description:
          'Read related public posts for a game and source post ID. Not an audience-suitability check.',
        inputSchema: {
          game: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/),
          source_id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
          before: z.number().int().positive().optional(),
          audience: z.literal('child').optional(),
        },
        annotations,
      },
      async ({ game, source_id, before, audience }) =>
        result(async () => {
          if (!SUPPORTED_COMMUNITY_SOURCES.some((source) => source === game))
            throw new Error('Unsupported community source');
          const url = new URL('https://example.invalid/v1/community/posts');
          url.searchParams.set('game', game);
          url.searchParams.set('relatedTo', source_id);
          if (before !== undefined) url.searchParams.set('before', String(before));
          if (audience) url.searchParams.set('audience', audience);
          const response = await handleCommunity(new Request(url), communityOptions(this.env));
          if (!response.ok) throw new Error('Community post unavailable');
          return response.json();
        }),
    );
    this.server.registerTool(
      'platform_guide',
      { description: 'Guide to building a PGS game and rooms.', inputSchema: {}, annotations },
      async () => result(async () => platformGuide),
    );
    this.server.registerTool(
      'sdk_reference',
      { description: 'Current @progamestore/games SDK reference.', inputSchema: {}, annotations },
      async () => result(async () => sdkReference),
    );
    this.server.registerTool(
      'list_templates',
      { description: 'List available game templates.', inputSchema: {}, annotations },
      async () => result(async () => templates),
    );
    this.server.registerTool(
      'list_games',
      { description: 'List registered games.', inputSchema: {}, annotations },
      async () => result(() => listGames(registry)),
    );
    this.server.registerTool(
      'game_info',
      { description: 'Get a registered game.', inputSchema: { game_id: z.string() }, annotations },
      async ({ game_id }) => result(() => gameInfo(registry, game_id)),
    );
    this.server.registerTool(
      'deploy_status',
      {
        description: 'Show the latest release and live build status.',
        inputSchema: { game_id: z.string() },
        annotations,
      },
      async ({ game_id }) =>
        result(async () => deployStatus(registry, game_id, await token(game_id), fetch, this.env)),
    );
    this.server.registerTool(
      'list_files',
      {
        description: 'List files in a registered game repository.',
        inputSchema: { game_id: z.string() },
        annotations,
      },
      async ({ game_id }) => result(async () => listFiles(registry, game_id, await token(game_id))),
    );
    this.server.registerTool(
      'read_file',
      {
        description: 'Read a game file as UTF-8 text or base64 for binary, up to 1 MiB.',
        inputSchema: { game_id: z.string(), path: z.string() },
        annotations,
      },
      async ({ game_id, path }) =>
        result(async () => readFile(registry, game_id, path, await token(game_id))),
    );
    this.server.registerTool(
      'search_files',
      {
        description:
          'Search file paths and text contents (first 50 files, up to 100 content matches).',
        inputSchema: { game_id: z.string(), query: z.string() },
        annotations,
      },
      async ({ game_id, query }) =>
        result(async () => searchFiles(registry, game_id, query, await token(game_id))),
    );
    const identity = async () => {
      if (!this.props?.token) throw new Error('Authentication required');
      return (
        await whoami(this.env.AUTH, this.props.token, this.props.sub, this.env.MCP_CREATOR_IDS)
      ).id;
    };
    // Disabled by default; register stable tools without enabling a grant.
    // Every private call resolves the live authenticated subject; the tool
    // request cannot provide a subject or another game's identity.
    const catalogue = () => assetPilotOptions(this.env);
    const assetWrite = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
    this.server.registerTool(
      'shared_assets_list',
      {
        description: 'List active shared asset summaries when the reviewed pilot is enabled.',
        inputSchema: assetListInput.shape,
        annotations,
      },
      async (input) => result(() => publicAssetList(catalogue(), input)),
    );
    this.server.registerTool(
      'shared_asset_get',
      {
        description:
          'Read one exact immutable public asset revision; retired pins remain resolvable.',
        inputSchema: assetPinInput.shape,
        annotations,
      },
      async (input) => result(() => publicAssetGet(catalogue(), input)),
    );
    this.server.registerTool(
      'shared_asset_my_list',
      {
        description: 'List your own shared assets, including retired versions of the catalogue.',
        inputSchema: { before: assetListInput.shape.before },
        annotations,
      },
      async (input) =>
        result(async () => privateAssetPilot(catalogue(), await identity(), 'mine', input)),
    );
    this.server.registerTool(
      'shared_asset_prepare_publish',
      {
        description:
          'Prepare an original shared asset. New assets receive a private five-minute server reservation. Does not publish.',
        inputSchema: prepareAssetInput.shape,
        annotations: assetWrite,
      },
      async (input) =>
        result(async () => {
          const user = await identity();
          return privateAssetPilot(catalogue(), user, 'preparePublish', input, (work) =>
            audited(registry, user, 'shared_asset_prepare_publish', work, {
              gameId: 'venue-studio',
            }),
          );
        }),
    );
    this.server.registerTool(
      'shared_asset_confirm_publish',
      {
        description:
          'Publish only the exact reviewed prepared candidate with explicit owner confirmation and permission to reuse.',
        inputSchema: confirmAssetInput.shape,
        annotations: assetWrite,
      },
      async (input) =>
        result(async () => {
          const user = await identity();
          return privateAssetPilot(catalogue(), user, 'confirmPublish', input, (work) =>
            audited(registry, user, 'shared_asset_confirm_publish', work, {
              gameId: 'venue-studio',
            }),
          );
        }),
    );
    this.server.registerTool(
      'shared_asset_prepare_retire',
      {
        description: 'Preview retirement of your asset; prior exact public pins remain available.',
        inputSchema: prepareRetireAssetInput.shape,
        annotations,
      },
      async (input) =>
        result(async () =>
          privateAssetPilot(catalogue(), await identity(), 'prepareRetire', input),
        ),
    );
    this.server.registerTool(
      'shared_asset_confirm_retire',
      {
        description:
          'Confirm retirement only at the exact prepared revision and digest; no historical asset deletion.',
        inputSchema: confirmRetireAssetInput.shape,
        annotations: assetWrite,
      },
      async (input) =>
        result(async () => {
          const user = await identity();
          return privateAssetPilot(catalogue(), user, 'confirmRetire', input, (work) =>
            audited(registry, user, 'shared_asset_confirm_retire', work, {
              gameId: 'venue-studio',
            }),
          );
        }),
    );
    this.server.registerTool(
      'design_read',
      {
        description:
          'Read a game creative asset schema, list your private drafts, or retrieve one exact draft. Influenca currently supports venue schema v1.',
        inputSchema: designReadInput,
        annotations,
      },
      async (input) => result(async () => callDesign(this.env, await identity(), input)),
    );
    this.server.registerTool(
      'design_write',
      {
        description:
          'Validate or save your private design draft in a game in real time. Read schema first, expected_revision 0 for new designs; edit requires current revision and full updated asset with revision incremented. Returns a private live preview URL. Does not publish.',
        inputSchema: designWriteInput,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async (input) =>
        result(async () => {
          const user = await identity();
          const work = () => callDesign(this.env, user, input, true);
          return input.validate_only
            ? work()
            : audited(registry, user, 'design_write', work, { gameId: input.game_id });
        }),
    );
    this.server.registerTool(
      'create_game',
      {
        description: 'Plan a game creation or start one with confirm: true.',
        inputSchema: {
          id: z.string(),
          name: z.string(),
          description: z.string(),
          category: z.string(),
          template: z.enum(['template-realtime', 'template-turn-based', 'template-3d-persistent']),
          dry_run: z.boolean(),
          confirm: z.boolean().optional(),
        },
      },
      async (input) =>
        result(async () => {
          const user = await identity();
          const work = async () => {
            requireCreator(user, this.env.MCP_CREATOR_IDS);
            if (!input.dry_run)
              requireWritePermission(this.env.MCP_READ_ONLY, input.confirm === true);
            return createGame(
              input,
              user,
              this.env.MCP_CREATOR_IDS,
              registry,
              await token(),
              fetch,
              this.env.MCP_READ_ONLY,
            );
          };
          return input.dry_run
            ? work()
            : audited(registry, user, 'create_game', work, { gameId: input.id });
        }),
    );
    this.server.registerTool(
      'creation_status',
      {
        description: 'Show game creation progress, first release, and address status.',
        inputSchema: { creation_id: z.string() },
        annotations,
      },
      async ({ creation_id }) =>
        result(async () => {
          const user = await identity();
          const record = await registry.getCreation(creation_id);
          const access =
            record?.ownerId === user && record.repoId !== null
              ? await githubToken(this.env, record.gameId, fetch, Date.now(), 'read').catch(
                  () => undefined,
                )
              : undefined;
          return creationStatus(registry, creation_id, user, access);
        }),
    );
    this.server.registerTool(
      'get_legacy_adoption',
      {
        description:
          'Owner-authenticated, read-only inspection of an operator-pinned existing legacy game. Returns fresh confirmation evidence only after verified GitHub and unchanged production baseline; does not claim ownership, deploy, or mutate.',
        inputSchema: { game_id: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/) },
        annotations,
      },
      async ({ game_id }) =>
        result(async () => inspectLegacyAdoption(this.env, registry, await identity(), game_id)),
    );
    this.server.registerTool(
      'confirm_legacy_adoption',
      {
        description:
          'Explicit one-time adoption of the exact reviewed legacy owner-null registration. Requires fresh observed_at and confirmation_digest from read-only status and confirm=true. Atomic ownership/provisioning metadata only; no repository, template, Worker, gameplay, catalogue publication or deploy changes.',
        inputSchema: {
          game_id: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/),
          observed_at: z.string().datetime({ offset: true }),
          confirmation_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
          confirm: z.boolean(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      },
      async ({ game_id, observed_at, confirmation_digest, confirm }) =>
        result(async () =>
          confirmLegacyAdoption(
            this.env,
            registry,
            await identity(),
            game_id,
            observed_at,
            confirmation_digest,
            confirm,
          ),
        ),
    );
    this.server.registerTool(
      'get_trusted_release_recovery',
      {
        description:
          'Owner-only read-only inspection of an operator-registered unpublished failed release. Shows exact verified recovery evidence and confirmation digest if safe; does not abandon, deploy, or retry.',
        inputSchema: { game_id: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/) },
        annotations,
      },
      async ({ game_id }) =>
        result(async () => inspectTrustedRecovery(this.env, registry, await identity(), game_id)),
    );
    this.server.registerTool(
      'abandon_unpublished_release',
      {
        description:
          'Owner-only one-time abandonment of the exact reviewed unpublished game attempt, using fresh recovery status confirmation_digest and explicit confirm. Requires global publisher disabled or exact game recovery maintenance, verified unchanged prior provider, terminal failed run/gate and exact audit CAS. Does not delete staged artifact, deploy, or retry.',
        inputSchema: {
          game_id: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/),
          confirmation_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
          confirm: z.boolean(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      },
      async ({ game_id, confirmation_digest, confirm }) =>
        result(async () =>
          confirmTrustedRecovery(
            this.env,
            registry,
            await identity(),
            game_id,
            confirmation_digest,
            confirm,
          ),
        ),
    );
    this.server.registerTool(
      'publish_game',
      {
        description: 'Publish a game after its latest release is live; confirm is required.',
        inputSchema: { game_id: z.string(), dry_run: z.boolean(), confirm: z.boolean().optional() },
      },
      async ({ game_id, dry_run, confirm }) =>
        result(async () => {
          const user = await identity();
          const work = async () =>
            publishGame(
              registry,
              user,
              game_id,
              dry_run,
              confirm === true,
              this.env.MCP_READ_ONLY,
              await ownerToken(user, game_id, 'read'),
              fetch,
              this.env,
            );
          return dry_run
            ? work()
            : audited(registry, user, 'publish_game', work, { gameId: game_id });
        }),
    );
    this.server.registerTool(
      'venue_asset_guide',
      {
        description:
          'Get the PGS venue asset schema, example geometry, limits and owner publication workflow.',
        inputSchema: {},
        annotations,
      },
      async () => result(async () => venueAssetGuide),
    );
    this.server.registerTool(
      'publish_venue_asset',
      {
        description:
          'Validate and append an immutable 3D venue revision to an owned game. Run dry_run first, then confirm with returned expected_manifest_sha. Returns a source commit; normal game release must still be verified.',
        inputSchema: {
          game_id: z.string(),
          asset: z.record(z.string(), z.unknown()),
          dry_run: z.boolean(),
          confirm: z.boolean().optional(),
          expected_manifest_sha: z.string().optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      async (input) =>
        result(async () => {
          const user = await identity();
          const work = async () => {
            if (!input.dry_run)
              requireWritePermission(this.env.MCP_READ_ONLY, input.confirm === true);
            return publishVenueAsset(
              registry,
              user,
              input,
              this.env.MCP_READ_ONLY,
              await ownerToken(user, input.game_id, input.dry_run ? 'read' : 'write'),
            );
          };
          return input.dry_run
            ? work()
            : audited(registry, user, 'publish_venue_asset', work, { gameId: input.game_id });
        }),
    );
    this.server.registerTool(
      'write_files',
      {
        description:
          'Write 1 to 100 text or base64 files in one commit on main. Maximum 512 KiB per file and 512 KiB per call (decoded content); the HTTP request limit is 1 MiB.',
        inputSchema: {
          game_id: z.string(),
          files: z.array(
            z.object({
              path: z.string(),
              content: z.string(),
              encoding: z.enum(['text', 'base64']),
            }),
          ),
        },
      },
      async ({ game_id, files }) =>
        result(() =>
          audited(
            registry,
            this.props?.sub ?? '',
            'write_files',
            async () => {
              const user = await identity();
              requireWritePermission(this.env.MCP_READ_ONLY, true);
              return writeFiles(
                registry,
                user,
                game_id,
                files,
                this.env.MCP_READ_ONLY,
                await ownerToken(user, game_id),
              );
            },
            { gameId: game_id, paths: files.map((file) => file.path) },
          ),
        ),
    );
    this.server.registerTool(
      'delete_file',
      {
        description: 'Delete a game file from main; confirm must be true. Set dry_run to preview.',
        inputSchema: {
          game_id: z.string(),
          path: z.string(),
          dry_run: z.boolean(),
          confirm: z.boolean().optional(),
        },
      },
      async ({ game_id, path, dry_run, confirm }) =>
        result(() =>
          audited(
            registry,
            this.props?.sub ?? '',
            dry_run ? 'delete_file dry_run' : 'delete_file',
            async () => {
              const user = await identity();
              if (!dry_run) requireWritePermission(this.env.MCP_READ_ONLY, confirm === true);
              return deleteFile(
                registry,
                user,
                game_id,
                path,
                dry_run,
                confirm === true,
                this.env.MCP_READ_ONLY,
                await ownerToken(user, game_id, dry_run ? 'read' : 'write'),
              );
            },
            { gameId: game_id, paths: [path] },
          ),
        ),
    );
    this.server.registerTool(
      'mcp_audit_log',
      {
        description: 'Show your recent MCP write audit entries.',
        inputSchema: {},
        annotations,
      },
      async () => result(async () => registry.listAudit(await identity())),
    );
    this.server.registerTool(
      'whoami',
      {
        description: 'Show the signed-in PGS user and whether they may create games.',
        inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async () => {
        try {
          if (!this.props?.token) throw new Error('Authentication required');
          const result = await whoami(
            this.env.AUTH,
            this.props.token,
            this.props.sub,
            this.env.MCP_CREATOR_IDS,
          );
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: 'Unable to verify PGS identity.' }],
          };
        }
      },
    );
  }
}

export class PgsApiHandler extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const props = (this.ctx as unknown as { props?: McpProps }).props;
    const refused = await refuseRevokedGrant(this.env.AUTH, props);
    if (refused) return refused;
    const sessionId = request.headers.get('mcp-session-id');
    if (props?.token && sessionId) {
      const id = this.env.MCP_OBJECT.idFromName(`streamable-http:${sessionId}`);
      const stub = this.env.MCP_OBJECT.get(id) as unknown as {
        setAuth(p: McpProps): Promise<void>;
      };
      await stub.setAuth(props);
    }
    return PgsMcpAgent.serve('/mcp').fetch(request, this.env, this.ctx);
  }
}
const provider = new OAuthProvider({
  apiRoute: '/mcp',
  apiHandler: PgsApiHandler as never,
  defaultHandler: authHandler as never,
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/token',
  clientRegistrationEndpoint: '/register',
  accessTokenTTL: MCP_ACCESS_TOKEN_TTL_SECONDS,
  allowPlainPKCE: false,
});

function communityOptions(env: Env): CommunityOptions {
  const registry = env.GAME_REGISTRY.getByName('games');
  return {
    writers: env.COMMUNITY_WRITERS,
    disabled: env.MCP_READ_ONLY === '1',
    game: async (id) => (await listGames(registry)).find((game) => game.id === id) ?? null,
    storage: env.COMMUNITY_FEED.getByName('posts'),
  };
}

// A named service binding authorizes Influenca only, independently of HTTP publishers.
export class InfluencaCommunity extends WorkerEntrypoint<Env> {
  status() {
    return influencaCommunityStatus(communityOptions(this.env));
  }

  publish(entry: unknown) {
    return publishInfluencaPost(entry, communityOptions(this.env));
  }

  remove(sourceId: unknown) {
    return removeInfluencaPost(sourceId, communityOptions(this.env));
  }
}

const communityFetch = withRateLimits<Env>(
  withBoundedBody<Env>((request, env) => handleCommunity(request, communityOptions(env))),
);
const assetCatalogueFetch = withRateLimits<Env>(
  withBoundedBody<Env>((request, env) => handleAssetCatalogue(request, assetPilotOptions(env))),
);
const musicFetch = withRateLimits<Env>((request) => handleMusic(request));

const mcpFetch = withOriginPolicy<Env>(
  withRateLimits<Env>(
    withBoundedBody<Env>((request, env, ctx) =>
      // No runtime is configured: exact enabled static paths fail closed until
      // reviewed actual private R2/origin/live readback/bounded runner wiring.
      wireStaticRelease(request, env, (legacy) =>
        new URL(legacy.url).pathname === '/release' ||
        new URL(legacy.url).pathname === '/release/status'
          ? handleTrustedPublisher(legacy, env, env.GAME_REGISTRY.getByName('games'))
          : new URL(legacy.url).pathname === '/v1/published-games'
            ? publicInventory(legacy, env.GAME_REGISTRY.get(env.GAME_REGISTRY.idFromName('games')))
            : provider.fetch(legacy, env, ctx),
      ),
    ),
  ),
);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    return (
      path === communityPath
        ? communityFetch
        : path === assetCataloguePath
          ? assetCatalogueFetch
          : path === musicClipsPath || path.startsWith(`${musicClipsPath}/`)
            ? musicFetch
            : mcpFetch
    )(request, env, ctx);
  },
};
