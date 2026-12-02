# Pi-Bot on Fly.io

GitHub App bot service deployed on Fly.io that orchestrates **Fly Sprites**, **GitHub Sprites Connector**, **Railpack**, **`@earendil-works/pi-durable`**, and **`magpie-gateway`**.

## Architecture

1. **Control Plane (`src/server/`)**: Receives signed GitHub App webhooks, applies programmatic authorization (`repo owner`, `.github/magpie.yaml` `allow_users`, associations) and `/pi` / approval fast-path vs slow-path `decision` evaluation (`POST /v1/systemone` for TypeSafe System One `jev` with Companion Noul + Choice, or `POST /v1/chat/completions` / `POST /v1/responses` with `json_schema` for OpenAI-compatible models), debounces (`2.5s`) and merges consecutive requests, dispatches work asynchronously to detachable Sprite sessions with per-attempt `POST /internal/task-complete` callback wakeups and a runner-side Tasks API keepalive hold (safe with Fly `auto_stop_machines = "stop"`), supports cross-restart in-flight `rerun` or `steer` injection, maintains a per-repository serialized SQLite job queue and per-Issue/PR `pi-durable` SQLite files on `/data`, mints short-lived single-repo GitHub installation tokens via `@octokit/auth-app` (with task-scoped escalation via `POST /internal/request-github-token-permissions`), reconciles missed callbacks, and posts comments/reactions.
2. **Sprite Runtime (`src/runner/`, bundled to `dist/runner.mjs`)**: Runs inside each repository's Fly Sprite microVM:
    - Clones, syncs, and pushes via native `git` using transient, single-repo short-lived `GITHUB_TOKEN` credentials (never persisted to `.git/config` or checkpoints), while using `SPRITES_GITHUB_GATEWAY_URL` for REST API reads, branch protection checks, and PR creation.
    - For PR conversations, publishes to the PR head branch or a direct stacked child `<head>-<name>`; a stacked child PR targets the head branch, the default branch is never a publish target, and the end-of-run auto-publish fallback is skipped when the worktree is on a different branch (for example, after `gh stack` checks out a child).
    - Runs `railpack prepare` and executes the build plan natively on the Sprite before capturing a base checkpoint.
    - Restores the base checkpoint on each task, runs `@earendil-works/pi-durable` against `magpie-gateway` (`MAGPIE_GATEWAY_KEY` and `PI_BOT_CALLBACK_TOKEN` injected transiently and stripped from tool subprocesses, while scoped `GITHUB_TOKEN`/`GH_TOKEN` is exposed for `git` and `gh` then revoked on exit), and posts completion callbacks to wake `pi-bot`.

## Repository Configuration (`.github/magpie.yaml`)

Add `.github/magpie.yaml` to each repository:

```yaml
model: claude-sonnet-4-6
gateway:
  # Wire protocol for agent runs; inferred from the model name when omitted
  # (claude* -> anthropic-messages, gemini* -> google-generative-ai, else openai-completions)
  api: anthropic-messages # anthropic-messages | google-generative-ai | openai-completions | openai-responses
allow_users:
  - alice
  - 123456
decision:
  # Option A: TypeSafe System One (POST /v1/systemone)
  api: system-one
  model: jev/system-one
  noul_threshold: 0.5
  min_confidence: 0.6
  # Option B: OpenAI-compatible (POST /v1/chat/completions or /v1/responses)
  # api: openai-responses
  # model: gpt-5-mini
reply:
  debounce_ms: 2500
  in_flight_mode: rerun # or "steer"
```

Protocol mapping to `magpie-gateway` endpoints:

| `gateway.api` | Gateway base URL | Example models |
| :- | :- | :- |
| `anthropic-messages` | `http://magpie-gateway.flycast` (`/v1/messages`) | `claude-sonnet-4-6` |
| `google-generative-ai` | `http://magpie-gateway.flycast/v1beta` (`:streamGenerateContent`) | `gemini-3.1-pro-preview` |
| `openai-completions` | `http://magpie-gateway.flycast/v1` (`/chat/completions`) | `gpt-5.2`, `deepseek-v4` |
| `openai-responses` | `http://magpie-gateway.flycast/v1` (`/responses`) | `gpt-5.2` |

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
