# MCP release preparation

This Worker is not live yet. The owner can do the following in GitHub and Cloudflare web pages; do not run the release job until ready to release.

1. In Cloudflare, ensure `progamestore-auth` exists in the account. Verify rate limit namespace IDs `27001` and `27002` are unused by other Workers in the account before release. The configuration deploys `progamestore-mcp` on `mcp.progamestore.online/*` in the `progamestore.online` zone, with `PgsMcpAgent` and `GameRegistry` SQLite Durable Objects and the `AUTH` service binding to `progamestore-auth`. Wrangler 4.177.0 is locked; it creates the `OAUTH_KV` namespace on first deployment because the binding has no id. No separate namespace creation is needed.
2. In GitHub organization settings, add `CLOUDFLARE_API_TOKEN` as an Actions secret available to all repositories, including public repositories. New game repositories use the same secret for their own release. The Cloudflare API token needs account Workers Scripts Edit, Workers KV Storage Edit, and Account Settings Read, plus Workers Routes Edit and Zone Read for the `progamestore.online` zone. The KV permission permits first-deploy namespace creation. Scope the token to this account and zone.
3. In this repository's Actions secrets, add `MCP_GITHUB_TOKEN`. Give its GitHub token access to the organization repositories with Administration (read and write, to create repositories), Contents (read and write), Workflows (read and write), and Actions (read only). The release job installs it as the Worker secret `GITHUB_TOKEN`. The built-in Actions token is not used for this purpose.
4. From Actions, run **Deploy MCP** on `main`. The job runs the package typecheck and tests before checking required secrets, sets the Worker secret and deploys. If a required secret is missing, the job names it. Creation is disabled initially because `MCP_CREATOR_IDS` is absent.
5. Connect Claude to `https://mcp.progamestore.online/mcp` and sign in. Call `whoami` to obtain the PGS user ID. Add repository Actions secret `MCP_CREATOR_IDS` as the comma-separated IDs allowed to create games, then run **Deploy MCP** again. The job sets the Worker secret of the same name. An absent repository secret is skipped; removing it later does not remove an existing Worker secret.
6. In Claude, check `whoami` shows the expected creation permission, then call `create_game` with `dry_run: true` and inspect the plan. Do not confirm a real creation as part of this checklist.

The job below is `.github/workflows/deploy-mcp.yml`:

```yaml
name: Deploy MCP
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  deploy:
    runs-on: ubuntu-latest
    env:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: c1089bfcc43c1c6c2aa89e584e86f0bc
      MCP_GITHUB_TOKEN: ${{ secrets.MCP_GITHUB_TOKEN }}
      MCP_CREATOR_IDS: ${{ secrets.MCP_CREATOR_IDS }}
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm --filter @progamestore/mcp build
      - name: Check required secrets
        run: |
          for name in CLOUDFLARE_API_TOKEN MCP_GITHUB_TOKEN; do
            if [ -z "${!name}" ]; then echo "::error::Missing secret: $name"; exit 1; fi
          done
      - name: Set Worker secrets
        working-directory: workers/mcp
        run: |
          printf '%s' "$MCP_GITHUB_TOKEN" | pnpm exec wrangler secret put GITHUB_TOKEN
          if [ -n "$MCP_CREATOR_IDS" ]; then printf '%s' "$MCP_CREATOR_IDS" | pnpm exec wrangler secret put MCP_CREATOR_IDS; fi
      - name: Deploy Worker
        working-directory: workers/mcp
        run: pnpm exec wrangler deploy
```

## Rollback

In GitHub Actions, run **Deploy MCP** with a branch or tag pointing to the previous known-good commit selected as the workflow ref. Confirm the run succeeds and recheck the connection and `whoami`. This redeploys code and configuration; it does not undo Durable Object data or migrations, KV data, or secrets. Review compatibility of persisted data before rolling back.

CI runs the workspace build, which runs this package's typecheck and tests, as well as workspace lint and typechecks.

## Platform GitHub App identity (migration path)

Set all three Worker secret bindings `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, and `GITHUB_APP_PRIVATE_KEY` only after the PGS owner has authorized the dedicated App's installation in the `progamestore-online` organization. Keep the private key in the trusted worker secret store; never include it in a game repository, an MCP result, or a build log. The App needs the documented template/repository-creation permission and approved contents/workflow/action scopes to initialize new repositories; verify the narrowest supported permission combination and installation access before using it.

A complete App configuration replaces the legacy `GITHUB_TOKEN` path for MCP operations. The server verifies the installation belongs to the PGS organization, generates a short-lived signed App JWT, and requests renewable installation access tokens. Normal game reads, writes and scaffold commits request different repository-scoped permissions. Creation/organization enumeration requires the installation token. Missing or partial App configuration never silently falls back to a personal token; all three absent preserves the existing trusted `GITHUB_TOKEN` migration path. No public-creator grant or Cloudflare provisioning credentials are changed by this code.

The full platform-managed deployment, per-game credential isolation and automatic first release are tracked in Platform #40. Public creation remains subject to #39. Do not expose broad deploy secrets to generated game repositories. The existing manually dispatched GitHub Actions workflow remains a legacy deployment route pending secured one-time platform release setup.
