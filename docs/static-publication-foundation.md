# Dormant static publication storage phase

The standalone `workers/mcp/src/static-publication.ts` implements the private
R2 storage transition for the existing static host contract. It is not imported
by the MCP Worker and is **not** admission, public hosting, a release endpoint,
a receipt ledger, a Cloudflare provisioning mechanism, or an authorization
interface. No live configuration or bucket is created by this phase.

## Future platform-owned caller

Only after the trusted platform verifies a registered game is eligible for
STATIC hosting, its current owner and numeric GitHub repository identity,
current exact source SHA, successful reviewed build/run/artifact and exact
artifact digest, it may construct the internal `VerifiedStaticPublication`.
The trusted builder/artifact adapter must independently validate an entire
bundle (no worker modules or bindings; no unreviewed assets), its proof and
source marker, and use revision-scoped URLs as required by the host. Neither
the schema nor the typed argument authenticates those facts. The accessor must
enforce the reviewed per-file byte size before allocation; this phase admits
only its existing bounded static manifest (500 files max, 5 MiB/file, 12 MiB
expanded total), checks size and hash again, and holds at most a single
bounded file plus its readback. It does not accept an archive, remote URL,
or per-game credentials. A larger-media artifact adapter must not silently
change those static limits.

The eventual caller must hold a durable per-game release/ownership fence from
admission to receipt, independently pin the exact previous pointer snapshot
and prior release receipt, and reverify current ownership/repository/build and
source on each admission callback. It must reject rollbacks including previously
activated revisions no longer retained (requires trusted durable release
history), and must not reconstruct an expected previous state from a request.
The new function rejects duplicate/retained revision activation directly; it
cannot distinguish a formerly active pruned revision from an orphan staged
release without that future trusted history. The callback alone does not prove
authorization and R2 CAS does not atomically fence GitHub or registry state.

## Storage steps

1. Validate identities, source marker and proof hash; compare the exact current
   pointer + ETag + digest against the caller's independently pinned snapshot
   (or absence). A matching planned pointer is accepted only for the same
   authorized recovery attempt. Check the identity and exact byte digest of
   each previous active/retained manifest and its source marker.
2. For each reviewed asset, verify its size and bytes against the manifest
   before create-only PUT (`If-None-Match: *` / R2 conditional). Independently
   read and check the provider SHA-256, byte size and SHA-256 of actual bytes.
   Identical preexisting immutable content permits safe retry; missing,
   mismatched or corrupted objects abort. Create the manifest in the same
   manner once all assets have verified. No overwrite, enumeration or deletion.
3. Derive retention only from the exact previously active pointer (active
   then retained, at most four). Recheck the admission fence and prior
   pointer before conditional activation by exact previous ETag
   (`If-Match`) or absence. Never retry with another precondition.
4. Independently read back the exact planned pointer and recheck admission,
   then read back the pointer again before returning evidence. A known
   conditional loser is a conflict; an uncertain write/read is not a receipt.
   A lost response can reconcile only the same exact authorized transition.
   Evidence is a point-in-time storage observation; a future trusted caller
   must also verify live HTTP entry points, store a fenced receipt, and
   reconcile uncertain outcomes without releasing the fence prematurely.

No public routes, hosting mode, bucket bindings, credentials, authentication
configuration or stateful game migration are changed. The fake bucket tests
model conditional writes and calculate actual provider SHA-256 from bytes;
they do not verify real-provider credentials, R2 semantics, runtime limits,
or costs. Before wiring, independently verify the selected Cloudflare plan's
operation/subrequest and CPU limits and existing billing allowance. The full
500-file worst case may require durable bounded staging work/checkpoints and
a single final CAS, not one unbounded Worker invocation. Approval of this
dormant module does not authorize a subscription, paid upgrade, or live route.
