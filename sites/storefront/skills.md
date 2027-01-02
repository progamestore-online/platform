# ProGameStore - AI Agent Guide

ProGameStore is a catalogue of multiplayer browser games. Chess, Checkers and Pong are live at https://progamestore.online/.

## Build a game

The [platform repository](https://github.com/progamestore-online/platform) contains the SDK, CLI and compliance tools. Use `npx -y @progamestore/cli@latest init my-game` to scaffold a game, then develop and run checks locally. See the [getting started guide](https://progamestore.online/get-started.html) and [guidelines](https://progamestore.online/guidelines.html).

Every game hides who its players are. Other people must never see the name, picture, email or account id from a player's sign-in, on screen or in anything the server sends, lists or posts. Use made-up names picked at random, and no photos.

The public templates are [turn-based](https://github.com/progamestore-online/template-turn-based), [real-time](https://github.com/progamestore-online/template-realtime), and [3D persistent](https://github.com/progamestore-online/template-3d-persistent).

The publish command's provisioning and listing flow is not yet verified end to end. Pricing information is not available yet. The ProGameStore MCP server is in development and is not live; FreeAppStore's MCP server does not publish ProGameStore games.

For questions or platform issues, use [platform issues](https://github.com/progamestore-online/platform/issues).
