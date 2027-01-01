// Adapted from freegamestore-online/platform workers/mcp at 7e9e556130495e19bad34c2917dd598b7e154fc2 (MIT).

import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { CommunityFeed } from '../community-feed.js';
import type { GameRegistry } from '../game-registry.js';
import type { GitHubCredentialEnv } from '../github-app.js';
import type { GuardEnv } from '../guards.js';
import type { StaticRegistryWiringEnv } from '../static-registry-wiring.js';
import type { TrustedRegistrationConfig } from '../trusted-publisher.js';
import type { CreativeBinding } from './creative-assets.js';
export interface Env
  extends GuardEnv,
    GitHubCredentialEnv,
    TrustedRegistrationConfig,
    StaticRegistryWiringEnv {
  AUTH_BASE: string;
  AUTH: Fetcher;
  INFLUENCA_CREATIVE?: CreativeBinding;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  MCP_OBJECT: DurableObjectNamespace;
  GAME_REGISTRY: DurableObjectNamespace<GameRegistry>;
  COMMUNITY_FEED: DurableObjectNamespace<CommunityFeed>;
  COMMUNITY_WRITERS?: string;
  ASSET_CATALOGUE_PILOT_ENABLED?: string;
  MCP_READ_ONLY?: string;
  MCP_CREATOR_IDS?: string;
  TRUSTED_PUBLISHER_ENABLED?: string;
  TRUSTED_PUBLISHER_RECOVERY_GAME_ID?: string;
  TRUSTED_PUBLISHER_CF_TOKEN?: string;
  TRUSTED_PUBLISHER_ARTIFACTS?: R2Bucket;
  TRUSTED_PUBLISHER_RECOVERY?: string;
  LEGACY_GAME_ADOPTION?: string;
}
export interface McpProps extends Record<string, unknown> {
  token?: string;
  userId?: string;
  sub?: string;
}
