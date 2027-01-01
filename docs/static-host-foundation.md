# Static R2 host foundation (dormant)

This source-only foundation is not imported by the MCP Worker, has no deployed
host, route, DNS record, bucket binding, or publishing endpoint, and defaults to
disabled. It introduces no new dependency or subscription. Existing games,
including existing static games served by their own Worker, stay unchanged.

## Private serving contract

A later platform-controlled writer, **not a game or game CI credential**, can
use `workers/mcp/src/static-host-contract.ts` after independently verifying
static-only registration and the exact pinned CI workflow, repository and
owner identities, current main, artifact ID/digest, bounded ZIP, release
proof, and every asset byte. Only reviewed static assets are admitted; no
Worker module, API, server code, service binding, migration, or stateful game
adoption is allowed in this path. The existing private trusted artifact
evidence bucket stays separate from the future private Standard serving
bucket. No public R2 endpoint.

For an admitted game, keys are:

- `games/<gameId>/active.json`: strict `StaticActivePointer`, schema 1,
  `hostingMode: "static-r2"`, `gameId`, `ownerId`, `repoId`, `active`
  revision and up to four retained revisions. Each revision has `sha` and
  `manifestSha256`. Retained means *previously activated and verified*,
  never just uploaded.
- `games/<gameId>/releases/<sha>/manifest.json`: strict
  `StaticReleaseManifest` including the identity, `sourceSha`,
  `artifactDigest`, `navigation: "files" | "spa"`, and all entries
  `{ path, size, sha256 }`. The exact UTF-8 manifest bytes are bound by
  the pointer's SHA-256, not by an opaque provider ETag. The manifest must
  contain nonempty `index.html`, `pgs-release-proof.json`, and the exact
  `pgs-build-id.txt` bytes `<sha>\n`.
- `games/<gameId>/releases/<sha>/assets/<path>`: exact verified immutable
  asset bytes. Future publisher writes with R2 `onlyIf` absent condition
  and the expected `sha256` digest option, not self-claimed customMetadata.
  Host compares provider-validated SHA-256 and size against the manifest
  on both GET and HEAD. It fails closed if the provider checksum is
  missing; do not weaken this rule in a later live adapter. The local
  unit-test fake exercises this contract; a real provider checksum
  round trip remains a mandatory production admission test.

The future writer stages and checks every object before first activation,
records the exact prior pointer ETag in a per-game ownership/release fence,
and only then conditionally replaces `active.json` (`If-Match` observed
ETag, or `If-None-Match: *` on first release). An uncertain write is
reconciled against the trusted receipt and actual public marker/proof.

No uncommitted revision is reachable by its guessed SHA. A deliberately
approved rollback would select an independently verified retained revision
using the same fence and conditional pointer write; never delete current
assets during publish. Keep a bounded retention policy; previously served
public immutable content may remain in browser caches after retention ends,
so do not publish secrets or private user data.

## URLs and security

One exact first-level game hostname per game, with no shared-origin path
hosting across games. The future approved build must pin *all* assets and
script URLs to `/_pgs/r/<sha>/`, including worker scripts and manifests.
Stable `/`, `/index.html`, the build marker and proof are no-store;
generation assets are immutable cacheable by exact URL. Root-level
unversioned JavaScript, worker scripts and other asset paths are intentionally
not served. This prevents a root-scoped service-worker script and mitigates
mixed-version pages during activation. The host never grants expanded
Service-Worker-Allowed. Missing generation assets never SPA-fallback.
Only explicit browser document navigation to an extensionless path in
a declared SPA receives the current index. No proxy, origin fallback,
`/api`, arbitrary R2 path, map file, write request, or credential forwarding.
Only GET/HEAD. Range requests currently receive the complete verified 200
response, not unverified partial bytes. Future verified range support may
be added separately.

The dormant handler never copies object HTTP metadata or request headers
into its responses and never reads or logs cookies or auth headers.
All responses set platform-owned restrictive CSP, same-origin CORP/COOP,
no framing, nosniff, and no external connect/form/frame/object permissions.
Same-origin dedicated worker scripts receive the same CSP; no unsafe-eval.
This host alone is **not** a complete auth boundary: PGS's existing
`pgs_token` cookie is domain-wide, and auth CORS currently allows a broad
first-level hostname regex. Before introducing a live static origin, the
platform must deny new static games auth privileges by default, preserve
verified existing direct game origins, and verify auth CORS, redirects,
and state-changing requests such as logout. Reviewed build-only static
admission and the closed provider boundary are prerequisites.

The handler rejects a conservative floor of reserved service/direct game
names and accepts an additional operator-controlled exact-host exclusion
list. That list is deliberately not treated as proof of current provider
inventory. Before any future public route, independently recheck complete
Cloudflare DNS, exact Worker Routes and Custom Domains, ensure the wildcard
cannot preempt direct games or platform services, inspect current DNS zone
and certificate coverage, and obtain authorization for the exact one-time
route/bucket/host provisioning. Current source does none of that.

No public activation is implied by tests, source merge, or successful build.
