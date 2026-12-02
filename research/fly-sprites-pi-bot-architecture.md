# Fly Sprites Pi-Bot Architecture Research

Architectural research and design notes for deploying a durable GitHub App coding bot on Fly.io using Fly Sprites, the GitHub Sprites Connector, Railpack, `@earendil-works/pi-durable`, and `magpie-gateway`.

## 1. Reference Baseline: `cv/pi-action`

`cv/pi-action` runs the `@earendil-works/pi-durable` agent inside GitHub Actions:

- **Triggering & Permissions**: Responds to `@pi` or `/answer` in `issues`, `pull_request`, `issue_comment`, and `pull_request_review_comment`. Defaults to `OWNER`, `MEMBER`, and `COLLABORATOR` associations, rejecting bots unless configured.
- **Reactions & UX**: Places `eyes` on the triggering item on start, posts a formatted response comment on completion, and updates the reaction to `rocket` (success) or `confused` (failure).
- **Prompt & Context Assembly**:
    - Loads project instruction files (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`) from repository root down to the working directory (64 KiB cap).
    - On pull requests, includes PR metadata, diff context, and existing review comments.
    - Handles empty responses with a neutral `SUMMARY_PROMPT` follow-up and `max_tokens` truncation with up to 3 `CONTINUE_PROMPT` retries.
- **Custom Provider Wiring**: Uses `createProvider()` from `@earendil-works/pi-ai/models` with `anthropicMessagesApi`, `openAICompletionsApi`, or `openAIResponsesApi` for custom gateways without requiring `~/.pi/agent/models.json`.

## 2. Adapting to a Fly.io GitHub App + Fly Sprites Architecture

Moving from ephemeral GitHub Actions runners to Fly.io + Fly Sprites changes three key properties:

1. **Webhook Control Plane (`services/pi-bot`)**:
    - A lightweight Node 24+ service on Fly.io receives signed GitHub App webhooks (`X-Hub-Signature-256`), acknowledges immediately with `202 Accepted` (avoiding GitHub's 10s webhook timeout), and enqueues jobs into a persistent SQLite queue (`/data/control.sqlite` on a Fly Volume).
    - Jobs are serialized per repository (`repo_full_name`) so concurrent `@bot` mentions on the same repository never race on Sprite filesystem restores.
2. **One Persistent Sprite per Repository + Base Checkpoint**:
    - Fly Sprites (`@fly/sprites`) provide persistent Firecracker Ubuntu microVMs with fast copy-on-write checkpoints (`createCheckpoint` / `restoreCheckpoint`).
    - Current Sprites Checkpoint APIs restore checkpoints in place on the same Sprite rather than forking across Sprites. Maintaining one Sprite per repository (`pi-<slug>-<hash8>`) with a base checkpoint created after bootstrapping the repo's default branch and Railpack environment gives instant, clean task resets (`restoreCheckpoint`) while keeping dependencies cached inside the snapshot.
3. **Durable Per-Thread State on Fly Volume**:
    - Each Issue/PR conversation persists as a `pi-durable` SQLite database stored on the bot's Fly Volume (`/data/threads/<owner>__<repo>__<number>.sqlite`).
    - Before running a task (after `restoreCheckpoint`), the bot pushes `session.sqlite` into `/var/lib/pi-bot/session.sqlite` via `sprite.filesystem().writeFile(...)`.
    - After `Harness.close()` and `PRAGMA wal_checkpoint(TRUNCATE)` (so WAL pages are folded into the single file), the bot pulls `session.sqlite` back in a `finally` block.

## 3. Hybrid GitHub Access: `@octokit/auth-app` Short-Lived Tokens + Sprites Connector

Sprites GitHub Connector (`https://api.sprites.dev/v1/gateway/github`) only proxies GitHub REST API endpoints (`api.github.com`) and does not support Git Smart HTTP (`git clone`, `git fetch`, `git pull`, `git push`). Earlier REST-only workarounds (tarball/tree materialization, `/compare/{base}...{head}` three-dot diffs, and Git Data API blob/tree publishing) suffered from diverged/behind tree drift, `git status -z` rename parsing bugs, file-mode/symlink loss, and broken handling of agent-created local commits or multi-publish runs.

To support full native `git` and `gh` workflows inside Sprites while keeping blast radius minimal:

- **Control Plane App Auth (`@octokit/auth-app`)**:
    - The GitHub App private key stays strictly in the Fly.io bot control plane (`services/pi-bot`).
    - Before `materialize` or `run-task`, the control plane uses an uncached `@octokit/auth-app` instance (`refresh: true`) to mint a single-repository (`repositoryNames: [repo]`), minimum-privilege installation token:
        - `materialize` (bootstrap): `contents: read`, `metadata: read` (not passed to `bootstrap-railpack`).
        - Fork PR tasks: `contents: read`, `pull_requests: read`, `issues: read`, `metadata: read`.
        - Writable Issue/PR tasks: `contents: write`, `pull_requests: write`, `issues: read`, `metadata: read`.
    - In `finally`, the control plane immediately revokes the token via `DELETE /installation/token`.
- **Native Git Inside Sprite (Zero Credential Persistence)**:
    - **Initial Materialize**: Runs `git clone --branch <defaultBranch> --single-branch` using an ephemeral `-c http.<origin>/.extraheader=...` argument. `origin` remains a clean HTTPS URL with zero credentials in `.git/config`, `~/.gitconfig`, or the Sprite base checkpoint. Any untracked directories created during `railpack prepare` / install are recorded in `.git/info/exclude` so caches survive without polluting `git status`.
    - **Incremental Sync After Checkpoint Restore**: Checks whether `targetSha` exists locally (`git cat-file -e`), runs `git fetch --no-tags origin` if needed, and checks out the target branch (`git checkout -B <workBranch> <targetSha>`) or detached HEAD on fork PRs (`git checkout --detach <targetSha>`), preserving gitignored Railpack caches (`node_modules`, `.venv`, `target`, etc.) and accurately handling `ahead`, `diverged`, and `behind` histories.
    - **Agent Shell Access & Publishing**: Exposes the short-lived `GITHUB_TOKEN` / `GH_TOKEN` and an ephemeral `GIT_CONFIG_COUNT` credential helper to agent `bash` subprocesses (so agents can run `git fetch`/`pull`/`push` and `gh`), while stripping `MAGPIE_GATEWAY_KEY`, `SPRITES_TOKEN`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET`. `github_publish_changes` commits any dirty files, pushes via `git push origin HEAD:refs/heads/<branch>` (preserving any local commits already made by the agent), and delegates protected-branch validation and PR creation/lookup to the Sprites GitHub Connector.
- **Sprites GitHub Connector (`SPRITES_GITHUB_GATEWAY_URL`)**:
    - Retained in hybrid mode for tokenless `github_connector_api` read-only REST calls, protected-branch checks (`assertBranchNotProtected`), and PR creation/reuse (`ensurePullRequest`).

## 4. Native Railpack Environment Bootstrap (No Docker Daemon)

Fly Sprites run as Firecracker microVMs without requiring a Docker daemon:

- The runner executes `railpack prepare /workspace/repo --plan-out railpack-plan.json --info-out railpack-info.json` to detect language toolchains, `apt` packages, `mise` runtimes, and install commands.
- `RailpackPlanExecutor` parses `BuildPlan` JSON (`steps`, `deploy.paths`, `deploy.variables`) and executes the plan directly on the Sprite OS:
    - `file`: writes embedded `step.assets` (such as generated `mise.toml`) to target paths.
    - `path` / `globalPath`: updates accumulated `PATH`.
    - `exec`: runs `apt-get`, `mise install`, and project `install` commands with `DEBIAN_FRONTEND=noninteractive`.
    - `copy`: performs local directory copies when no external OCI image is referenced.
- Exports the resolved `PATH` and `deploy.variables` to `/opt/pi-bot/env.sh` and `/opt/pi-bot/env.json` before taking the Sprite base checkpoint.

## 5. Renovate-Style `.github/magpie.yaml`, Private-CIDR Gateway & Sync

- `services/magpie` runs `cmd/ingress-guard` in front of `magpie` (`:3430` public Web UI with `MAGPIE_WEB_KEY`, while `/v1/*`, `/v1beta/*`, and `/mcp/*` API routes are restricted via `Fly-Client-IP` to `MAGPIE_API_ALLOW_CIDRS="fdaa::/16,127.0.0.0/8,::1/128"`, routing allowed API traffic to `:3425` with `MAGPIE_ALLOW_IPS="fdaa::/16"`).
- Because the gateway URL (`MAGPIE_GATEWAY_URL`) and token (`MAGPIE_GATEWAY_KEY`) are supplied via `pi-bot` deployment environment variables over the private network (Flycast `http://magpie-gateway.flycast` / 6PN), repositories only store `.github/magpie.yaml` containing `model`, optional top-level `api`, and `sync` (`interval_minutes: 3`, `library_etag`, `instructions_active`, `skills`, `mcp_tools_hash`) — never gateway credentials or Fly Sprite checkpoint IDs.
- **Onboarding & Drift Sync PRs**:
    - Pushing to a default branch without `.github/magpie.yaml` opens a `Configure Magpie` PR (`pi-bot/configure-magpie`). Closing it without merging marks the repository `ignored` and posts a `<!-- pi-bot:onboarding-recheck -->` checkbox comment to opt back in.
    - Active repositories are checked every `sync.interval_minutes` (default `3`) against `GET /v1/magpie/library` (`If-None-Match` -> `304`) and `POST /mcp/magpie/hub` (`tools/list`). Drift opens/updates a `Update Magpie configuration` PR (`pi-bot/magpie-sync`).
    - Merging any PR into `default_branch` enqueues `refresh_snapshot`, rebuilding the Fly Sprite base checkpoint (`repo_rev` + Railpack + `/opt/pi-bot/magpie/{AGENTS.md,skills/*}` + `base_checkpoint_id`).
- On fork pull requests, `.github/magpie.yaml` is always fetched from the base branch to prevent untrusted PR modifications from redirecting model selection.
- `MAGPIE_GATEWAY_KEY` is injected transiently on `sprite.execFile("node", ...)` for `run-task`, stripped from `NodeExecutionEnv` before any agent `bash` tool spawns, and bounded by `magpie-gateway`'s private-CIDR guard.
- **Branch, Context & Symlink Guardrails**:
    - Work branches for Issues (`pi-bot/issue-<n>`) are resolved and synced on follow-up runs so commits remain fast-forwardable; publishing to the default branch, protected branches, or outside the allowed work branch is rejected in both the tool and `GitHubConnectorClient`.
    - Repository instruction files (`AGENTS*.md`, `CLAUDE.md`) are loaded strictly from the trusted default-branch snapshot before syncing target PR/branch files, and all GitHub/repo inputs are wrapped in `<untrusted_content>` delimiters.
    - Materialization and incremental sync inspect tarball listings and check parent directories via `lstat` (`O_NOFOLLOW` semantics) to block symlink traversal out of `/workspace/repo`.

## 6. Message Routing, Decision Model (`decision`), Debounce & In-Flight Steering

1. **Sequential Programmatic Policy**:
    - Webhook messages are checked in strict order: `deliveryId` deduplication -> authorization (`repo.owner`, `.github/magpie.yaml` `allow_users` by login or numeric user ID, `BOT_ALLOWED_USERS`, `BOT_ALLOWED_ASSOCIATIONS`, bot gate) -> `/pi` trigger fast path (`explicit_request`) -> prior `/pi`-handled thread check (`threads` / `jobs` / `thread_messages`) -> explicit permission approval fast path (`agree to appeal` / `授权`).
    - Non-trigger messages on untriggered threads or when `decision` is unconfigured/disabled default to `ignore`.
2. **Protocol-Separated Decision Engine (`src/server/decision.ts`)**:
    - **TypeSafe System One (`api: system-one`, `POST /v1/systemone`)**: Sends `{ model, state, questions }` using the Companion Noul + Choice pattern (`is_bot_relevant` + `message_level` for thread triage; `has_clear_user_authorization` + `permission_decision` for token escalation) and reads `{ model, answers, usage }`. Routing gates on calibrated probabilities (`noul_threshold`, `min_confidence`, `min_probability`).
    - **OpenAI-Compatible (`api: openai-completions` -> `POST /v1/chat/completions`, `api: openai-responses` -> `POST /v1/responses`)**: Sends conversational prompt text with strict `json_schema` structured outputs (with `json_object` fallback on Chat Completions HTTP 400), returning `{ level, reason }` or `{ decision, reason }`.
    - `candidate` classifications are persisted silently in `thread_messages` (`status='buffered'`) without reactions and merged into the next `explicit_request` prompt; failures fail closed to `ignore` (or `deny` for permission escalation).
3. **2.5s Wake Debounce & In-Flight Rerun / Steering**:
    - `jobs.run_after` persists the debounce window (`reply.debounce_ms`, default `2500` ms) in SQLite, merging rapid `explicit_request` messages into a single turn (`Requests (Merged Turn)`).
    - Messages arriving during an active `running` turn either accumulate into a follow-up debounced rerun (`in_flight_mode: rerun`) or are written to `/var/lib/pi-bot/steer/*.json` (`in_flight_mode: steer`, subject to `steer_rules`). Inside the Sprite, `runner.mjs` submits them via `pi-durable` with `whenBusy: "steer", whenIdle: "reject"`; any rejected or capped messages fall back automatically to a follow-up rerun.
4. **Task-Scoped GitHub Token Permission Escalation (`github_request_token_permissions` / `POST /internal/request-github-token-permissions`)**:
    - Tasks start with least-privilege scoped tokens (`issues: read`). When the agent needs elevated permissions (such as `issues: write`), it invokes `github_request_token_permissions` with the minimal scopes and reason.
    - The control plane checks current-turn authorized user messages first with programmatic matching (`agree to appeal` / `授权`, ignoring negated forms, code blocks, and blockquotes), and falls back to `evaluatePermissionDecision` using the repository's default-branch `.github/magpie.yaml` `decision` configuration (fail-closed to `deny`).
    - Approved scopes are merged for the current task only, preserved across `POST /internal/refresh-github-token` calls during the same task, applied immediately in the runner's `GithubTokenManager` without exposing the token string in LLM tool output, and revoked when the task finishes.

## 7. Asynchronous Sprite Dispatch & Callback Wakeup

Fly Proxy's `auto_stop_machines = "stop"` only tracks inbound HTTP connections, so holding an interactive WebSocket open from `pi-bot` to a Sprite causes Fly Proxy to send `SIGTERM` mid-turn when webhook traffic goes quiet. Conversely, a plain background `nohup ... &` process inside a Sprite gets frozen after ~30 seconds of Sprite auto-sleep once the `exec` WebSocket disconnects.

To allow `pi-bot` to scale to zero freely during long-running agent turns without dropping work:

1. **Detachable Sprite Sessions (`src/server/sprites.ts`)**:
    - When `PI_BOT_EXEC_MODE=async` (default whenever `PI_BOT_CALLBACK_URL` or Fly's `FLY_APP_NAME` is present), `JobOrchestrator` dispatches `runner.mjs run-task` via `@fly/sprites`'s `sprite.createSession(..., { detachable: true, tty: true, maxRunAfterDisconnect })` (`BOT_SPRITE_MAX_RUN_AFTER_DISCONNECT`: `BOT_MAX_RUNTIME_SECONDS + 120s` when a max runtime is set, otherwise `24h`), captures the `sessionId`, and calls `cmd.close()` (never `cmd.kill()`) to detach cleanly.
    - Detached sessions do **not** keep the Sprite VM awake by themselves. Fly Sprites pause to `warm` after roughly 30 seconds without a Tasks API hold; open TCP connections drop and the VM freezes, so a long model call or silent tool step can stall mid-run. `max_run_after_disconnect` only controls how long the detached command may continue after the client disconnects; it does not prevent the Sprite from pausing. `src/runner/sprite-task.ts` holds the Sprite with `PUT /v1/tasks` (5-minute expiry, refreshed every 60 seconds, `DELETE` on exit) over `/.sprite/api.sock` for every callback-enabled runner task; otherwise jobs freeze whenever `pi-bot` auto-stops and its reconcile loop stops touching the Sprite.
2. **Per-Attempt Authenticated Callback Wakeup (`POST /internal/task-complete`)**:
    - Each dispatch generates a random 32-byte token whose SHA-256 digest is stored in `jobs.callback_token_hash`, passing the raw token transiently as `PI_BOT_CALLBACK_TOKEN` to the Sprite session (deleted immediately from `process.env` in `runTaskCommand` and stripped in `buildSanitizedShellEnv`).
    - When `executeAgentTask` finishes, `runner.mjs` atomically writes `/var/lib/pi-bot/output.json` tagged with `{ jobId, attempt, deliveryId }`, best-effort revokes its scoped `GITHUB_TOKEN` (`DELETE /installation/token`), and POSTs `POST <callbackBaseUrl>/internal/task-complete` with exponential-backoff retries (covering Fly Machine cold boots).
    - The woken `pi-bot` verifies the bearer token with `timingSafeEqual`, pulls `/var/lib/pi-bot/session.sqlite`, reads matching `output.json`, posts the GitHub comment and reactions, completes the SQLite job, and kicks the next queued job. Retried callbacks return `200 { ok: true, status: "already_finalized" }` idempotently.
3. **Cross-Restart Lock, Steering & Reconciliation (`src/server/db.ts`, `src/server/orchestrator.ts`)**:
    - `phase = 'dispatched'` jobs survive `pi-bot` shutdown and startup recovery without being marked `interrupted`, holding the per-repository queue lock and persisting `dispatch_meta_json` for cross-restart `in_flight_mode: steer` file injection into the running Sprite.
    - `reconcileDispatchedJobs()` runs on startup and every `PI_BOT_RECONCILE_INTERVAL_SECONDS` (default `60`s): it finalizes exited sessions with matching `output.json`, salvages `session.sqlite`, and requeues/fails crashed sessions. When an active session's lease expired but `running.json` reports fresh `lastProgressAt` within `BOT_IDLE_TIMEOUT_SECONDS + 180s` and `BOT_MAX_RUNTIME_SECONDS` has not been exceeded, it renews the lease instead of killing the session.
4. **Progress-Based Watchdog & Token Refresh (`src/runner/agent.ts`, `src/runner/cli.ts`)**:
    - `runner.mjs` writes `/var/lib/pi-bot/running.json` with `{ jobId, attempt, deliveryId, pid, startedAt, lastProgressAt }` and refreshes `lastProgressAt` at most once every 30 seconds while `pi.live` keeps changing (run turns, generation content, tool output, compactions). Bare retry/attempt changes do not count as progress.
    - `executeAgentTask` enforces `BOT_IDLE_TIMEOUT_SECONDS` (default `300`, legacy fallback `BOT_TASK_TIMEOUT_SECONDS`) without a wall-clock deadline: each progress update resets the idle timer. `BOT_MAX_RUNTIME_SECONDS` (default `0`, unlimited) is an optional hard cap. Exceeding either aborts the pi-durable run and returns `Agent execution timed out (...)`.
    - The control plane returns `githubTokenExpiresAt` with the task payload. Before expiry (10-minute margin) or after a GitHub auth failure (`401` / `Bad credentials`), the runner calls `POST /internal/refresh-github-token` with the per-attempt callback bearer token; the control plane verifies the same job/attempt/delivery identity, mints a fresh least-privilege token, renews the lease, and returns only the token and expiry. All tokens minted for the attempt (including refreshes) are revoked best-effort at finalization.
