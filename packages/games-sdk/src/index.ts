/**
 * @progamestore/games — shared React UI primitives for ProGameStore games.
 *
 * Why this exists:
 * - Games on the platform must be **brand-consistent** (no per-game custom
 *   topbars). The compliance suite enforces brand fonts and CSS tokens; the
 *   topbar is the next leak.
 * - Games must **fit the viewport** (no scrolling). GameShell hard-locks
 *   layout to the viewport and prevents overflow on the wrapper, so a game can't
 *   accidentally introduce vertical / horizontal scroll.
 *
 * What you get:
 *   <GameShell topbar={<GameTopbar score={42} />}>{your game}</GameShell>
 */

export {
  createSharedAssetCatalogueClient,
  SHARED_ASSET_ENDPOINT,
  type SharedAsset,
  type SharedAssetCatalogueClient,
  type SharedAssetCatalogueOptions,
  type SharedAssetContent,
  type SharedAssetFilter,
  type SharedAssetGeometry,
  type SharedAssetManifest,
  type SharedAssetPage,
  type SharedAssetPin,
  type SharedAssetRead,
  type SharedAssetSummary,
  type SharedAssetType,
  sharedAssetPin,
} from './assets.js';
export {
  type CommunityFilter,
  type CommunityPage,
  type CommunityPost,
  type CommunitySource,
  communityPostUrl,
  getCommunityPost,
  getCreatorPosts,
  getRelatedCommunityPosts,
  listCommunityPosts,
  SUPPORTED_COMMUNITY_SOURCES,
  subscribeToCommunity,
} from './community.js';
export { GameAuth } from './GameAuth.js';
export {
  GameButton,
  type GameButtonProps,
  type GameButtonSize,
  type GameButtonVariant,
} from './GameButton.js';
export { GameShell, type GameShellProps } from './GameShell.js';
export {
  GameTopbar,
  type GameTopbarProps,
  type GameTopbarStat,
} from './GameTopbar.js';
export { Leaderboard, type LeaderboardProps } from './Leaderboard.js';
export {
  type MemeManifest,
  type MemeRecipe,
  type ResolvedMemeRecipe,
  resolveMemeRecipe,
} from './meme-recipe.js';
export {
  listMusicClips,
  type MusicClip,
  type MusicFilter,
  musicClipUrl,
  type UseMusicResult,
  useMusic,
} from './music.js';
export { useSound } from './SoundContext.js';
export {
  type CommunityAudience,
  type CommunityCharacter,
  type CommunitySourceAdapter,
  communityCardLinks,
  createCommunityRegistry,
  listUniversalCommunity,
  type SourceAction,
  type UniversalCommunityPost,
  type UniversalFilter,
} from './universal-community.js';
export { type User, useAuth } from './useAuth.js';
export { useGameSounds } from './useGameSounds.js';
export {
  type LeaderboardEntry,
  useLeaderboard,
} from './useLeaderboard.js';
export {
  type RoomMessage,
  type RoomStatus,
  type UseRoomsOptions,
  type UseRoomsResult,
  useRooms,
} from './useRooms.js';
