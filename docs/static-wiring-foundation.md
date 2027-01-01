# Static publishing entrypoint and registry wiring (phase 6)

This phase connects the exact static dispatcher to the existing MCP inner
handler and adds an internal RPC facade on the existing `GameRegistry`
namespace. It is **default disabled and not operational**. No actual
workflow, R2 bucket/binding, DNS, Worker route, provider credential, paid
resource, new game, existing game delivery or subscription is changed.

## Hard activation boundary

`installedStaticRuntime()` intentionally returns undefined. Both the actual
index and actual GameRegistry use this shared trusted **code** gate. A
feature flag, static registration JSON, actual-looking R2 binding and
complete existing GitHub App configuration are insufficient to construct
services, acquire a lease, initialize static SQL, or call a provider. Even
an accidentally enabled exact static endpoint responds 503. In ordinary
disabled mode all requests, including those two future paths, preserve the
original fallback request/response. Non-static paths always fall back.

Future activation requires a reviewed **local** implementation of
`TrustedStaticRuntime` covering actual approved provider origin and full
collision inventory, private R2 pointer/checksum/ETag and uncached HTTPS
stable/generation marker/proof/index observations, and bounded acquired
runner using exact phase3/phase2/fence+durable receipt. An arbitrary remote
service URL, request flag, or claimed success is not a runtime. No token is
sent to an unverified service. The runtime type is an internal dependency,
not a new configured service binding. Tests inject synthetic dependencies
through an internal factory only; neither actual index nor GameRegistry
can install them.

The optional future configuration types are:
- explicit `STATIC_PUBLISHER_ENABLED=true`, not read-only;
- a valid bounded operator-pinned `STATIC_PUBLISHER_REGISTRATIONS` JSON
  array (unique slug/repo, no overlapping valid stateful registration,
  no malformed stateful shard, reserved host or template);
- a real private `STATIC_PUBLISHER_GAMES` R2 binding separate from the
  stateful trusted-artifact bucket (a direct binding-object alias is
  rejected; future runtime must independently verify actual resource
  identities);
- complete existing GitHub App configuration, never a legacy broad token;
- the installed trusted runtime code above.

These optional source types do **not** add Wrangler configuration, bindings
or secrets. Do not enable flags or configure resources until separately
reviewed. Whole-runtime deployment, public host/auth isolation, approved
provider inventory, actual source lineage, real readback and operation
budgets/checkpointing remain required.

## Exact route and namespace integration

The inner `wireStaticRelease` remains inside precisely the existing
`withOriginPolicy`, `withRateLimits`, `withBoundedBody` chain. It only
intercepts exact static release/status paths when explicitly enabled, then
uses the signed static dispatcher. The old `/release`, `/release/status`,
inventory, OAuth/MCP provider, and outer community/asset catalogue routes
retain their prior handlers. No auth or rate/body exception is introduced.

The future dispatcher uses `GAME_REGISTRY.getByName('games')` and awaits
explicit named asynchronous RPCs. The existing constructor is **unchanged**:
static tables are isolated from legacy/stateful tables and lazily created
only by explicit, internal trusted operator registration, after the hard
runtime and valid policy/private bucket/App gate. Routine read, status,
claim or history RPC cannot initialize absent static schema; a partially
present schema fails closed and requires reviewed reconciliation. The
existing registry checks exact new static template/owner/repo and stateful/
legacy collision exclusion before registering. No MCP tool or public
registration endpoint exposes these RPCs; no catalogue row changes. The
future operator action still must separately verify creation provenance and
actual provider/DNS/route inventory.

The wiring uses the existing per-repository GitHub App **read** broker,
verifies complete App config before calling it and never uses broad
legacy fallback credentials. The existing phase5 dispatcher performs
actual signed static invocation and authenticated current-source/build/
artifact metadata before acquiring or calling a trusted runtime. Its
completion check still requires the exact durable receipt and independent
live observation after the runner. No actual provider/runner is installed.

Synthetic tests exercise actual GameRegistry class with all flags/config/
R2-looking dependencies while the runtime remains uninstalled, confirming
no static SQL, no provider calls, 503 for enabled-but-incomplete requests
and unchanged legacy fallback; a separate synthetic internal runtime tests
explicit schema initialization, exact existing games namespace async RPC,
App scope, signed read-only status and fail-closed invalid/overlapping
config. This is not evidence of a live publish.
