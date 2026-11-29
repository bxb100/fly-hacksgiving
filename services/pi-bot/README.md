# Pi-Bot on Fly.io

GitHub App bot service deployed on Fly.io that orchestrates **Fly Sprites**, **GitHub Sprites Connector**, **Railpack**, **`@earendil-works/pi-durable`**, and **`magpie-gateway`**.

## Architecture

1. **Control Plane (`src/server/`)**: Receives signed GitHub App webhooks, checks author permissions, reads `.github/magpie.yaml`, maintains a per-repository serialized SQLite job queue and per-Issue/PR `pi-durable` SQLite files on `/data`, mints & revokes short-lived single-repo GitHub installation tokens via `@octokit/auth-app`, and posts comments/reactions.
2. **Sprite Runtime (`src/runner/`, bundled to `dist/runner.mjs`)**: Runs inside each repository's Fly Sprite microVM:
    - Clones, syncs, and pushes via native `git` using transient, single-repo short-lived `GITHUB_TOKEN` credentials (never persisted to `.git/config` or checkpoints), while using `SPRITES_GITHUB_GATEWAY_URL` for REST API reads, branch protection checks, and PR creation.
    - Runs `railpack prepare` and executes the build plan natively on the Sprite before capturing a base checkpoint.
    - Restores the base checkpoint on each task and runs `@earendil-works/pi-durable` against `magpie-gateway` (`MAGPIE_GATEWAY_KEY` injected transiently and stripped from tool subprocesses, while scoped `GITHUB_TOKEN`/`GH_TOKEN` is exposed for `git` and `gh`).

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
