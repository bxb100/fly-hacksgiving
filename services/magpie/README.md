# Magpie on Fly.io (Single-Container with Auto-Suspend)

Deploy [Magpie](https://usemagpie.ai) (`ghcr.io/yetone/magpie:latest`) as a single-container Fly.io Machine behind Fly Proxy, using `MAGPIE_WEB_KEY` for browser login and Magpie gateway keys for remote agents, with `auto_stop_machines = "suspend"` and `auto_start_machines = true`.

## Architecture

- **Single container (`Dockerfile` + `entrypoint.sh` + `ingress-guard`)**: Extends `ghcr.io/yetone/magpie:latest` with a minimal Go reverse-proxy guard (`cmd/ingress-guard/`) and volume ownership setup (`65532:65532` for `nonroot`). `ingress-guard` listens on `[::]:3430`, proxies Web UI traffic to `magpie web --addr 127.0.0.1:3431`, and enforces `MAGPIE_API_ALLOW_CIDRS` (`fdaa::/16,127.0.0.0/8,::1/128`) on `/v1/*`, `/v1beta/*`, and `/mcp/*` using `Fly-Client-IP`, routing allowed API traffic to `magpie`'s `:3425` gateway.
- **Public Web UI (`3430`) + Private-only API (`3425` / Flycast)**: Browser Web UI remains publicly accessible via `https://magpie-gateway.fly.dev/?k=<MAGPIE_WEB_KEY>`, while gateway API calls from the public internet receive `403 Forbidden` and private Flycast (`http://magpie-gateway.flycast`) or 6PN (`http://magpie-gateway.internal:3425` with `MAGPIE_ALLOW_IPS="fdaa::/16"`) callers authenticate with Magpie gateway keys (`sk-magpie-key-...`).
- **Auto-suspend & auto-start**: `[http_service]` uses `auto_stop_machines = "suspend"`, `auto_start_machines = true`, and `min_machines_running = 0`, allowing Fly Proxy to snapshot/suspend idle Machines and resume them on incoming HTTP/API requests. Clients must use Flycast (`http://magpie-gateway.flycast`) so Fly Proxy sees active streams and can wake the Machine; direct 6PN bypasses both auto-stop accounting and auto-start. Fly Proxy's 30-second `TCP_USER_TIMEOUT` is not configurable through `http_options.idle_timeout`, so clients must keep draining long SSE responses.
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

Configure private Flycast / 6PN clients (such as `pi-bot` and Fly Sprites on the same org network) with the generated `sk-magpie-key-...` token:

- **OpenAI-compatible clients**: `http://magpie-gateway.flycast/v1` (or `http://magpie-gateway.internal:3425/v1` while running)
- **Anthropic / Gemini clients**: `http://magpie-gateway.flycast` (or `http://magpie-gateway.internal:3425` while running)

### Fly 6PN Private Network

- **With auto-start via Flycast (Recommended for 6PN)**: Allocate a private Flycast IPv6 address so sibling Fly apps wake a suspended/stopped Machine through Fly Proxy:
    ```sh
    cd services/magpie
    mise run flycast
    # Equivalent:
    # fly ips allocate-v6 --private
    ```
    Then connect from other Fly apps in the same organization via `http://magpie-gateway.flycast` (or `/v1`).
    - To restrict access strictly to Fly 6PN/Flycast (zero public internet exposure), release all public IPs shown by `fly ips list` using `fly ips release <ip>`.
- **Direct 6PN while running**: `http://magpie-gateway.internal:3425` or `http://magpie-gateway.internal:3430` (note: direct `.internal` traffic bypasses Fly Proxy and will not wake a suspended/stopped Machine).

## Operational Notes

- **`"suspend"` vs `"stop"`**: `fly.toml` defaults to `auto_stop_machines = "suspend"` for sub-second Firecracker memory snapshot resume (supported because `memory = "1gb"` is `<= 2 GB` and no swap is configured). Switch to `"stop"` if you prefer a full shutdown draining in-flight streams via `SIGTERM` (`MAGPIE_DRAIN=20s` within `kill_timeout=30s`).
- **Do NOT enable "Share on local network" in Web UI**: Enabling **Settings -> Network and sharing -> Share on local network** makes Magpie's `listenAddr()` rewrite unspecified `::` hosts to IPv4-only `0.0.0.0:3425`, breaking direct IPv6 6PN connections on `:3425`. Container deployments already require gateway keys for all external callers regardless of that setting.
- **`MAGPIE_ALLOW_IPS` behind Fly Proxy**: Magpie inspects the direct TCP peer IP (never `X-Forwarded-For`), so behind Fly Proxy it sees Fly's proxy IP rather than the end-user IP.
