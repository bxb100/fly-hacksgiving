# Magpie Docker on Fly.io

Technical reference verified against `yetone/magpie` (`Dockerfile`, `internal/gui/web.go`, `internal/gateway/gateway.go`, `internal/gateway/lan.go`, `site/public/docs/zh/docker.html`) and Fly.io platform behavior.

## 1. Private-CIDR API Guard (`ingress-guard`) over `3430` + `3425`

- Running `magpie web --addr 127.0.0.1:3431 --no-open` binds the Web UI locally, while `MAGPIE_ADDR = "[::]:3425"` serves the LAN/6PN API listener (guarded by `MAGPIE_ALLOW_IPS = "fdaa::/16"`).
- `services/magpie/cmd/ingress-guard` listens on Fly Proxy's `internal_port = 3430`:
    - **Web UI routes** are forwarded to `127.0.0.1:3431` and remain protected by `MAGPIE_WEB_KEY` (`/?k=...`, 400-day cookie).
    - **Gateway API routes (`/v1/*`, `/v1beta/*`, `/mcp/*`)** check `Fly-Client-IP` against `MAGPIE_API_ALLOW_CIDRS` (`fdaa::/16,127.0.0.0/8,::1/128`), returning `403 Forbidden` to public internet callers while forwarding Flycast/6PN callers to `127.0.0.1:3425` with `X-Forwarded-For` set so gateway keys (`sk-magpie-key-...`) remain enforced.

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

## 4. Fly Proxy `auto_stop_machines` & Flycast 6PN

- `auto_stop_machines = "suspend"` pauses idle Machines into Firecracker memory snapshots and wakes them in hundreds of milliseconds on incoming Fly Proxy traffic (`auto_start_machines = true`, `min_machines_running = 0`).
- Suspension requires `<= 2 GB` memory (`memory = "1gb"`) and no swap (`swap_size_mb` unset). Switch to `"stop"` for full shutdowns with `SIGTERM` drain.
- **Fly 6PN auto-start**: Direct `*.internal` 6PN traffic bypasses Fly Proxy and cannot wake a suspended/stopped Machine. Allocate a private Flycast IPv6 address (`fly ips allocate-v6 --private`) so sibling Fly apps wake the Machine via `http://magpie-gateway.flycast`.
- **Long SSE streams**: Fly Proxy applies a non-configurable 30-second `TCP_USER_TIMEOUT`. A slow or briefly stalled reader makes the TCP receive window collapse to zero, and Fly Proxy resets the connection even with `http_options.idle_timeout = 600`. Keep `magpie-gateway` warm (`min_machines_running = 1`) and connect model clients directly over 6PN (`http://magpie-gateway.internal:3425`) to bypass the proxy.
- **Disable `force_https` for Flycast**: Keep `force_https = false` in `[http_service]` so Fly Proxy does not redirect `http://<app>.flycast` to `https://<app>.flycast` (private `.flycast` hostnames have no TLS certificate and fail TLS handshakes with `ECONNRESET`). Instead, `ingress-guard` checks `X-Forwarded-Proto: http` and redirects only public Web UI requests (`*.fly.dev`) to `https://`, while private `*.flycast` / `*.internal` and `fdaa::/16` traffic remains plain HTTP.

## 5. Dual-Stack Binding & Security Caveats

- `MAGPIE_ADDR = "[::]:3425"` and `web --addr [::]:3430` open dual-stack sockets on Linux, serving both IPv6 Fly 6PN (`*.internal`) and IPv4 connections.
- **Avoid "Share on local network" (`s.LAN`)**: In `internal/gateway/lan.go`, enabling `Settings -> Network and sharing -> Share on local network` makes `listenAddr()` rewrite unspecified hosts (`::`) to IPv4-only `0.0.0.0:3425`, breaking direct IPv6 6PN ingress. Container deployments enforce gateway keys for non-loopback requests regardless of this setting.
- **`MAGPIE_ALLOW_IPS` behind Fly Proxy**: Magpie checks the direct TCP peer IP rather than `X-Forwarded-For`, so behind Fly Proxy it observes Fly's edge/proxy peer IP instead of the client's IP.
