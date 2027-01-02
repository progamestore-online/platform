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
