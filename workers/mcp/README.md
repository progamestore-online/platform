# PGS MCP Worker

## Secure Release Path

The platform GitHub App mode uses `MCP_GH_APP_ID`, `MCP_GH_APP_INSTALLATION_ID`, and `MCP_GH_APP_PRIVATE_KEY` GitHub Actions secrets, installed into the corresponding `GITHUB_APP_*` Worker secrets by the MCP deploy workflow. `MCP_GITHUB_TOKEN` is not required when all three App secrets are supplied; the legacy token path remains available during migration. A partial App configuration fails closed. Existing Worker secrets are not removed by the workflow.

The trusted release module defines a platform-owned provider contract. It checks the registered owner, repository identity, slug, Worker name, route, template binding and artifact SHA before the provider deploys, and requires a verified live SHA before recording a receipt. Only mock providers exist today: there is no authenticated build-artifact handoff or production Cloudflare provider, and this module is not yet scheduled by the creation workflow. Never pass deploy credentials to untrusted game repositories or run their build hooks in a privileged publisher. The catalog gate requires an automatic receipt and therefore cannot publish newly checked games until the trusted path is implemented.

### Remaining deployment blocker

For routine deployment to an **existing** Worker, the intended least privilege is Cloudflare Workers **Editor** scoped to that individual game Worker (the legacy Workers Scripts Edit permission is account-wide, not an individual-Worker scope). No production secret name has been selected or wired; do not provision or add one until the provider and secure handoff are designed and approved. The owner must separately authorize and provision that scoped identity in the trusted publisher's secret store. It must never be installed in the game repository.

Initial creation cannot be performed with an individual-Worker token: Cloudflare requires Workers product-level Admin to create a Worker, and changing its route additionally requires Zone Workers Routes Write for the affected zone. Those privileged operations need a separate, explicitly owner-approved provisioning identity and design. See [Cloudflare Workers roles and permissions](https://developers.cloudflare.com/workers/authorization/workers/). No authorization, credentials, route change or deployment is performed by this code.
