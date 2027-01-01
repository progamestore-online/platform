# Meme Garden Community status

No shared Meme Garden publication or public detail API is available yet. The
existing Community API is a general text feed; its bearer writer must not be
shipped in a browser. The generic Meme Garden POST path is blocked in source.

Community readers requesting `audience=child` receive an empty feed and an
unavailable detail response until a trusted record-specific approval and
withdrawal source is wired. The normal public feed is not a child suitability
signal. Child-mode clients must explicitly request this mode and must not fall
back to the normal public feed when it is empty or unavailable.

The SDK contains a prototype `MemeRecipe` and `resolveMemeRecipe` validator.
The validator takes a trusted manifest supplied by its caller, resolves captions
from it, and rejects unknown fields and identifiers. The only manifest used in
tests is synthetic. This is not an approved production manifest or a complete
publication contract: compatibility between group, member and art, trusted
manifest distribution, and renderer metadata remain to be defined and reviewed.

`MemeCommunityPrototype` is an isolated volatile in-memory prototype, not an
HTTP endpoint or MCP tool. It accepts an injected resolver and eligibility gate.
In synthetic tests it computes a deterministic recipe ID, returns a random
removal capability on creation, hides that capability from reads, rechecks the
gate on reads, and retains a process-local tombstone on removal. A retry must
present the original capability; otherwise a duplicate is rejected, so another
caller cannot obtain the creator's removal capability. Process restarts erase
all posts and tombstones. These properties do not provide durable idempotence.

Before downstream issue #6 can rely on shared posts, the platform still needs an
approved manifest and privacy/child-audience gate; a trusted ingress without a
browser bearer secret; durable, bounded, rate-controlled storage; explicit
idempotency and opaque per-post removal; eligibility rechecks on public reads;
and a public detail/preview renderer and SDK reader. No existing local drafts
should be uploaded automatically. The registry's current publication state is
not evidence of child-audience approval.
