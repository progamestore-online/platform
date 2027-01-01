# Canvas Club release pilot

The platform workflow builds and tests the registered game's current `main` commit without a Cloudflare credential. A separate job checks the packaged build against the platform-owned Worker configuration. Pull requests that change the release workflow or its scripts run this check.

Run **Release Canvas Club** with **rehearse** enabled to check the registered source and bundle on demand. Rehearsal has no deployment credentials or live traffic changes.

## Production activation

1. In the platform repository, use the `canvas-club-production` GitHub environment with deployment restricted to `main`.
2. Add `PGS_CANVAS_CLOUDFLARE_TOKEN` to that environment. Use an automation API token with the Cloudflare Workers **Editor** role scoped to the existing `procanvas-club` Worker. The platform relies on its existing domain route. [Cloudflare Workers permissions](https://developers.cloudflare.com/workers/authorization/workers/)
3. Run a rehearsal. For the first real release, dispatch the workflow from platform `main` with **rehearse** disabled after a new game commit is ready. Verify the public build and the release receipt in the workflow run.
4. Set `PGS_CANVAS_AUTO_RELEASE=true` in platform repository variables to check for new releases every 15 minutes.

A successful release records the source commit, Worker version, Cloudflare deployment ID, public URL, and verification time. The workflow skips a commit already served by the game. If the source changes during a build, the publisher waits for the next run.
