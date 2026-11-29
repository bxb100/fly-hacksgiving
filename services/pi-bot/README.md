# Pi-Bot on Fly.io

GitHub App bot service deployed on Fly.io that orchestrates **Fly Sprites**, **GitHub Sprites Connector**, **Railpack**, **`@earendil-works/pi-durable`**, and **`magpie-gateway`**.

## Architecture

1. **Control Plane (`src/server/`)**: Receives signed GitHub App webhooks, checks author permissions, reads `.github/magpie.yaml`, maintains a per-repository serialized SQLite job queue and per-Issue/PR `pi-durable` SQLite files on `/data`, and posts comments/reactions.
2. **Sprite Runtime (`src/runner/`, bundled to `dist/runner.mjs`)**: Runs inside each repository's Fly Sprite microVM:
    - Materializes and incrementally syncs code exclusively through `SPRITES_GITHUB_GATEWAY_URL` (zero GitHub tokens inside the Sprite).
    - Runs `railpack prepare` and executes the build plan natively on the Sprite before capturing a base checkpoint.
    - Restores the base checkpoint on each task, runs `@earendil-works/pi-durable` against `magpie-gateway` (`MAGPIE_GATEWAY_KEY` injected transiently and stripped from tool subprocesses), and publishes changes via the GitHub Git Data API.

## Repository Configuration (`.github/magpie.yaml`)

Add `.github/magpie.yaml` to each repository:

```yaml
model: claude-sonnet-4-6
```

## Development & Verification

```sh
cd services/pi-bot
npm install
npm run typecheck
npm run build
npm test
```

## Deployment

See [docs/pi-bot-setup.md](../../docs/pi-bot-setup.md) for full GitHub App, GitHub Sprites Connector, OpenTofu, and Fly deployment instructions.
