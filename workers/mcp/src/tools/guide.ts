import { sdkReference } from './sdk-generated.js';

export const platformGuide = `Build a ProGameStore game

1. Call whoami to check your identity and creation permission, then list_templates and select a template.
2. Call create_game with dry_run to inspect the plan; call again with confirm to start. Poll creation_status for progress and the first release.
3. Use list_files, read_file and search_files to inspect the game. Use write_files to commit changes together; preview delete_file with dry_run before confirming. Changes to main trigger the game repository release.
4. Check deploy_status for the latest commit, release and live address. When the latest release is live, the owner can preview publish_game and confirm it. The store does not list the game yet.
5. Use game_info, list_games and mcp_audit_log to inspect games and your writes.
6. For games with public/creator-venues.json, use venue_asset_guide, then publish_venue_asset with dry_run and the returned manifest SHA. Only the game owner can append a validated revision. Verify the exact game release before calling it live.
7. For an exact operator-registered unpublished release recovery only, its owner may read get_trusted_release_recovery. It never mutates state. Only an exact READY_FOR_CONFIRMATION result following independently verified baseline and terminal failed-run evidence may be presented for owner approval. With explicit approval to that confirmation digest, abandon_unpublished_release can atomically abandon only that verified unpublished attempt while the publisher is disabled; it cannot deploy, delete assets, reset arbitrary games, or retry the failed source. Any unverified evidence or stale confirmation keeps the fence locked.
8. Shared asset catalogue pilot is disabled until reviewed activation. When enabled, shared_assets_list/shared_asset_get read immutable public assets. Only the verified allowlisted Venue Studio owner may use shared_asset_my_list and prepare/confirm publication or retirement. First preparation reserves a server ID for five minutes (private metadata only); explicit confirmation must use the exact candidate and digest. Original declarative geometry only. Existing game-local venue tools are unchanged.
9. An operator-pinned existing legacy game may be adopted only by its exact verified owner. get_legacy_adoption is read-only; confirm_legacy_adoption requires the fresh observed_at and matching confirmation digest with explicit confirmation after the repository, owner proof and current provider baseline have been verified. It changes only ownership and canonical existing-game registry metadata, never creates a repository or Worker, modifies game data, publishes the catalogue, or deploys.

Player identity: every game hides who its players are. Never show, send to another player, save in a shared record or post to Community the name, picture, email or account id from a player's sign-in. Give each player a made-up name, chosen at random and not built from their account, and a random public id. Show no photos. A player may see their own sign-in name on their own screen only.

Rooms: each game Worker serves its static site and owns its room Durable Objects. Use the SDK useRooms hook to create a room and connect by room ID. The game's server defines and validates the message protocol and authoritative state. The hook drops sends when disconnected; handle connection status and reconnection in the game. Consult sdk_reference for the current API.`;
export { sdkReference };
