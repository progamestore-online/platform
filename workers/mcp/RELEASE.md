# MCP release preparation

The MCP Worker is live. This legacy checklist is retained for rollback context; use the Secure Release Path in README.md for current security requirements.

1. In Cloudflare, ensure `progamestore-auth` exists in the account. Verify rate limit namespace IDs `27001` and `27002` are unused by other Workers in the account before release. The configuration deploys `progamestore-mcp` on `mcp.progamestore.online/*` in the `progamestore.online` zone, with `PgsMcpAgent` and `GameRegistry` SQLite Durable Objects and the `AUTH` service binding to `progamestore-auth`. Wrangler 4.177.0 is locked; it creates the `OAUTH_KV` namespace on first deployment because the binding has no id. No separate namespace creation is needed.
2. Keep MCP deployment authority in this platform repository. Do not expose a shared account-wide Cloudflare token to game repositories. See README.md for the proposed isolated publisher and its remaining blockers.
3. Configure all three `MCP_GH_APP_*` Actions secrets for GitHub App mode. The legacy `MCP_GITHUB_TOKEN` remains an optional fallback when the App is not configured.
4. From Actions, run **Deploy MCP** on `main`. The job runs the package typecheck and tests before checking required secrets, sets the Worker secret and deploys. If a required secret is missing, the job names it. Creation is disabled initially because `MCP_CREATOR_IDS` is absent.
5. Connect Claude to `https://mcp.progamestore.online/mcp` and sign in. Call `whoami` to obtain the PGS user ID. Add repository Actions secret `MCP_CREATOR_IDS` as the comma-separated IDs allowed to create games, then run **Deploy MCP** again. The job sets the Worker secret of the same name. An absent repository secret is skipped; removing it later does not remove an existing Worker secret.
6. In Claude, check `whoami` shows the expected creation permission, then call `create_game` with `dry_run: true` and inspect the plan. Do not confirm a real creation as part of this checklist.

The current job is [`.github/workflows/deploy-mcp.yml`](../../.github/workflows/deploy-mcp.yml).

## Rollback

In GitHub Actions, run **Deploy MCP** with a branch or tag pointing to the previous known-good commit selected as the workflow ref. Confirm the run succeeds and recheck the connection and `whoami`. This redeploys code and configuration; it does not undo Durable Object data or migrations, KV data, or secrets. Review compatibility of persisted data before rolling back.

CI runs the workspace build, which runs this package's typecheck and tests, as well as workspace lint and typechecks.

## Platform GitHub App identity (migration path)

Set all three Worker secret bindings `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, and `GITHUB_APP_PRIVATE_KEY` only after the PGS owner has authorized the dedicated App's installation in the `progamestore-online` organization. Keep the private key in the trusted worker secret store; never include it in a game repository, an MCP result, or a build log. The App needs the documented template/repository-creation permission and approved contents/workflow/action scopes to initialize new repositories; verify the narrowest supported permission combination and installation access before using it.

A complete App configuration replaces the legacy `GITHUB_TOKEN` path for MCP operations. The server verifies the installation belongs to the PGS organization, generates a short-lived signed App JWT, and requests renewable installation access tokens. Normal game reads, writes and scaffold commits request different repository-scoped permissions. Creation/organization enumeration requires the installation token. Missing or partial App configuration never silently falls back to a personal token; all three absent preserves the existing trusted `GITHUB_TOKEN` migration path. No public-creator grant or Cloudflare provisioning credentials are changed by this code.

The full platform-managed deployment, per-game credential isolation and automatic first release are tracked in Platform #40. Public creation remains subject to #39. Do not expose broad deploy secrets to generated game repositories. The existing manually dispatched GitHub Actions workflow remains a legacy deployment route pending secured one-time platform release setup.
