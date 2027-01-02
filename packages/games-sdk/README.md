# @progamestore/games

Shared React UI and hooks for ProGameStore games.

Version 0.3.0 adds the PGS Music Library (`listMusicClips`, `musicClipUrl`, `useMusic`). Version 0.2.3 includes GameShell safe-area layout improvements (#38) and the installed-PWA status bar (#41).

```sh
npm install @progamestore/games react@^19
npm install -D @types/react@^19 # TypeScript projects
```

## Game layout

```tsx
import { GameAuth, GameShell, GameTopbar } from '@progamestore/games';

export function App() {
  return (
    <GameShell topbar={<GameTopbar title="My game" score={42} actions={<GameAuth />} />}>
      <p>Play here</p>
    </GameShell>
  );
}
```

`GameShell` fills the viewport and provides sound state. `GameTopbar` also accepts `stats`, `rules`, `onPlayPause`, `paused` and `onRestart`. `GameButton` provides `primary`, `secondary` and `ghost` variants and `sm`, `md` and `lg` sizes.

## Two-player rooms

`useRooms({ gameId, roomId, baseUrl, onMessage, onStatusChange })` connects to a game's room Worker; `roomId: null` leaves it idle, and `baseUrl` defaults to the current origin. `create()` returns a room ID; set `roomId` to connect. `send(message)` sends a JSON message with a `type` string and drops it if the socket is not open. The game defines the message protocol and server-side rules. The hook returns `status`, `send`, and `create`.

A dropped connection retries up to eight times with exponential backoff and jitter, capped at 30 seconds; coming online or returning to a visible page can trigger a pending retry sooner. The hook also returns `reconnecting`, `reconnectAttempt`, and `retry()` for a manual retry. A successful connection resets the attempt count. This behavior is included in version 0.2.3.

Reconnecting the socket alone does not restore a player's seat. The game's room must recognize a returning player, reserve and restore their seat, and send current state; the client must retain and present the seat credential according to that game's protocol. See the public [chess](https://github.com/progamestore-online/chess), [checkers](https://github.com/progamestore-online/checkers), and [pong](https://github.com/progamestore-online/pong) repositories for examples.

## Sign-in, sound and scores

`GameAuth` is a sign-in/avatar control for the topbar's `actions` slot. `useAuth()` returns `user`, `loading`, `signIn`, and `signOut`; `User` has `id`, `name`, and `avatar`.

Inside `GameShell`, `useSound()` returns `muted` and `toggle`; sound starts muted. `useGameSounds()` returns `playMove`, `playScore`, `playError`, `playGameOver`, `playLevelUp`, `playDrop`, `playClear`, and `playTick`, which respect mute state. Call these hooks in a child of `GameShell`.

`useLeaderboard(gameId)` returns `topScores`, `recentScores`, `loading`, `refresh`, and `submitScore(score)`, which resolves to `{ ok, rank? }`. Pass the first three to `Leaderboard`. A `LeaderboardEntry` contains `player_name`, `score`, `created_at`, and optional `user_id` and `avatar_url`.

The package also exports the component prop types `GameShellProps`, `GameTopbarProps`, `GameTopbarStat`, `GameButtonProps`, `GameButtonSize`, `GameButtonVariant`, and `LeaderboardProps`, plus `RoomMessage`, `RoomStatus`, `UseRoomsOptions`, and `UseRoomsResult` for room protocols.

### Installed-app status bar

`GameShell` displays the game name and current host in installed PWAs. Pass `gameName="My Game"` (otherwise the document title is used); `statusBar={false}` opts out. In browser tabs and touch landscape it is hidden. The footer owns the bottom safe area while visible; otherwise the shell retains its usual inset. Games using `handlesBottomInset` keep control by default. Opting in with `statusBar` requires the game to avoid adding its own inset while the footer is visible.

## Shared asset catalogue (disabled-by-default pilot)

The read-only SDK client is a prospective integration for the owner-reviewed PGS shared asset catalogue. It does not publish assets or enable the platform pilot. After the game and platform are explicitly admitted, use the fixed public catalogue endpoint via the typed client:

```ts
import { createSharedAssetCatalogueClient, sharedAssetPin } from '@progamestore/games';

// Default: false. Set only through a reviewed game release configuration.
const catalogue = createSharedAssetCatalogueClient({ enabled: reviewedCatalogueEnabled });
const page = await catalogue.list({ type: 'vehicle' });
if (page.status === 'ok') {
  const summary = page.value.assets[0];
  const pin = sharedAssetPin(summary);
  if (pin) {
    // Store this pin with the game's own local placement rather than a copy
    // of the model or a mutable "latest" reference.
    const result = await catalogue.get(pin);
    if (result.status === 'ok' || result.status === 'cached') {
      renderValidatedGeometry(result.value.manifest.content);
    } else {
      renderExistingGameLocalAsset();
    }
  }
}
```

The client reads only `https://mcp.progamestore.online/v1/assets`, without cookies, authorization, an arbitrary endpoint override, or a redirect. It requires an exact asset ID, revision and recomputed SHA-256 manifest digest, validates the complete v1 public geometry, and rejects private owner identifiers, unsupported content and excessive responses. The only offline fallback is the same previously verified pin on a transient transport/server failure, in a 12-entry / 2 MiB in-memory cache for at most 24 hours. Explicit missing/disabled or forbidden responses and integrity failures invalidate the client cache and outstanding reads, so no other cached pin masks a possible policy change. `clearCache()` prevents even an existing in-flight read from repopulating an abandoned cache. Retired assets are excluded from discovery, but their immutable exact published revisions remain readable when allowed by the platform.

The game controls local placement, animation, physics, entitlement and rendering. Keep the `SharedAssetPin` exactly as published; never auto-upgrade saved looks, posts or placed objects to a newer revision. Existing game-local assets and private authoring drafts remain unchanged. See [the platform pilot contract](../../docs/shared-asset-consumer-pilot.md) for the server-only Venue Studio authoring boundary and adoption requirements. No SDK publish method or client credential exists.

## Background music (PGS Music Library)

One licensed catalogue for every game; games store only a clip id, never audio.

```tsx
import { listMusicClips, useMusic } from '@progamestore/games';

const clips = await listMusicClips({ mood: 'k-pop' }); // licence + credit per clip

function Player() {
  const music = useMusic(); // inside GameShell; muted by default
  return <button onClick={() => { if (music.muted) music.toggle(); music.play(clips[0].id); }}>Play</button>;
}
```

`useMusic()` is built on `useSound()`, so the platform mute toggle stops playback
(AUDIO_MUTE_POLICY). Start playback from a user gesture; one clip loops at a time.
Surface each clip's `credit` in your credits view.

### Universal Community contract (experimental, not live)

The SDK exports an opt-in source registry, navigation helper and bounded snapshot reader.
A trusted integrator must provide exact source route validators, audience and kind
capabilities, immutable snapshots and a current per-record approval callback. The
callback must check source registration, explicit audience approval, withdrawal and
expiry on every read. Character references are public source-owned content objects,
not people or account identities. Unsupported or unapproved entries are excluded;
actions only link back to the source. Registry entries and approvals must never come
from untrusted posts. Cursor ordering assumes immutable timestamps and IDs; use the
same authoritative snapshot when paging. This helper does not merge server databases,
fetch records, publish content, or establish approval. The curated production manifest
is empty, its authority denies all records, and its write ingress is unavailable.
No universal endpoint, approved character adapters, or cross-app integration is live.
Legacy Community APIs remain separate and do not imply curated eligibility.
