# PGS MCP Worker

## Secure Release Path

The platform GitHub App mode uses `MCP_GH_APP_ID`, `MCP_GH_APP_INSTALLATION_ID`, and `MCP_GH_APP_PRIVATE_KEY` GitHub Actions secrets, installed into the corresponding `GITHUB_APP_*` Worker secrets by the MCP deploy workflow. `MCP_GITHUB_TOKEN` is not required when all three App secrets are supplied; the legacy token path remains available during migration. A partial App configuration fails closed. Existing Worker secrets are not removed by the workflow.

The trusted publisher has an integrated HTTP route, real GitHub App build/artifact verification, bounded artifact storage, Cloudflare Worker version/deployment transport, and a fenced durable receipt. It remains **disabled by default**. Neither a successful dry-run build nor code-level synthetic tests constitute a live deployment receipt. The catalogue gate still requires an actual automatic receipt.

### Existing-worker pilot: review before enabling

No workflow, secret, binding or account permission is added by the implementation. To enable a reviewed existing-worker pilot, an authorized platform operator must separately configure the following:

- `TRUSTED_PUBLISHER_ENABLED=true` only after the other reviewed values exist and the actual hosted handoff is verified.
- Complete existing `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, and `GITHUB_APP_PRIVATE_KEY`. The release route never uses the legacy token fallback; it issues repository-restricted read-only contents/actions/metadata credentials.
- `TRUSTED_PUBLISHER_CF_TOKEN` in the trusted publisher only. Cloudflare Workers Editor scoped to the exact registered worker is intended; verify that the approved credential can also read the specific route and version/deployment metadata. Never grant this capability to a game repository.
- `TRUSTED_PUBLISHER_ARTIFACTS`, an independently approved existing durable R2 bucket binding, for immutable attempt artifacts. This code does **not** configure this binding or create a bucket.
- `TRUSTED_PUBLISHER_REGISTRATIONS`, operator-owned JSON array of complete exact registrations. Each entry specifies `gameId`, numeric `repoId`, `audience`, the SHA-pinned `jobWorkflowRef` and `jobWorkflowSha` of the trusted reusable releasing job, `releaseWorkflowPath`, `buildWorkflowPath`, expected Git blob SHA `buildWorkflowBlobSha` of the reviewed build workflow, `buildJobName`, `buildRequiredSteps` including build/test/upload, `artifactName`, changed non-marker `proofPath`, and `target`. Target contains the independently verified account ID, registered worker name (not inferred from slug), zone ID, route ID and exact route pattern, binding names and resource identities, main module, compatibility date/flags, and complete asset-routing config. No target, credential, privileged build command, or policy is accepted from caller input. Registrations cannot alias another game's route or worker.

Reviewed hosted GitHub Actions must produce a successful main-push build/test run and a ZIP artifact with `modules/` and `assets/` entries, including `assets/pgs-build-id.txt` containing the exact build source SHA, plus a non-marker changed public proof asset. The workflow blob and required successful job/step names must match registration. The releasing job must run from a separate `workflow_run` invocation after the predecessor completes, call the pinned reusable job and request an OIDC token for the registered audience. Its signed invocation SHA and run ID are checked independently from the predecessor's source SHA and run ID. The request is:

```
POST /release
Authorization: Bearer <GitHub Actions OIDC JWT>
Content-Type: application/json

{"gameId":"<registered-game>","sourceSha":"<build-head-sha>","buildRunId":123,
 "artifactId":456,"artifactDigest":"sha256:<GitHub-artifact-full-digest>"}
```

The publisher reads the actual run/artifact/contents/jobs via the GitHub App, verifies repository/branch/workflow and digest, acquires the DO fence, stores the artifact immutably, and uses genuine version/deployment IDs. It rechecks main and the fence immediately before activating traffic. Only exact live route, current version, build marker and changed public asset allow a durable receipt. A retry returns a matching currently verified receipt; `POST /release/status` uses the same authenticated request without activating or writing. An uncertain activation is fenced and may reconcile the genuine current deployment of the recorded version through read-only provider APIs; it never reactivates. If the version was not recorded or does not match current deployment/marker/asset, it remains `RECOVERY_REQUIRED` for an authorized operator.

Conservative pilot limits are 4 MiB ZIP, 12 MiB expanded payload, 5 MiB per entry and 500 entries. This protects an isolate while the existing ZIP/R2 format temporarily allocates multiple buffers. Profile representative game bundles before increasing limits; the uploader does not retain base64 encodings for every asset. Artifact download follows a single authenticated GitHub artifact API redirect over HTTPS and strips credentials before fetching storage. Operator registration may specify exact `artifactRedirectHosts`, or explicitly opt into the rotating numbered GitHub Actions production-results storage pool using `allowGitHubArtifactStoragePool: true`. The pool has a narrowly anchored hostname pattern, requires exact artifact ID/digest and matching artifact workflow-run provenance, and never permits arbitrary blob tenants or subsequent redirects. Without opt-in the existing exact-host allowlist remains in force. Do not broaden it speculatively. Exact GitHub release-run metadata, real Cloudflare route/readback and the authorized pilot have not been verified in production by these synthetic tests.

### Initial creation remains a separate blocker

Initial creation cannot be performed with an individual-Worker token: Cloudflare requires Workers product-level Admin to create a Worker, and changing its route additionally requires Zone Workers Routes Write for the affected zone. Those privileged operations need a separate, explicitly owner-approved provisioning identity and design. See [Cloudflare Workers roles and permissions](https://developers.cloudflare.com/workers/authorization/workers/). This code makes no new authorization, DNS, route or deployment change until configured and invoked through the reviewed path.

### Community feed

ProGameStore’s shared feed is exposed at `GET /v1/community/posts`. Optionally
filter by one `game` and one `topic`; the returned `next` value is an opaque
page position to send as `before`. The storefront lists posts from all games
on its Community page. Games can call `subscribeToCommunity({ topic: 'drawing' }, callback)`
from the SDK to receive the current matching page and its updates.

Publish only from a game's server. The platform's `COMMUNITY_WRITERS` secret
maps registered game IDs to distinct publisher credentials. Give each game
only its own credential in its Worker secret. This credential authorizes feed
writes for that game and carries no release or infrastructure permissions.

POST to `/v1/community/posts?game=<game-id>` with a bearer credential and JSON
fields `sourceId`, `topic`, `text`, `path`, optional `author` and optional
`previewPath`. Use a stable source ID and game-relative URLs. Retrying the same
ID will keep the original post. DELETE on the same endpoint with an additional
`id=<source-id>` uses the same authorization and prevents delayed retries from
republishing a removed post. The game still owns its creation, media, and source
post lifecycle. The central feed stores the public index and discovery links.
