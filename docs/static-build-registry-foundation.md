# Dormant static build, release and registry fence (phase 4)

This phase adds source renderers and a separately typed static registry
adapter. **Nothing is installed or wired**: no repository creation, live
workflow, MCP endpoint, Cloudflare route or wildcard DNS, bucket/binding,
public origin, provider credential, existing game migration or subscription
change. The stateful Worker and multipart paths remain unchanged.

## New static starter and reviewed build

`renderStaticCreationDraft(gameId,name,publisherPin)` renders a small
dependency-free browser-only starter, frozen pnpm lock, build/test scripts,
versioned web manifest and static build/release caller workflow strings.
It refuses reserved/existing direct host names and non-commit publisher
pins. It does not create a repository or alter the existing stateful
scaffold. The reusable platform workflow is separately returned by
`renderStaticReusablePublisherDraft()`; it is not an installed workflow.

The future reviewed build blob has a contents-read-only push/main game job,
pinned actions, no checkout-persisted credentials, frozen install and exact
Build, Test, Upload raw static assets steps. Build/test use
`PGS_STATIC_BASE=/_pgs/r/<full-sha>/`. A **distinct fresh hosted runner**,
`Verify and package static game`, depends on the completed build. It has
only ephemeral repository Actions-read authorization for the raw artifact;
no checkout, game script execution, OIDC, deployment secret or repository
credential is carried into packaging. The trusted embedded downloader
authenticates the exact raw artifact name/run/repo/source/ID/digest/size,
allows one audited HTTPS artifact-storage redirect with no credential
forwarding, and verifies exact bytes. The embedded safe raw extractor
rejects traversal, unsupported entries, symlinks, duplicates and expansion
bombs. The packaging script runs in Python isolated mode on the fresh
runner over those raw assets, emits the exact marker/profile/proof including
raw artifact ID and digest, and smoke-checks before the pinned final upload.
The package job's three exact successful steps and game build job are
required by phase3; a combined contaminated single job is not accepted.

Phase3 separately authenticates and downloads both actual GitHub artifacts,
checks the entire raw inventory and every non-generated final byte against
the raw archive. The build's sample compressed size check is not a
substitute for those independent checks. Raw and final caps retain the
existing static 4 MiB archive / 12 MiB expanded / 5 MiB file limits. No
expanded bundle map is retained in the publication accessor.

The starter has one stable HTML shell and a manifest linked through the
exact revision base. Its PWA `id`, `start_url` and `scope` are '/' for
stable app navigation; manifest/icons/runtime assets are generation
pinned and independently served under `/_pgs/r/<sha>/`. No service worker
is registered or supplied by the starter. Initial packaging rejects
ordinary explicit service-worker registration, and the existing host never
sets Service-Worker-Allowed: a script at a generation path cannot claim the
whole hostname. This is intentionally not an offline PWA migration or a
claim that regex can prove arbitrary JavaScript behavior.

Packaging checks HTML resource attributes, pinned scripts/links, simple
CSS URLs, manifest URL rules and required files; it rejects inline
scripts/markup event handlers, base/embed/frame/form/refresh elements,
and non-generation or external runtime resource references. The audited
job performs a local Chrome startup smoke on a loopback server mimicking
stable-root and versioned-only serving with restrictive CSP. This
exercises actually requested startup paths; it is not whole-program
analysis or proof of every interaction. Each game must test its
interactive paths, dynamic imports/fetches, media, service workers and PWA
behavior. The production static host still fails closed on unpinned asset
paths and external connects, and public live readback is a separate gate.

## Release draft (not enabled)

The caller observes only successful completed main push static build,
uses an exact reusable platform commit, and never inherits secrets.
The reusable draft has actions-read and id-token-write only, never checks
out/executes game content, verifies the authenticated predecessor artifact
name/run/repo/source/ID/digest and exact workflow path, and requests the
distinct static OIDC audience. The token is masked; no bearer or arbitrary
server response is printed. The draft fixed future endpoints
`/static-release/status`, `/static-release` do not exist yet. Status must
bind the exact requested identity before a release request; a success
must carry an exact static receipt (not a stateful Worker receipt).
Uncertain/failed responses stop rather than blindly retry. No real
network request is executed by the renderer or tests.

Before installing workflows, review their actual GitHub blobs/pins and
runtime assumptions for the selected eligible static template. Do not
authorize direct execution from arbitrary source or use a game repo's
deployment credential.

## Narrow static registry and receipt adapter

`createStaticFenceAdapter` is a separate typed internal adapter, not a
production DB schema or lease acquisition route. The existing stateful
`trusted_releases` table and Cloudflare deployment/version receipt cannot
be reused. The future registry must independently register STATIC only
and create a durable exact attempt/fence using authenticated invocation,
owner/repo, reviewed registration digest, current source/lineage, exact
artifact and previous receipt/pointer. The adapter:
- re-reads the exact record and live lease, owner/repo, registration
  hash, signed releasing run/SHA and predecessor build/artifact identity;
- checks durable activation history, including pruned generations, prior
  receipt and exact pointer digest/ETag, current source/lineage, and
  stale record changes across asynchronous checks;
- binds that exact verified phase3 admission into the phase2 fence
  callback, rechecking identity before any immutable write or pointer CAS;
- accepts only phase2 verified evidence, independently recomputes the
  manifest/pointer/proof expectations and requires independent current
  observation of stable and generation index hashes, exact full source,
  proof hash and private pointer digest/ETag;
- rechecks the same fence and calls an exact receipt CAS. A future store
  MUST atomically commit receipt and append immutable activation history
  against the exact record/lease/prior receipt, never retry with a
  changed expectation, never allow a pruned revision to reactivate.

The context's independently verified source and live-readback operations,
transactional backend, receipt reconciliation and registration issuance
are mandatory future trusted implementations, not fake auth or live
readback. Phase2 evidence remains a point-in-time storage observation.
No successful receipt from uncertainty, stale fence, missing live proof,
or CAS conflict. Source checks, large operation budgets, private bucket
rules and safe public origin/auth isolation remain separate deployment
gates. No additional subscription or resource creation is authorized.
