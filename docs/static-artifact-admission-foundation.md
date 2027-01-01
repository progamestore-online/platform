# Dormant STATIC-only admission profile (phase 3)

This is a separate internal admission path for the existing private static R2
publication module. It is **not** imported by MCP's live publisher, a public
endpoint, a workflow deployment or a provider operation. No registration,
credential, bucket, route, DNS, public origin, new subscription, or game
migration is created. Existing stateful and multipart publishers are unchanged.

## Future platform registration

The operator must explicitly review/register `pgs-static-v1` for an eligible
new static game, with current registered owner, numeric repository and GitHub
organization IDs, navigation mode, exact immutable reusable publisher workflow
commit, exact build and release caller file blob SHAs, and job name. Direct/
stateful/unknown/reserved game registrations are not supported. The current
multipart pipeline explicitly requires a main module and **cannot** be
converted by ignoring its modules.

This profile deliberately has its own reserved future protocol names:

- OIDC audience `https://mcp.progamestore.online/static-release`
- Reusable signed/pinned workflow
  `progamestore-online/platform/.github/workflows/pgs-static-publisher.yml@<sha>`
- Per-game caller `.github/workflows/pgs-static-release.yml` (workflow_run,
  immutable identity mode)
- Per-game reviewed build `.github/workflows/pgs-static-build.yml` (push),
  with exact successful Build, Test, Upload raw static assets steps in the
  game build job, and Verify and download raw static artifact, Package static
  assets, Upload static artifact steps in distinct fresh job
  `Verify and package static game`. Artifacts `pgs-<gameId>-raw-static` and
  `pgs-<gameId>-static` are independently authenticated.

These names are not live endpoints or installed workflows. The future trusted
static scaffolder/release orchestration must create and review them before
admission can be configured. Legacy stateful signing/registration cannot be
reused. The immutable OIDC subject, fixed trusted issuer and algorithm, exact
repo/owner identities, exact reusable workflow pin, releasing run metadata,
and independently read release workflow blob are checked. The predecessor
build workflow blob at current main, both distinct successful named jobs and steps, artifact
run/repository/ID/digest and archive size/bytes are separately verified. The
platform-owned broker must supply the existing per-repository **read-only**
GitHub App token; the caller never sends credentials or chooses artifact blob
destinations. No deployment credential is involved.

A separate future trusted registry adapter must return only exact current
STATIC eligibility and owner/repo identity, not a game-supplied profile.
The release-fence adapter must independently hold and recheck the same
durable per-game identity/attempt, current registration, current source and
lineage, no prior activation rollback, and exact pinned previous pointer/
receipt. The module checks current registered identity and authenticated
GitHub main again after artifact proof preparation, but cannot atomically
fence GitHub and the registry. Existing phase2 requires this fence throughout
activation and durable receipt/reconciliation; that wiring remains undone.

## Static artifact contract

The already authenticated ZIP must be <=4 MiB compressed, <=12 MiB total
expanded, <=5 MiB per file, <=500 files. Its only entries are valid
`assets/<static-path>` files accepted by the existing static host allowlist.
Any Worker module, non-assets path, unsupported type, encrypted/symlink
entry, extra unindexed local bytes, duplicate/overlapping entry, mismatched
descriptor or unsupported ZIP encoding rejects the **whole** archive. A
browser JavaScript asset is not a server module. There is no silent module
filter, no new media extension, and no change to multipart limits.

It must contain nonempty `assets/index.html`, exact
`assets/pgs-build-id.txt` = full source SHA + newline, and
`assets/pgs-release-proof.json` (max 256 KiB). The proof's exact shape is:

```json
{
  "profile": "pgs-static-v1",
  "source_sha": "<40-char source SHA>",
  "revision_base": "/_pgs/r/<40-char source SHA>/",
  "raw_artifact_id": 123,
  "raw_artifact_digest": "sha256:<64-char SHA256>",
  "sha256": {
    "assets/index.html": "<64-char SHA256>",
    "assets/pgs-build-id.txt": "<64-char SHA256>",
    "assets/app.js": "<64-char SHA256>"
  }
}
```

Every actual entry other than the proof itself must occur once in that
inventory with matching SHA-256; no extras. The exact raw predecessor archive ID/digest in this proof is independently
authenticated again against the same run/repository/source. Its safe bounded
raw paths, inventory and individual bytes must match all final assets other
than the generated marker and proof; a different raw/final artifact is
required and neither archive may contain Worker modules. The proof hash is computed from
its actual authenticated archive bytes for publication evidence. The index
must contain the exact revision base. This is a packaging smoke test, **not**
a semantic HTML/JS/CSS URL analyzer: the audited static builder must validate
all emitted runtime asset/service-worker URLs pin to their generation and
test the actual stable host entry points. The existing host policy enforces
CSP/connect isolation and denies unpinned nonstable asset paths; no new auth
or public origin is enabled.

Admission retains only the bounded final compressed archive, index and hash
descriptors, never an expanded bundle map. It independently decompresses
and hashes one file at a time; the returned accessor accepts only an exact
reviewed path/size/digest and rechecks the file. Returned admission and
identity are frozen. Future trusted caller passes the prepared admission
and accessor into phase2 under the same authenticated durable fence and
exact prior pointer expectation. The synthetic integration test exercises
that chain including CAS and stable host response without real provider or
game data. Real build workflow, operation budgets, private provider binding,
live readback, durable receipt and safe route/auth enablement remain
separate mandatory gates. No paid upgrade or new subscription is authorized.
