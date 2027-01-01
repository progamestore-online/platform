# Dormant static registry and dispatch candidate (phase 5)

The isolated static path now has a real SQLite implementation of its prior
fence interface and an exact-path dispatcher with a signed preflight. Phase 6 adds explicitly disabled-by-default entrypoint/internal RPC wiring;
there is still no installed trusted runtime and no static migration,
route, DNS, public origin, auth change, provider credential, bucket, new
subscription, game data, or actual workflow installation is performed.

## Static durable ledger

`StaticRegistryLedger` uses the existing SQLite storage interface and
synchronous transactions. It is constructed only by a future explicit
trusted static caller; if disabled, it initializes no tables and does no
lookup/write. It creates three private tables on enabled construction:
`static_publish_registrations`, `static_publish_attempts` and immutable
`static_publish_history`. These are not the existing stateful release
tables. Reconstruct the adapter only after an explicitly enabled, reviewed
configuration; enabling a previously disabled object cannot migrate through
a read.

The internal register method requires exact independently reviewed static
configuration, no stateful configuration conflict, no reserved host, an
existing completed `template-static` creation with every creation step
done/already, exact numeric repository and matching existing owner/game,
and state ready (never adopts an already public game). Existing stateful
release rows or legacy adoptions exclude eligibility. This is an **internal**
future operator step, not an MCP tool, external endpoint or owner mutation.
The future creation path must independently verify actual static-only
scaffold, repository and complete provider/DNS/route collision inventory.
The static template identifier is new and not added to live creation.
Registration pins the exact canonical policy JSON + SHA256, creation
identity and slug. Every later read/transition checks current operator
policy, owner, creation, repo and stateful conflict again. External
catalogue publication before the first static receipt fails closed.

Claim takes an already independently authenticated workflow/run/build/source/
prior identity, validates the exact registration/hash and prior pointer/
receipt/history and transactionally creates one 5-minute lease or compares
the exact prior deployed row. Concurrent claims cannot acquire twice.
Expired or uncertain attempts remain recovery required; no renewal,
automatic expiry retry, rollback, history deletion or re-registration.
No arbitrary previously activated SHA can be reused even after it ages out
of the host's four retained revisions. The active fence includes registration
hash, owner/repo, source, build run/artifact/digest, signed releasing run/SHA,
exact prior pointer/receipt and monotonically increasing revision.

The existing phase4 fence adapter uses this ledger as its actual backend.
After **independent live observation** and exact recomputed evidence, the
receipt transaction checks the entire current attempt/lease and prior
receipt, inserts immutable activation history and CASes the same row to
DEPLOYED. A failed CAS throws and rolls back history atomically; no partial
receipt or stale attempt commits. The backend returns a deployed **candidate**
only; no completion is announced without live readback. The ledger never
updates `games.state`, stateful provider receipts, or catalogue rows.

## Dispatch integration contract

`dispatchStaticRelease` is a future inner handler within the existing
origin/rate/body wrappers. Phase 6 wires this exact inner handler under the existing wrappers, but the
trusted runtime remains uninstalled; see static-wiring-foundation.md. No
Wrangler config or auth change. When disabled, **every** request,
including future static paths, is delegated to the original fallback with
the original Request untouched. When enabled, only exact
`/static-release` and `/static-release/status` can be intercepted.
All other existing paths (stateful releases, OAuth, MCP, community,
inventory, unknown/nested paths) are still fallback. Missing required trusted
services or read-only mode fails closed. No anonymous static publisher,
wildcard or route policy change.

The handler requires the exact MCP HTTPS origin, POST, bounded strict
JSON request and bearer. Actual GitHub RS256 OIDC invocation verification
uses the separate static audience, exact immutable subject, org/repository
IDs and reviewed reusable workflow pin. Independent read-scoped GitHub
App broker reads current main, releasing run, exact caller/build blobs,
successful distinct build and packaging jobs, completed predecessor run,
and matching artifact name/ID/digest/repository/run/source. No credentials
forwarded to an untrusted destination and no arbitrary external text logs.
Phase3 repeats full authenticated archive/raw validation under the claim.
A prior source must be an authenticated ancestor (compare base/merge-base,
ahead and no behind); no force-push rollback.

A trusted provider/origin read-only adapter remains mandatory. It must
independently confirm the approved static origin and absence of colliding
direct resources, observe private active pointer bytes/checksum/ETag, and
read actual stable and generation index/marker/proof on the exact live
origin (no redirect or cached proof). The dispatcher compares this typed
observation against the durable receipt and exact pointer hash. A boolean
or user-supplied assertion cannot authenticate a game. The status path
never claims or writes; CREATED/READY_FOR_UPDATE are bound to the exact
requested run/artifact/source and only after prior identity readback.
COMPLETED requires a matching durable receipt and independent exact live
readback; unknown or mismatched receipt is not success.

On a release call, recheck current main and approved origin before exact
claim. The future trusted `runAcquired` runner must use the same immutable
identity and ledger, phase3 signed artifact admission, phase2 conditional
publication, and phase4 fence/receipt. The dispatcher does not trust any
callback success or returned receipt: it independently reads durable
status and live evidence again. If no exact receipt is present or work
throws, mark only the same attempt recovery required; never blindly retry.
A committed candidate whose live observation subsequently fails is not
reported completed. Status/readback can later reconcile it under reviewed
recovery logic. Existing auth policy and stateful provider dispatch are
unchanged; this is not yet the actual public static route.

The next integration must implement the real independently verified
origin/private-bucket/live-readback adapter, budget bounded staging
across runtime invocations, acquire trusted operator registration under
actual current ownership and repo provenance, and bind the runner into
the existing wrapped dispatcher explicitly. No new subscription is
necessary for this code phase; no provider operation or public traffic
activation is authorized by the dormant implementation.
