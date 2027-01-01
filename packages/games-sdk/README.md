# @progamestore/games

Shared React UI and hooks for ProGameStore games.

Version 0.2.3 includes GameShell safe-area layout improvements (#38) and the installed-PWA status bar (#41).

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
