# GitHub App Coding Bots

A [Fly.io](https://fly.io/r/48zkxs6g)-hosted GitHub App coding assistant built on **Fly Sprites**, **GitHub Sprites Connector**, **Railpack**, **`@earendil-works/pi-durable`**, and **`magpie-gateway`**.

<!-- will shutdown after hacksgiving, so don't worry -->

- control plane: [lemon-pi-bot](https://lemon-pi-bot.fly.dev)
- gateway: [magpie-gateway](https://magpie-gateway.fly.dev)
- this repo sprites: `pi-bxb100-fly-hacksgiving-16b125a6`

## System Architecture

```mermaid
flowchart LR
  GitHub["GitHub<br/>webhooks · API"]
  Connector["Sprites Connector<br/>tokenless git"]
  Bot["pi-bot<br/>webhook · queue · orchestrator"]
  Magpie["magpie-gateway<br/>LLM + MCP"]
  Sprite["Fly Sprite (per repo)<br/>runner.mjs · /workspace"]

  GitHub -- "signed webhooks" --> Bot
  Bot -- "comments · reactions · PRs" --> GitHub
  Bot -- "restore checkpoint · execFile" --> Sprite
  Sprite -- "git sync & publish" --> Connector
  Connector --> GitHub
  Sprite -- "chat completions · MCP" --> Magpie
  Bot -. "library · tools/list" .-> Magpie
```

## Workflows

### 1. `/pi` & Slow-Path Triage Execution Flow

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant GH as GitHub
  participant Bot as pi-bot
  participant Triage as System One / OpenAI Triage
  participant Sprite as Fly Sprite
  participant Magpie as magpie-gateway

  User->>GH: issue / comment
  GH->>Bot: signed webhook
  Bot->>Bot: programmatic check (owner / allow_users / /pi / prior thread)
  alt non-/pi on /pi-handled thread with triage configured
    Bot->>Triage: /v1/systemone (Noul+Choice) or /v1/{chat/completions,responses}
    Triage-->>Bot: ignore | candidate (buffer) | explicit_request
  end
  Bot->>GH: 202 + eyes reaction (for explicit_request)
  Bot->>Bot: 2.5s debounce merge (or in-flight rerun / steer)

  opt first run or stale checkpoint
    Bot->>Sprite: bootstrap runner + magpie config
  end

  Bot->>Sprite: restore checkpoint + exec runner.mjs
  Sprite->>GH: tokenless git sync via Connector
  Sprite->>Magpie: chat completions + MCP tools
  opt publish approved (not fork PRs)
    Sprite->>GH: push branch + open/update PR
  end
  Sprite-->>Bot: session + output.json
  Bot->>GH: reply comment + reaction
```

### 2. Renovate-Style `.github/magpie.yaml` Onboarding, Drift Sync & Snapshot Refresh

```mermaid
flowchart TD
  Push["push to default branch"] --> HasConfig{".github/magpie.yaml?"}
  HasConfig -- "yes" --> Poll["periodic drift check<br/>library ETag + MCP hash"]
  HasConfig -- "no" --> Ignored{"repo ignored?"}
  Ignored -- "yes" --> Wait["wait for recheck"]
  Ignored -- "no" --> Onboard["open/update Configure PR"]

  Onboard -- "merged" --> Refresh["refresh_snapshot"]
  Onboard -- "closed unmerged" --> OptOut["mark ignored + recheck comment"]
  OptOut -- "checkbox ticked" --> Onboard

  Poll -- "no drift" --> Poll
  Poll -- "drift" --> SyncPR["open/update Magpie sync PR"]
  SyncPR -- "merged" --> Refresh
  Refresh --> Rebuild["rebuild base checkpoint"]
  Rebuild --> Poll
```

## Components & Documentation

| Component | Path | Purpose |
| :- | :- | :- |
| `pi-bot` Control Plane & Runner | [`services/pi-bot/`](services/pi-bot/README.md) | Webhook server, SQLite queue/sessions, `MagpieSyncManager`, `JobOrchestrator`, and Sprite `runner.mjs` |
| `magpie-gateway` & `ingress-guard` | [`services/magpie/`](services/magpie/README.md) | LLM/MCP gateway with Flycast/6PN CIDR guard (`:3425` API, `:3430` public Web UI) |
| OpenTofu Infrastructure | [`infra/main.tf`](infra/main.tf) | Fly apps, protected volumes (`prevent_destroy = true`), and write-only secrets |
| Architecture Research | [`research/fly-sprites-pi-bot-architecture.md`](research/fly-sprites-pi-bot-architecture.md) | Design decisions, Connector fallback, Railpack execution, and security boundaries |
| Deployment Guides | [`docs/pi-bot-setup.md`](docs/pi-bot-setup.md) | GitHub App, Sprites Connector, OpenTofu, and `fly deploy` setup steps |
| Magpie Guard Notes | [`docs/fly-magpie-docker.md`](docs/fly-magpie-docker.md) | Container build, `ingress-guard`, and volume/port configuration |
| Cost & Sizing Notes | [`price.md`](price.md) | Published Fly.io rates, Free plan cliff, and sizing scenarios |
