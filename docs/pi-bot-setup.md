# Pi-Bot Setup & Deployment Guide

Deploy `services/pi-bot` on Fly.io to run a `@bot` coding agent backed by **Fly Sprites**, **GitHub Sprites Connector**, **Railpack**, **`@earendil-works/pi-durable`**, and **`magpie-gateway`**.

## 1. Prerequisites

1. A deployed `magpie-gateway` instance (see [services/magpie/README.md](../services/magpie/README.md)) with:
    - Private Flycast IPv6 allocated (`mise run flycast` in `services/magpie`) so `http://magpie-gateway.flycast` reaches the gateway over Fly 6ON (`fdaa::/16`).
    - `ingress-guard` active so Web UI (`3430`) remains reachable via `MAGPIE_WEB_KEY` while `/v1/*` and `/mcp/*` API routes are restricted to `MAGPIE_API_ALLOW_CIDRS` (`fdaa::/16,127.0.0.0/8,::1/128`), and `:3425` serves LAN/6PN API traffic (`MAGPIE_ALLOW_IPS="fdaa::/16"`).
    - An enabled gateway key (`sk-magpie-key-...`).
2. A Fly.io organization with Sprites enabled (`SPRITES_TOKEN`, see [Generating `SPRITES_TOKEN`](#generating-sprites_token)) and Sprites Fly6ON enabled when reaching `http://magpie-gateway.flycast` from Sprites.
3. A GitHub App installed on target repositories.
4. A **GitHub Sprites Connector** configured at your Fly organization level with an access policy allowing `pi-*` Sprites to call GitHub API routes.

### Generating `SPRITES_TOKEN`

- **Web Dashboard**: Generate a Sprites access token at `https://fly.io/dashboard/<org-slug>/sprites/tokens` (or `https://sprites.dev/account`), optionally scoped with an expiry date, a `pi-*` Sprite name prefix, or a max Sprite limit.
- **Deploy Secret**: Copy the generated `SPRITES_TOKEN` into `pi_bot_secrets.SPRITES_TOKEN` in `infra/envs/prod.tfvars` before running OpenTofu `apply`.

## 2. Renovate-Style Repository Configuration (`.github/magpie.yaml`)

Repositories are onboarded and kept in sync through Renovate-style Pull Requests:

```yaml
gateway:
  url: http://magpie-gateway.flycast
  token: sk-magpie-key-...
model: claude-sonnet-4-6
sync:
  interval_minutes: 3
  library_etag: "\"abc123...\""
  instructions_active: default
  skills:
    - my-skill
  mcp_tools_hash: "..."
```

- **Onboarding PR (`Configure Magpie`)**: When a commit is pushed to a repository's default branch without `.github/magpie.yaml`, `pi-bot` opens a `Configure Magpie` PR on `pi-bot/configure-magpie`.
    - **Merging** activates the repository and builds its initial Fly Sprite base checkpoint (`repo_rev` + Railpack + Magpie `AGENTS.md` & `skills`).
    - **Closing without merging** pauses checks for that repository and posts a comment with a `- [ ] Recheck this repository...` checkbox. Ticking `[x]` re-enables onboarding and opens a new PR.
- **Periodic Drift Sync (`interval_minutes`, default `3`)**: `pi-bot` polls `GET /v1/magpie/library` (using `If-None-Match` -> `304`) and `POST /mcp/magpie/hub` (`tools/list`). When Magpie changes, `pi-bot` opens or updates a `Update Magpie configuration` PR on `pi-bot/magpie-sync` without altering the active Sprite checkpoint.
- **PR Merge Refresh**: Whenever a PR merges into the default branch (including `Configure Magpie`, `Update Magpie configuration`, or feature PRs), `pi-bot` refreshes the Fly Sprite base checkpoint (`repo_rev`, `base_checkpoint_id`, `magpie_library_etag`).
- Minimal `.github/magpie.yaml` (`model: claude-sonnet-4-6`) remains supported for manually configured repositories.

## 3. GitHub App Configuration

Create a GitHub App with:

- **Webhook URL**: `https://<pi-bot-app>.fly.dev/webhook`
- **Webhook secret**: random 32-byte hex string (`GITHUB_WEBHOOK_SECRET`)
- **Repository Permissions**:
    - `Contents`: Read & write (control plane opens Onboarding and Magpie Sync PRs for `.github/magpie.yaml`; Sprites never receive App tokens)
    - `Issues`: Read & write (comments & reactions)
    - `Pull requests`: Read & write (Onboarding/Sync PRs, diff context, comments & reactions)
    - `Metadata`: Read-only
- **Subscribe to events**:
    - `Issue comment` (created + edited for recheck checkbox)
    - `Issues`
    - `Pull request` (opened + closed/merged)
    - `Pull request review comment`
    - `Push`

## 4. Fly Sprites GitHub Connector

1. Authorize the **GitHub** connector in your Fly Sprites dashboard.
2. Configure a deny-by-default access policy granting Sprites matching `pi-*` access to GitHub REST endpoints (`/repos/*`, `/user`, etc.).
3. If your connector exposes a connection ID path segment, set `SPRITES_GITHUB_CONNECTION_ID` on `pi-bot` (otherwise `SPRITES_GITHUB_GATEWAY_URL` defaults to `https://api.sprites.dev/v1/gateway/github`).

No GitHub App private key, installation token, or PAT is ever passed into a Sprite.

## 5. Connecting `pi-bot` & Sprites to `magpie-gateway`

- **Private Flycast (Default)**: `MAGPIE_GATEWAY_URL=http://magpie-gateway.flycast` routes traffic over Fly's private 6ON network (`fdaa::/16`), waking `magpie-gateway` automatically while keeping `/v1/*` and `/mcp/*` blocked on the public internet via `ingress-guard`.
- **Gateway Key**: Set `MAGPIE_GATEWAY_KEY` (`sk-magpie-key-...`) as a Fly secret on `pi-bot` (used for onboarding and as fallback when `.github/magpie.yaml` omits `gateway.token`).

### Operational Tuning Variables

- `MAGPIE_DEFAULT_MODEL`: default model written into Onboarding PRs (falls back to `GET /v1/magpie/agent-models` / `GET /v1/models`, then `claude-sonnet-4-6`).
- `MAGPIE_AGENT_ID` (default `pi`): agent ID queried from `/v1/magpie/agent-models`.
- `BOT_ONBOARDING_INCLUDE_TOKEN` (default `true`): include `gateway.token` in generated Onboarding PR `.github/magpie.yaml`.
- `PI_BOT_SYNC_TICK_SECONDS` (default `30`): scheduler tick interval for scanning due repositories.
- `PI_BOT_CONCURRENCY` (default `2`): concurrent repository workers (jobs within the same repository remain strictly serialized).
- `PI_BOT_JOB_MAX_ATTEMPTS` (default `3`): crash-loop limit before marking an interrupted/expired job as failed.
- `PI_BOT_LEASE_SECONDS` (default `900`): job lease window renewed via heartbeat every 30s.
- `PI_BOT_QUEUE_MAX_PER_REPO` (default `10`): per-repository pending queue limit before returning HTTP `429`.
- `PI_BOT_SESSION_MAX_BYTES` (default `67108864`): maximum `session.sqlite` size synced back from a Sprite.
- `BOT_MAX_TURNS` (default `200`): `pi-durable` per-run turn limit.

## 6. OpenTofu Provisioning & Deployment

From `infra/`:

```sh
cp envs/prod.tfvars.example envs/prod.tfvars
# Fill pi_bot_secrets in envs/prod.tfvars
mise run init
mise run plan
mise run apply
```

Then build and deploy `services/pi-bot`:

```sh
cd services/pi-bot
mise run deploy
```

Health check endpoint: `GET /healthz`.
