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

## 3. Pure GitHub Sprites Connector (Zero GitHub Token Inside Sprite)

To eliminate GitHub token exfiltration risks inside agent sandboxes:

- **Control Plane vs. Sandbox Split**:
    - The GitHub App private key and installation access tokens live strictly in the Fly.io bot control plane (used for webhook metadata, `.github/magpie.yaml` reads, reactions, and comments).
    - No GitHub token or SSH key is ever injected into the Sprite environment or filesystem.
- **Sprites Gateway Proxy**:
    - Inside the Sprite, all GitHub requests go through `SPRITES_GITHUB_GATEWAY_URL` (default `https://api.sprites.dev/v1/gateway/github`, or scoped with a connection ID).
    - The Sprites control plane authenticates the Sprite identity, enforces deny-by-default access policies, injects the GitHub OAuth credential at the proxy edge, and forwards to `api.github.com`.
- **Materialization & Incremental Sync Without `git clone` Credentials**:
    - **Initial Materialize**: Resolves `ref` via `GET /repos/{owner}/{repo}/commits/{ref}`. Attempts `GET /repos/{owner}/{repo}/tarball/{sha}` when supported; automatically falls back to gateway-native Git Trees (`GET /git/trees/{treeSha}?recursive=1`) + Git Blobs (`GET /git/blobs/{blobSha}`) with bounded concurrency so redirect-blocked environments (e.g., `codeload.github.com`) still work 100% through the connector.
    - **Incremental Sync After Checkpoint Restore**: When `targetSha !== baseSha`, queries `GET /repos/{owner}/{repo}/compare/{baseSha}...{targetSha}` and fetches only changed files (falling back to tree overlay on large diffs), preserving Railpack-installed dependency caches (`node_modules`, `.venv`, `target`, etc.) while creating a local `sync` commit so `git diff HEAD` tracks only the agent's changes.
    - **Zero-Secret Publishing**: Uses GitHub's Git Data API (`POST /git/blobs` -> `POST /git/trees` -> `POST /git/commits` -> `PATCH/POST /git/refs` -> optional `POST /pulls`) directly over the connector.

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
- Because the API is private-network-only (Flycast `http://magpie-gateway.flycast` / 6ON), repositories can safely store `.github/magpie.yaml` containing `gateway.url`, `gateway.token`, `model`, and `sync` (`interval_minutes: 3`, `library_etag`, `instructions_active`, `skills`, `mcp_tools_hash`) — never Fly Sprite checkpoint IDs.
- **Onboarding & Drift Sync PRs**:
    - Pushing to a default branch without `.github/magpie.yaml` opens a `Configure Magpie` PR (`pi-bot/configure-magpie`). Closing it without merging marks the repository `ignored` and posts a `<!-- pi-bot:onboarding-recheck -->` checkbox comment to opt back in.
    - Active repositories are checked every `sync.interval_minutes` (default `3`) against `GET /v1/magpie/library` (`If-None-Match` -> `304`) and `POST /mcp/magpie/hub` (`tools/list`). Drift opens/updates a `Update Magpie configuration` PR (`pi-bot/magpie-sync`).
    - Merging any PR into `default_branch` enqueues `refresh_snapshot`, rebuilding the Fly Sprite base checkpoint (`repo_rev` + Railpack + `/opt/pi-bot/magpie/{AGENTS.md,skills/*}` + `base_checkpoint_id`).
- On fork pull requests, `.github/magpie.yaml` is always fetched from the base branch to prevent untrusted PR modifications from redirecting model selection.
- `MAGPIE_GATEWAY_KEY` (or `gateway.token`) is injected transiently on `sprite.execFile("node", ...)` for `run-task`, stripped from `NodeExecutionEnv` before any agent `bash` tool spawns, and bounded by `magpie-gateway`'s private-CIDR guard.
- **Branch, Context & Symlink Guardrails**:
    - Work branches for Issues (`pi-bot/issue-<n>`) are resolved and synced on follow-up runs so commits remain fast-forwardable; publishing to the default branch, protected branches, or outside the allowed work branch is rejected in both the tool and `GitHubConnectorClient`.
    - Repository instruction files (`AGENTS*.md`, `CLAUDE.md`) are loaded strictly from the trusted default-branch snapshot before syncing target PR/branch files, and all GitHub/repo inputs are wrapped in `<untrusted_content>` delimiters.
    - Materialization and incremental sync inspect tarball listings and check parent directories via `lstat` (`O_NOFOLLOW` semantics) to block symlink traversal out of `/workspace/repo`.
