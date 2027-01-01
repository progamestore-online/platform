# Changelog

## Unreleased

- Planned SDK minor release and MCP tool addition: `communityPostUrl`, `SUPPORTED_COMMUNITY_SOURCES`, public lookup, related feed, `getCreatorPosts`, and `community_get_creator_posts`. Storefront cards use exact source anchors. This entry does not indicate deployment or SDK publication.
- Community readers expose only verified source-route shapes for Canvas Club and Influenca, including the legacy Canvas Club drawing query (#47).
- Added a supported-source list and SDK/MCP access to related public posts by game and source ID. Route validation is not an eligibility or withdrawal check.
- Added `getCreatorPosts` and `community_get_creator_posts` for exact public display-name matches in the newest source page. Display names are not unique creator identities; creator-ID lookup remains unavailable. Meme Garden shared publication remains subject to #46.
- Synthetic storefront tests check Canvas Club and Influenca anchors at 320 and 390 pixels; they do not establish source-app history or audience eligibility.
