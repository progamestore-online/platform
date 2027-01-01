# Per-game trusted release recovery maintenance

The global `TRUSTED_PUBLISHER_ENABLED=false` emergency stop remains supported.
An operator may instead set `TRUSTED_PUBLISHER_RECOVERY_GAME_ID` to the exact
registered game slug, keeping the global publisher enabled. All normal release
and release-status requests for that game fail closed; other registered games
continue through their ordinary authenticated publisher path. The Durable Object
independently checks this same scope before acquiring a lease, checking a fence,
recording a version checkpoint, or reconciling a normal release. Provider writes
also check the live fence immediately before each asset session/bucket upload,
version upload and activation, on first releases as well as updates.

An explicitly empty or malformed scope is invalid and denies normal publisher
admission rather than silently reopening it. Remove the binding entirely to
clear the hold. Expiry or withdrawal of a particular recovery policy never clears
the separately configured scope. The owner-only recovery tool permits the global
stop or this exact matching scope, and binds the scope to the confirmation
digest. The existing reviewed operator recovery policy, terminal failed run,
disabled repository gate, fresh evidence, exact baseline and complete provider
history, immutable prior receipt when applicable, and atomic owner CAS remain
mandatory. No actual provider write is done by abandonment.

## Operation

1. First verify the scoped-maintenance-capable Worker and registry code are active
   at 100%. Do not use mixed traffic or an old code version. Verify the target
   repository gate is false, no active same-game workflow exists, and there is no
   live lease or pending version intent. Use the emergency global stop instead
   if deployment/config convergence cannot be verified.
2. Set the scope and the exact existing reviewed recovery policy in operator
   configuration, keep global enabled, and independently read back the active
   config. Scope remains held while refreshing an expired policy or gate
   attestation. Only readonly inspection of the exact game and successful
   fresh confirmation may abandon the verified unpublished attempt.
3. After exact abandonment receipt and independent registry/provider readback,
   remove the scoped hold and recovery policy using verified operator config.
   Only then enable the target repository gate and let a new reviewed source
   invoke the normal publisher. Do not replay the abandoned source.

A provider request already in transit at the moment of maintenance cannot be
atomically cancelled across Cloudflare and the Durable Object. This is why the
existing recovery preconditions are retained: an admitted live lease or pending
intent blocks recovery; provider history and public proof must match twice before
an exact CAS. A new provider write is not authorized after its next fence check.
When traffic was actually changed, do not abandon or mint a receipt; the normal
checkpoint/readback reconciliation remains necessary. The final receipt write
for an already-activated exact version is not prevented by the maintenance
scope, so an authentic activation is not misreported as unpublished. This
contract does not modify existing Worker target resources, receipts, source
assets, deployment variables, or provider credentials on its own.
