# @progamestore/cli

`pgs` is the Pro Game Store CLI for signing in, scaffolding, checking and publishing games.

## Install

```sh
npm install -g @progamestore/cli
```

Requires Node.js 22 or later.

## Quick start

```sh
pgs login
pgs init my-game
cd my-game
pnpm install
pnpm dev
pgs check
pgs publish
```

`pgs init` clones a template, substitutes the game ID, and initializes a Git repository with an initial commit. The default template is `turn-based`; use `-t` or `--template` to select `realtime` or `3d-persistent` instead.

## Commands

All commands accept `-h, --help`; `pgs --version` prints the installed version.

| Command | Description |
| --- | --- |
| `pgs login` | Sign in with GitHub using device authorization. Credentials and the session are stored in `~/.pgs/config.json`. |
| `pgs logout` | Remove the local session and GitHub access token. |
| `pgs whoami` | Show the signed-in GitHub user. |
| `pgs init <game-id> [-t, --template <name>]` | Scaffold a game. Templates: `turn-based` (default), `realtime`, `3d-persistent`. |
| `pgs publish` | Run compliance checks and submit the game for provisioning of a repository, hosting and DNS. |
| `pgs logs <app-id> [--cf-project <name>]` | Tail Cloudflare Pages deployment logs using Wrangler; optionally override the project name. |
| `pgs doctor` | Run local health checks for sign-in, API reachability and tools. |
| `pgs check [--dir <path>] [--skip-vcqa]` | Run compliance and VibeCode QA checks. The directory defaults to the current directory; `--skip-vcqa` runs only compliance checks. |
| `pgs screencheck` | Check the manifest-declared viewport in portrait and landscape using a browser. |
| `pgs list` (alias `pgs ls`) | List published entries; `--json` outputs JSON and `-v, --verbose` shows recent commits. |

`pgs list` calls an endpoint that the live service does not yet answer ([#8](https://github.com/progamestore-online/platform/issues/8)).

## Publish options

`pgs publish` prompts for missing information unless `-y, --yes` is supplied.

| Option | Description |
| --- | --- |
| `--name <id>` | Game ID, used as the subdomain. |
| `--category <name>` | Category, using the exact label or its lowercase form. |
| `--type <kind>` | Type accepted by the command: `standalone` or `connected`. |
| `--oneliner <text>` | One-line storefront description. |
| `--demo <url>` | Optional demo URL. |
| `-y, --yes` | Fail instead of prompting for missing required fields. |
| `--skip-checks` | Skip the pre-publish compliance checks. |

## Screencheck options

`pgs screencheck` needs Playwright and Chromium installed in the target project. It builds the project unless told to skip the build.

| Option | Description |
| --- | --- |
| `--dir <path>` | Repository directory (default: current directory). |
| `--port <n>` | Local static-server port (default: 4571). |
| `--skip-build` | Use the existing `web/dist` build. |
| `--screenshots` | Save PNGs in `screencheck-out/` in the target directory. |
| `--url <url>` | Check a live URL instead of the local build. |

## License

MIT.
