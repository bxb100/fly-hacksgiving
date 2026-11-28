# Magpie Docker on Fly.io

Technical reference verified against `yetone/magpie` (`Dockerfile`, `internal/gui/web.go`, `internal/gateway/gateway.go`, `internal/gateway/lan.go`, `site/public/docs/zh/docker.html`) and Fly.io platform behavior.

## 1. Single-Port Routing via `onePort` (`3430`)

- Running `magpie web --addr [::]:3430 --no-open` wraps both the Web UI and `/v1` / `/mcp` gateway handlers inside `webServed` (`onePort` in `internal/gui/web.go`).
- Fly Proxy `[http_service]` only needs to forward `internal_port = 3430`:
    - Browser Web UI requests require `MAGPIE_WEB_KEY` (`/?k=...`), which is exchanged for a 400-day cookie (`401` otherwise).
    - Gateway API requests (`/v1/...`, `/mcp/...`) require an enabled Magpie gateway key (`sk-magpie-key-...`, `401` otherwise).

## 2. Trusted Origin with `MAGPIE_PUBLIC_URL`

- In `internal/gui/web.go`, `ownPageCheck()` configures `http.NewCrossOriginProtection()` and adds `gateway.PublicURL()` (`MAGPIE_PUBLIC_URL`) as a trusted origin.
- Behind Fly Proxy TLS termination, set `MAGPIE_PUBLIC_URL = "https://magpie-gateway.fly.dev"` in `fly.toml` so browser `/api/` requests pass origin checks cleanly.

## 3. Fly Volume Ownership & PID 1 `SIGTERM` Preservation

- `ghcr.io/yetone/magpie:latest` runs as `nonroot` (UID/GID `65532`), whereas a newly mounted Fly Volume at `/config` is owned by `root:root`.
- `services/magpie/entrypoint.sh` creates `/config/{home,cache,data,state}`, runs `chown -R 65532:65532 /config`, and drops privileges with:
    ```sh
    exec setpriv --reuid=65532 --regid=65532 --init-groups /magpie "$@"
    ```
- Using `exec setpriv` keeps `/magpie` as PID 1 so `SIGTERM` reaches it directly for graceful stream draining (`MAGPIE_DRAIN = "20s"` within `kill_timeout = "30s"`).
- Single-volume apps must deploy with `fly deploy --ha=false` on first launch so `flyctl` provisions one Machine against `magpie_data`.

## 4. Fly Proxy `auto_stop_machines` & Flycast 6ON

- `auto_stop_machines = "suspend"` pauses idle Machines into Firecracker memory snapshots and wakes them in hundreds of milliseconds on incoming Fly Proxy traffic (`auto_start_machines = true`, `min_machines_running = 0`).
- Suspension requires `<= 2 GB` memory (`memory = "1gb"`) and no swap (`swap_size_mb` unset). Switch to `"stop"` for full shutdowns with `SIGTERM` drain.
- **Fly 6ON auto-start**: Direct `*.internal` 6ON traffic bypasses Fly Proxy and cannot wake a suspended/stopped Machine. Allocate a private Flycast IPv6 address (`fly ips allocate-v6 --private`) so sibling Fly apps wake the Machine via `http://magpie-gateway.flycast`.

## 5. Dual-Stack Binding & Security Caveats

- `MAGPIE_ADDR = "[::]:3425"` and `web --addr [::]:3430` open dual-stack sockets on Linux, serving both IPv6 Fly 6ON (`*.internal`) and IPv4 connections.
- **Avoid "Share on local network" (`s.LAN`)**: In `internal/gateway/lan.go`, enabling `Settings -> Network and sharing -> Share on local network` makes `listenAddr()` rewrite unspecified hosts (`::`) to IPv4-only `0.0.0.0:3425`, breaking direct IPv6 6ON ingress. Container deployments enforce gateway keys for non-loopback requests regardless of this setting.
- **`MAGPIE_ALLOW_IPS` behind Fly Proxy**: Magpie checks the direct TCP peer IP rather than `X-Forwarded-For`, so behind Fly Proxy it observes Fly's edge/proxy peer IP instead of the client's IP.
