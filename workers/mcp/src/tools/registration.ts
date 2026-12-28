// Adapted from freegamestore-online/platform workers/mcp at 7e9e556130495e19bad34c2917dd598b7e154fc2 (MIT).
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { GuardEnv } from '../guards.js';
export interface Env extends GuardEnv {
  AUTH_BASE: string;
  AUTH: Fetcher;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  MCP_OBJECT: DurableObjectNamespace;
  MCP_CREATOR_IDS?: string;
}
export interface McpProps extends Record<string, unknown> {
  token?: string;
  userId?: string;
  sub?: string;
}
