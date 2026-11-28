# Magpie on Fly.io (Single-Container with Auto-Suspend)

Deploy [Magpie](https://usemagpie.ai) (`ghcr.io/yetone/magpie:latest`) as a single-container Fly.io Machine behind Fly Proxy, using `MAGPIE_WEB_KEY` for browser login and Magpie gateway keys for remote agents, with `auto_stop_machines = "suspend"` and `auto_start_machines = true`.

## Architecture

- **Single container (`Dockerfile` + `entrypoint.sh`)**: Extends `ghcr.io/yetone/magpie:latest` to fix `/config` ownership (`65532:65532` for `nonroot`) on first Fly Volume mount, then drops privileges via `exec setpriv` so PID 1 receives `SIGTERM` directly for graceful draining (`MAGPIE_DRAIN=20s`).
- **Single exposed port (`3430`)**: `magpie web --addr [::]:3430 --no-open` serves both the Web UI (protected by `MAGPIE_WEB_KEY`, returning `401` without it, persisting a 400-day cookie) and all gateway routes (`/v1/...`, `/mcp/...`, artifacts, protected by Magpie gateway keys) on port `3430`, so `[http_service]` only needs `internal_port = 3430`.
- **Auto-suspend & auto-start**: `[http_service]` uses `auto_stop_machines = "suspend"`, `auto_start_machines = true`, and `min_machines_running = 0`, allowing Fly Proxy to snapshot/suspend idle Machines and resume them automatically on incoming HTTP/API requests.
- **Persistent storage**: Fly Volume `magpie_data` is mounted at `/config`, preserving `/config/magpie` (settings, providers, gateway keys, routing groups), `/config/home`, `/config/cache`, `/config/data`, and `/config/state`.

## First Deployment

You can provision the Fly app, persistent volume, and `.env` secrets with OpenTofu (`infra/`), or directly via `fly` CLI from `services/magpie/`:

### Option 1: Provision via OpenTofu (`infra/`)

```sh
# 1. Create services/magpie/.env from .env.example and set MAGPIE_WEB_KEY
cp services/magpie/.env.example services/magpie/.env

# 2. Provision Fly app, volume, and secrets
cd infra
mise run init
mise run apply

# 3. Deploy the single-volume Machine
cd ../services/magpie
mise run deploy
```

### Option 2: Provision directly via `fly` CLI

```sh
cd services/magpie

# 1. Create the Fly app and persistent volume
fly apps create magpie-gateway
fly volumes create magpie_data --region nrt --size 1

# 2. Set a static Web UI key (must be at least 16 characters)
fly secrets set MAGPIE_WEB_KEY="$(openssl rand -hex 16)"

# 3. Deploy with a single Machine (single-volume app)
mise run deploy
# Equivalent:
# fly deploy --ha=false
```

## Accessing Magpie

### Web UI

Open `https://magpie-gateway.fly.dev/?k=<MAGPIE_WEB_KEY>` in your browser. Magpie exchanges the `k=` query parameter for a 400-day cookie and removes the key from the URL bar.

### Remote Agents

Create a gateway key via CLI or the Web UI (**Gateway -> Gateway keys**):

```sh
cd services/magpie
mise run gateway-key
# Equivalent:
# fly ssh console -C "magpie gateway-key add remote"
```

Configure clients with the generated `sk-magpie-key-...` token:

- **OpenAI-compatible clients**: `https://magpie-gateway.fly.dev/v1`
- **Anthropic / Gemini clients**: `https://magpie-gateway.fly.dev`

### Fly 6ON Private Network

- **With auto-start via Flycast (Recommended for 6ON)**: Allocate a private Flycast IPv6 address so sibling Fly apps wake a suspended/stopped Machine through Fly Proxy:
    ```sh
    cd services/magpie
    mise run flycast
    # Equivalent:
    # fly ips allocate-v6 --private
    ```
    Then connect from other Fly apps in the same organization via `http://magpie-gateway.flycast` (or `/v1`).
    - To restrict access strictly to Fly 6PN/Flycast (zero public internet exposure), release all public IPs shown by `fly ips list` using `fly ips release <ip>`.
- **Direct 6ON while running**: `http://magpie-gateway.internal:3425` or `http://magpie-gateway.internal:3430` (note: direct `.internal` traffic bypasses Fly Proxy and will not wake a suspended/stopped Machine).

## Operational Notes

- **`"suspend"` vs `"stop"`**: `fly.toml` defaults to `auto_stop_machines = "suspend"` for sub-second Firecracker memory snapshot resume (supported because `memory = "1gb"` is `<= 2 GB` and no swap is configured). Switch to `"stop"` if you prefer a full shutdown draining in-flight streams via `SIGTERM` (`MAGPIE_DRAIN=20s` within `kill_timeout=30s`).
- **Do NOT enable "Share on local network" in Web UI**: Enabling **Settings -> Network and sharing -> Share on local network** makes Magpie's `listenAddr()` rewrite unspecified `::` hosts to IPv4-only `0.0.0.0:3425`, breaking direct IPv6 6ON connections on `:3425`. Container deployments already require gateway keys for all external callers regardless of that setting.
- **`MAGPIE_ALLOW_IPS` behind Fly Proxy**: Magpie inspects the direct TCP peer IP (never `X-Forwarded-For`), so behind Fly Proxy it sees Fly's proxy IP rather than the end-user IP.
