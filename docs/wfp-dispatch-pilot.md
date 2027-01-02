# WfP first-publication dispatcher (read-only pilot)

The standalone `workers/mcp/src/wfp-dispatch.ts` is intended for a **separate**
Cloudflare dispatch Worker, not the existing MCP Worker, and is not wired to
any existing host or deployed by this commit. It defaults off. No provider
resource, binding, token, route, GitHub workflow, or subscription is changed.

It uses Cloudflare's real `DispatchNamespace.get()` contract with bounded CPU
and subrequest limits. An HTTPS game host can resolve only by a private,
platform-controlled lookup binding (`WFP_ROUTES.resolvePublishedWfpRoute`),
never the path, forwarded hostname, arbitrary script name or request headers.
The lookup must return the exact verified immutable first-publication receipt
sourced from the future durable registry. It is not a public endpoint or a
caller-provided assertion. A missing/retired receipt is null, and mismatches
fail closed. The script name is derived from the creation UUID exactly as in
`wfp-stateful-first.ts`. No old host falls through to an origin, including
Jade, Canvas, Meme Garden or Influenca; infrastructure and operator exclusions
are rejected before lookup. The reserved labels are a conservative floor;
real complete provider inventory is still required for any route setup.

## Pilot limits and production prerequisites

- For the two owner-created local-draft studios (Venue Studio and Car Studio),
  the intended first pilot serves ordinary HTTPS GET/HEAD static assets only.
  No non-GET/HEAD, WebSocket, API/internal route, ambiguous path, or redirect forwarding. This transport restriction alone cannot establish that arbitrary user code avoids GET side effects; the existing owner-authored pilot must independently pass its private-draft/static-route tests.
  It removes cookies, auth/access and routing headers before dispatch;
  it removes response cookies, Clear-Site-Data and cross-origin allow headers.
  It cannot route the central MCP session or attach platform-side credentials.
- This is **not** browser isolation for arbitrary user-authored JavaScript.
  Sibling subdomains share a registrable domain, and JavaScript could set
  domain cookies. Public creator access stays disabled. Before enabling it,
  independently resolve same-site cookie scope, CSRF, any authenticated
  browser actions, credential isolation and untrusted asset serving. The
  Cloudflare namespace must remain *untrusted*; its runtime isolation does
  not establish browser isolation.
- `DispatchNamespace.get(name)` selects the current mutable script, not a
  pinned provider version. The first pilot requires immutable-after-proof
  scripts and exclusive scoped publisher authority; a staged or partially
  verified script must not become routable. No subsequent upsert/recovery,
  alias adoption, or stateful authenticated operation is implemented here.
  Never claim a native asset manifest/readback proof from a tag, path or flag.
- Install actual `WFP_ROUTES` read-only internal RPC only against a durable,
  independently verified first-release receipt; the current mock-only
  namespace uploader lacks that proof. Bind `GAMES` to one new approved
  namespace, configure no wildcard until collision and custom-domain
  exclusions prove preservation, and use a scoped namespace-only publisher
  credential distinct from route/dispatcher operator authority. No binding
  or broad grant by this commit. If there is no approved authentic lookup or
  the provider evidence is uncertain, do not enable it or publish a host.

References: [dynamic dispatch](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/dynamic-dispatch/),
[custom limits](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/custom-limits/),
[namespace isolation](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/worker-isolation/).

## First-publication integration remaining

The registered pilot slugs are `venue-studio` and `car-studio`; their creation,
repository and selected publication identities must come from the private
registry, not from Git revision prefixes or request parameters. The existing
`prepareWfpFirst` and `uploadWfpNamespaceFirst` are explicitly synthetic-only.
Their fenced upload result confirms module and binding readback but deliberately
ends at `BLOCKED_ASSET_BYTES_AND_PUBLICATION_UNVERIFIED`. It is not a route
receipt. `FirstReceiptLedger` handles a different, ordinary Worker deployment,
and its provider-effects checkpoint has no production writer. The static-R2
artifact and receipt contracts likewise do not establish a WfP publication.

Before installing this dispatcher, the trusted implementation must:

1. Bind the exact registered creation and selected signed build, artifact,
   proof and full asset inventory to a durable first-publication fence. Resolve
   how the static artifact admission contract supplies the exact WfP script and
   assets without weakening either proof or accepting caller assertions.
2. Use independently authenticated, scoped provider readback to verify the
   approved account and untrusted namespace, exact script identity and module
   bytes, bindings, full asset bytes, and complete route and custom-domain
   collision inventory. Verify the actual dispatcher route and preservation of
   existing hosts. Recheck identity and inventory for drift before committing.
3. Atomically commit a durable verified receipt against the unchanged intent,
   selected publication and registry state. The private lookup must return only
   that receipt for its exact hostname and return null for absent or retired
   mappings. Uncertain writes remain fenced; they cannot be retried or promoted
   merely because an upload returned successfully.
4. Establish exclusive namespace publisher authority and an immutable-after-
   proof script for the lifetime of the mapping, since dispatch selects a mutable
   script name. Install the lookup as an authenticated separate service binding
   only after its implementation and authority are reviewed.

Actual scoped provider access and an independently authenticated way to read
the installed asset bytes and prove the route are still required. No provider
resources, bindings, routes or credentials are created by this plan. Activation
also requires independently checking the exact published build markers at both
allocated domains and the corresponding PGS release status.
