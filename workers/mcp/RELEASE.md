# MCP release preparation

The MCP is not deployed by this change. Owner steps:

1. Create a Cloudflare KV namespace for `OAUTH_KV` and put its id in `workers/mcp/wrangler.toml` before deploying.
2. Configure the `MCP_CREATOR_IDS` secret as a comma-separated list of PGS user IDs allowed to create games; omit it to deny everyone.
3. Deploy Worker `progamestore-mcp` with its `PgsMcpAgent` Durable Object migration, `AUTH` service binding to `progamestore-auth`, and route `mcp.progamestore.online/*` in the `progamestore.online` zone.
4. Configure a deploy job for the MCP worker after reviewing the completed issue. No game or GitHub write credentials are needed for step 1.

The existing CI workflow runs workspace typechecks but does not run this package's tests. Add `pnpm --filter @progamestore/mcp test` to CI when workflow edits are authorized; use Node 22.18 or later with native TypeScript stripping enabled.
