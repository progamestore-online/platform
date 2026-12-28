// Adapted from freegamestore-online/platform workers/mcp at 7e9e556130495e19bad34c2917dd598b7e154fc2 (MIT).
import { WorkerEntrypoint } from 'cloudflare:workers';
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpAgent } from 'agents/mcp';
import authHandler, { refuseRevokedGrant } from './auth-handler.js';
import { withBoundedBody, withOriginPolicy, withRateLimits } from './guards.js';
import { whoami } from './identity.js';
import { MCP_ACCESS_TOKEN_TTL_SECONDS } from './oauth-config.js';
import type { Env, McpProps } from './tools/registration.js';

export class PgsMcpAgent extends McpAgent<Env, unknown, McpProps> {
  server = new McpServer({ name: 'Pro Game Store', version: '0.1.0' });
  async setAuth(props: McpProps): Promise<void> {
    this.props = props;
    await this.ctx.storage.put('props', props);
  }
  async init(): Promise<void> {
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
export default {
  fetch: withOriginPolicy<Env>(
    withRateLimits<Env>(
      withBoundedBody<Env>((request, env, ctx) => provider.fetch(request, env, ctx)),
    ),
  ),
};
