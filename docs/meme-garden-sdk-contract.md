# Meme Garden SDK contract status

Downstream Meme Garden #6 cannot yet use a public meme detail, creation, or
removal API: none has been implemented or enabled. The existing Community feed
continues to expose its general post contract. Its author and text fields are
not a curated meme recipe.

The SDK's `MemeRecipe` prototype contains `version`, `topicId`, `patternId`,
`slots`, `artId`, `animationId`, and `characterId`. `resolveMemeRecipe` accepts
that recipe and a trusted manifest, rejects unknown fields or IDs, and resolves
a caption from the manifest. The synthetic test manifest contains the `pets`
topic; `greeting`, `welcome`, and `hello` patterns; an `animal` slot with
`cat`, `dog`, and `bird` choices; `cat`, `dog`, and `bird` art; `bounce`,
`zoom`, and `wave` animation; and `avatar`, `robot`, and `star` characters.
These are test fixtures, not production approvals. The prototype does not yet
enforce compatibility among all selections.

No `MemePostDetail`, scheduled publication, 24-hour deduplication, or removal
token semantics are verified. A future removal capability must be delivered
only to its creator over an authorized path and must never appear in a public
detail or list response. Approval of public child-audience use, a reviewed
manifest, trusted ingress, storage, read-time eligibility, abuse controls, and
cross-device rendering remain prerequisites. See `meme-garden-contract.md`.
