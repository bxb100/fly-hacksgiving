# Pi-Bot Setup & Deployment Guide

Deploy `services/pi-bot` on Fly.io to run a `@bot` coding agent backed by **Fly Sprites**, **GitHub Sprites Connector**, **Railpack**, **`@earendil-works/pi-durable`**, and **`magpie-gateway`**.

## 1. Prerequisites

1. A deployed `magpie-gateway` instance (see [services/magpie/README.md](../services/magpie/README.md)) with:
    - Private Flycast IPv6 allocated (`mise run flycast` in `services/magpie`) so `http://magpie-gateway.flycast` reaches the gateway over Fly 6ON (`fdaa::/16`).
    - `ingress-guard` active so Web UI (`3430`) remains reachable via `MAGPIE_WEB_KEY` while `/v1/*` and `/mcp/*` API routes are restricted to `MAGPIE_API_ALLOW_CIDRS` (`fdaa::/16,127.0.0.0/8,::1/128`), and `:3425` serves LAN/6PN API traffic (`MAGPIE_ALLOW_IPS="fdaa::/16"`).
    - An enabled gateway key (`sk-magpie-key-...`).
2. A Fly.io organization with Sprites enabled (`SPRITES_TOKEN`, see [Generating `SPRITES_TOKEN`](#generating-sprites_token)) and Sprites Fly6ON enabled when reaching `http://magpie-gateway.flycast` from Sprites.
3. A GitHub App installed on target repositories.
4. A **GitHub Sprites Connector** configured at your Fly organization level with an access policy allowing `pi-bot` Sprites (name prefix `pi-`, label `managed-by:pi-bot`) to call GitHub API routes.

### Generating `SPRITES_TOKEN`

- **Web Dashboard**: Generate a Sprites access token at `https://fly.io/dashboard/<org-slug>/sprites/tokens` (or `https://sprites.dev/account`), optionally scoped with an expiry date, a `pi-` Sprite name prefix (without a trailing `*`), or a max Sprite limit.
- **Deploy Secret**: Copy the generated `SPRITES_TOKEN` into `pi_bot_secrets.SPRITES_TOKEN` in `infra/envs/prod.tfvars` before running OpenTofu `apply`.

## 2. Renovate-Style Repository Configuration (`.github/magpie.yaml`)

Repositories are onboarded and kept in sync through Renovate-style Pull Requests:

```yaml
gateway:
  url: http://magpie-gateway.flycast
  token: sk-magpie-key-...
model: claude-sonnet-4-6
allow_users:
  - alice
  - 123456
reply:
  debounce_ms: 2500
  in_flight_mode: rerun # or "steer"
  steer_rules:
    explicit_trigger_only: false
    same_actor_only: false
    max_steers_per_turn: 3
  triage:
    enabled: true
    model: jev/system-one # or e.g. gpt-4o-mini / gpt-5-mini
    api: system-one       # system-one | openai-completions | openai-responses
    timeout_ms: 15000
    # System One (api: system-one) calibrated routing thresholds only:
    noul_threshold: 0.5
    min_confidence: 0.6
    min_probability: 0.7
sync:
  interval_minutes: 3
  library_etag: "\"abc123...\""
  instructions_active: default
  skills:
    - my-skill
  mcp_tools_hash: "..."
```

- **Authorization & Programmatic Policy**:

    1. Checks repository owner, `.github/magpie.yaml` `allow_users` (GitHub logins or numeric user IDs), `BOT_ALLOWED_USERS`, and `BOT_ALLOWED_ASSOCIATIONS`. Unauthorized authors are ignored immediately.
    2. Messages matching `BOT_TRIGGER` (default `/pi`) are classified immediately as `explicit_request` (fast path).
    3. Non-trigger messages on threads never handled by `/pi` are ignored by default.
    4. Non-trigger messages on previously `/pi`-handled threads run through slow-path triage (if a triage model is configured) returning `ignore` (drop), `candidate` (buffered silently as context for the next explicit request), or `explicit_request` (triggers a turn). If no triage model is configured or triage fails, messages default to `ignore`.

- **Slow-Path Triage Protocols (TypeSafe System One vs OpenAI)**:

    | Protocol (`reply.triage.api`) | Endpoint | Request Shape | Response & Routing |
    | :- | :- | :- | :- |
    | `system-one` (inferred for `jev` / `system-one` models; [docs](https://docs.typesafe.ai/concepts/system-one)) | `POST /v1/systemone` | `{ model, state, questions }` evaluating Companion `noul` (`is_bot_relevant`) + `choice` (`message_level`) in parallel | Parses `{ model, answers, usage }`; gates on `noul_threshold` (default `0.5`), `min_confidence`, and `min_probability` |
    | `openai-completions` | `POST /v1/chat/completions` | `{ model, messages, response_format: { type: "json_schema", ... } }` (falls back once to `json_object` on HTTP 400) | Parses `choices[0].message.content` JSON `{ level, reason }` |
    | `openai-responses` | `POST /v1/responses` | `{ model, instructions, input, text: { format: { type: "json_schema", ... } } }` | Parses `output_text` / `output[].content[].text` JSON `{ level, reason }` |

    Example OpenAI triage configuration (note: `noul_threshold`, `min_confidence`, and `min_probability` are rejected on OpenAI APIs):

    ```yaml
    reply:
      triage:
        enabled: true
        api: openai-responses # or openai-completions
        model: gpt-5-mini
        timeout_ms: 15000
    ```

- **Debounce & In-Flight Handling**:

    - Rapid `explicit_request` messages are debounced (`reply.debounce_ms`, default `2500` ms) and merged into a single turn.
    - Messages arriving while a turn is running either merge into a follow-up rerun (`in_flight_mode: rerun`, default) or inject into the active `pi-durable` run (`in_flight_mode: steer`, governed by `steer_rules`, falling back to rerun if not consumed).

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
    - `Contents`: Read & write (control plane opens Onboarding and Magpie Sync PRs for `.github/magpie.yaml`, and mints short-lived single-repo tokens for Sprite git `clone`/`fetch`/`pull`/`push`)
    - `Issues`: Read & write (comments & reactions)
    - `Pull requests`: Read & write (Onboarding/Sync PRs, diff context, comments & reactions)
    - `Metadata`: Read-only
- **Subscribe to events**:
    - `Issue comment` (created + edited for recheck checkbox)
    - `Issues`
    - `Pull request` (opened + closed/merged)
    - `Pull request review comment`
    - `Push`

## 4. Hybrid GitHub Authentication (Short-Lived Scoped Tokens + Fly Sprites GitHub Connector)

`pi-bot` uses a hybrid model inside Fly Sprites:

1. **Short-Lived Repository-Scoped Installation Tokens (`@octokit/auth-app`) for Native `git` & `gh`**:
    - Sprites GitHub Connector only proxies GitHub REST API paths and does not proxy Git Smart HTTP (`git clone` / `git fetch` / `git pull` / `git push`).
    - On each `materialize` (clone) or `run-task` execution, the control plane mints a fresh, uncached, single-repository (`repositories: [repo]`), minimum-privilege installation token via `@octokit/auth-app`:
        - **Bootstrap (`materialize`)**: `contents: read`, `metadata: read`.
        - **Fork PR tasks**: `contents: read`, `pull_requests: read`, `issues: read`, `metadata: read`.
        - **Writable Issue/PR tasks**: `contents: write`, `pull_requests: write`, `issues: read`, `metadata: read`.
    - The token is injected only as a transient environment variable (`GITHUB_TOKEN` / `GH_TOKEN` plus ephemeral `GIT_CONFIG_*` credential helper) for that single process, never written into `.git/config` or Sprite checkpoints, and immediately revoked (`DELETE /installation/token`) in `finally` as soon as the command finishes.
    - The GitHub App private key never leaves the control plane.
2. **Fly Sprites GitHub Connector (`SPRITES_GITHUB_GATEWAY_URL`) for REST API & PR Operations**:
    - Authorize the **GitHub** connector in your Fly Sprites dashboard.
    - Configure a deny-by-default access policy granting `pi-bot` Sprites access to GitHub REST endpoints (`/repos/*`, `/user`, etc.):
        - **Sprite name prefix**: `pi-` (not `pi-*`).
        - **Sprite labels**: `managed-by:pi-bot` (attached automatically by `pi-bot` on Sprite creation).
    - If your connector exposes a connection ID path segment, set `SPRITES_GITHUB_CONNECTION_ID` on `pi-bot` (otherwise `SPRITES_GITHUB_GATEWAY_URL` defaults to `https://api.sprites.dev/v1/gateway/github`).
    - Used by `github_connector_api` (read-only REST queries), protected-branch checks, and `ensurePullRequest`.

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
- `PI_BOT_DEBOUNCE_MS` (default `2500`): wake debounce window in milliseconds before running merged `explicit_request` messages.
- `PI_BOT_IN_FLIGHT_MODE` (default `rerun`): fallback in-flight message mode (`rerun` or `steer`) when omitted from `.github/magpie.yaml`.
- `PI_BOT_TRIAGE_ENABLED` (default `true`): enable/disable slow-path triage for previously `/pi`-handled threads.
- `PI_BOT_TRIAGE_MODEL` (optional): default slow-path triage model (e.g. `jev/system-one` or `gpt-4o-mini`); when unset in both env and `.github/magpie.yaml`, non-trigger messages default to `ignore`.
- `PI_BOT_TRIAGE_API` (optional): override inferred triage wire protocol (`system-one`, `openai-completions`, or `openai-responses`).
- `PI_BOT_TRIAGE_TIMEOUT_MS` (default `15000`): slow-path triage HTTP timeout in milliseconds.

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
