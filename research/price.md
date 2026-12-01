# Fly.io Cost Model

Pricing basis and sizing guidance for the apps in this repository, derived from Fly.io's published
rates. This document records prices and models only: no account inventory, invoice, or usage data
belongs here. The Billing page is authoritative for actual spend.

## 1. Plan economics

- The Free plan grants **$5 of usage per month**, renewed on the 1st.
- Crossing that line moves the organization to **Pay As You Go**, and then the **whole month is
  billed at standard rates**. The first cent over the line costs the entire bill, so adding
  always-on compute is a plan change, not a marginal cost.
- Hard limits that shape the design: **3 Machines**, **5GB per volume**, **up to 3 Sprites**
  according to the docs (the Sprites API reports higher running/warm limits; verify), and **no
  dedicated IPv4 or static egress IPs**.
- `fly deploy` creates two Machines per app by default; pass `--ha=false` to stay inside the
  3-Machine limit.
- The first 10GB of volume snapshots per month is free. Builders and registry image storage are
  free.

Purchased credit covers usage above the allowance once the organization is on Pay As You Go; it does
not cover a Sprites plan subscription fee.

## 2. Resource prices

Machine prices are the `iad` base multiplied by the published region markup (`sin` 1.269230769,
`nrt` 1.307692308).

| Item | Price |
| -- | -- |
| Started shared-cpu-1x 256MB | $2.19/mo `iad`; $2.78 `sin`; $2.86 `nrt` |
| Started shared-cpu-1x 512MB | $3.69/mo `iad`; $4.68 `sin`; $4.83 `nrt` |
| Started shared-cpu-1x 1GB | $6.70/mo `iad`; $8.50 `sin`; $8.76 `nrt` |
| Stopped or suspended Machine | $0.15/GB-month of rootfs |
| Volume | $0.15/GB-month |
| Volume snapshots | $0.08/GB-month after the first 10GB free |
| Dedicated IPv4 | $2/month |
| Static egress IP | $0.005/hour, about $3.60/month |
| Egress, Asia Pacific | $0.04/GB |
| Private cross-region, Asia Pacific | $0.015/GB |
| Same-region private traffic (6PN / Flycast) | free |

Shared IPv4 and IPv6 addresses, including a private Flycast address, are not a paid line item.

## 3. Machine and volume costs

Monthly cost of one Machine in `nrt` plus a 1GB volume:

| Configuration | Fixed monthly | Per active hour |
| -- | -- | -- |
| Always on, 256MB | $2.86 + $0.15 = $3.01 | included |
| Always on, 512MB | $4.83 + $0.15 = $4.98 | included |
| Always on, 1GB | $8.76 + $0.15 = $8.91 | included |
| Auto-stop / suspended, 512MB | rootfs ~0.3GB ($0.05) + $0.15 = ~$0.20 | ~$0.0067 |

Two rules drive most of the savings: use the smallest Machine that holds measured RSS, and never keep
a second app warm when it can suspend. Auto-stop is only a cost statement until jobs are safe to
interrupt — Fly stops idle Machines based on proxy traffic, not on background work, so a Machine can
be stopped mid-job. Make jobs detachable, or hold a keep-alive request for the duration of a job,
before relying on it.

Sizing steps: measure deployed RSS before choosing 256MB over 512MB, and keep volumes at the 1GB
minimum so a later scale-up does not require a new volume.

## 4. Sprite cost model

Rates and rules from the official `fly.io/sprites` pricing page. Nothing is per-Sprite: a Sprite that
exists but does nothing costs only its storage.

| Official line | Rate | Billing rule |
| -- | -- | -- |
| CPU Time | $0.0385/CPU-hour | cumulative CPU usage from `cpu.stat` |
| Memory Time | $0.021875/GB-hour | actual memory usage |
| Storage Time, hot | $0.000683/GB-hour, about $0.50/GB-month | storage GB-hours |
| Storage Time, cold | $0.000027/GB-hour, about $0.02/GB-month | storage GB-hours |

Compute is billed only while a Sprite is running; warm and cold are not billed for compute, and
storage is billed in both idle states. Sprites bandwidth is not metered today.

```
cost = CPU_hours x 0.0385
     + RAM_GB_hours x 0.021875
     + hot_storage_GB_hours x 0.000683
     + cold_storage_GB_hours x 0.000027
```

Planning assumptions:

| Run | CPU / RAM / disk | Duration | Compute + hot storage |
| -- | -- | -- | -- |
| Light | 0.5 CPU, 1GB, 2GB | 10 min | about $0.01 |
| Reference run | 0.6 CPU, 1.5GB, 4GB | 20 min | about $0.02 |
| Conservative medium | 1 CPU, 2GB, 4GB | 20 min | about $0.03 |
| Heavy | 4 CPU, 6GB, 8GB | 45 min | about $0.22 |

Thirty 20-minute runs are 10 hours: about **$0.59** of compute at the reference average (0.6 CPU,
1.5GB), or about **$0.85** under the conservative 1 CPU / 2GB assumption. Storage is separate and
depends on how long the workspace stays warm:

| Stored data | Warm ($0.50/GB-month) | Cold ($0.02/GB-month) |
| -- | -- | -- |
| 2GB | $0.98/month | $0.04/month |
| 5GB | $2.46/month | $0.10/month |
| 10GB | $4.92/month | $0.19/month |

A Sprite pauses about 30 seconds after its last activity; warm keeps the memory snapshot, cold drops
it, and a Sprite can fall from warm to cold on its own. Checkpoints are copy-on-write in object
storage and billed for the blocks kept, so pruning matters but stays cheap compared with keeping a
Sprite warm.

Practical estimate: **about $0.6-0.7 per repository per month** for 30 twenty-minute runs at the
reference average, or **$0.9-1.0** under the conservative full-core assumption, plus $0.04-0.10 of
cold storage for a 2-5GB workspace. A heavy month (30 heavy runs) is about $6.5 of compute per
repository.

Bundled Sprites plans are priced well above this project's expected usage, so pay-as-you-go is
cheaper than any subscription tier.

Free-plan capacity check: the docs say up to 3 Sprites, which caps the bot at three repositories
unless the account limit is higher.

## 5. Incremental cost scenarios

Per-project cost, excluding unrelated apps in the same organization:

| Scenario | Monthly |
| -- | -- |
| `pi-bot` auto-stop (~15h) + suspended gateway + one Sprite | about $1.2 |
| `pi-bot` auto-stop (~60h) + suspended gateway + two Sprites | about $2.1 |
| `pi-bot` always on, 512MB + suspended gateway + one Sprite | about $5.9 |
| `pi-bot` always on, 512MB + suspended gateway + two Sprites | about $6.5 |
| `pi-bot` always on, 512MB + gateway always on + one Sprite | about $14.5 |
| `pi-bot` always on, 1GB + gateway always on + two Sprites | about $19.1 |

Sprite rows use the $0.65 per repository average; under the conservative $0.9 assumption each Sprite
adds about $0.25. Add any unrelated app in the organization to compare against the $5 allowance.

## 6. Optimization rules, ranked

1. **Decide the billing mode first.** Free plan or Pay As You Go. Because of the cliff the difference
   is $0 versus the full monthly usage; do not add always-on compute by accident.
2. **Let the gateway suspend.** `auto_stop_machines = "suspend"` and `min_machines_running = 0`; a
   suspended Machine costs a fraction of a warm one. The resume path is fast enough for a webhook
   bot, so no warm-up ping is needed.
3. **Size `pi-bot` deliberately.** The control plane does not run the agent; Node, SQLite and per-job
   session buffers fit in 512MB, and 256MB is plausible after measuring RSS.
4. **Do not rely on auto-stop until jobs are detachable.** Budget for an always-on Machine until the
   session detach work lands, or hold a keep-alive during a job.
5. **Keep Sprites cold.** Never keep a warm pool: storage differs by about 25x ($2.46/GB-month warm
   versus $0.10/GB-month cold). Create one Sprite per repository on demand, delete idle ones, and
   prune checkpoints to the base per environment hash.
6. **Avoid paid networking on purpose.** Dedicated IPv4 and static egress are unnecessary and
   unavailable on the Free plan. Verify Flycast/IPv6 billing on the invoice.
7. **Keep the apps in the same region.** Same-region private traffic over Flycast is free; Sprites
   reach the gateway over the public internet, so gateway egress is $0.04/GB in Asia Pacific. Model
   traffic is small, but keep the gateway key protected so it cannot be used as an open proxy.
8. **Stay inside the storage allowances.** Keep volumes at the 1GB minimum and prune sessions and
   jobs so they never grow toward the 5GB cap.
9. **Consider the region last.** `iad` is about 24% cheaper than `nrt` for the same Machine, but it
   adds latency to Asia and may add cross-region egress. Decide from measured latency, not price.
10. **Do not add a second control-plane Machine.** The control plane is single-writer by design; a
   second Machine needs a shared queue and a distributed lease.

## 7. Recommended profiles

**A. Free-plan profile (experimentation, one repository)**

- `pi-bot` auto-stop at 512MB, with a keep-alive during a job or detached sessions first.
- Gateway suspended.
- One Sprite, created on demand, cold when idle, pruned.
- Budget: about $1-2/month for this project, leaving room under the $5 allowance.
- Risk: any additional app or a busy month crosses $5 and the whole bill goes to Pay As You Go.

**B. Predictable profile (installed on a public repository)**

- `pi-bot` always on at 512MB, or 256MB after measuring RSS; 1GB volume.
- Gateway suspended.
- One Sprite per active repository, cold when idle.
- Budget: about $5.9/month for one repository, about $6.5/month for two. This is Pay As You Go, and
  purchased credit stretches it by roughly a year at the 512MB level.

**C. Avoid**

- Gateway always on, `pi-bot` at 1GB, warm Sprites, dedicated IPv4 or static egress, a second
  control-plane Machine, or two Machines per app.

## 8. Guardrails and monthly check

- Check the Billing -> Usage page at the start of each month; the Free plan grants a new $5 on the
  1st and emails when $1 of the allowance is left.

- Keep `fly deploy --ha=false` for both apps.

- Keep volumes at 1GB.

- Inventory commands for a reproducible review:

    ```sh
    fly apps list
    fly machine list -a <app> --json
    fly volumes list -a <app>
    fly volumes snapshots list <volume-id> -a <app>
    fly ips list -a <app>
    sprite list --json
    ```

- Prefer a scripted `mise run cost:report` task over hand-collected records.

- Configure a spend alert if one is not already set. Fly does not provide a hard spending cap; the
  Free plan's cliff is not a cap.

## 9. Open questions

1. Actual invoice and usage breakdown. Billing endpoints are not exposed through the CLI token, so
   the dashboard is the only authoritative source.
2. Egress, which is not visible from the CLI and is the variable most likely to cross the $5 line.
3. Whether purchased credit expires — the API reports a balance but not an expiry.
4. Free-plan Sprites limit: 3 in the docs versus the higher limit reported by the Sprites API.
5. Whether the Sprites account bills to the same organization as the Fly apps.
6. Actual `pi-bot` RSS and rootfs, to justify 256MB versus 512MB.
7. Whether Fly auto-stops `pi-bot` while a job is running. Test with a long job before relying on
   auto-stop.

## 10. Sources

- Fly.io resource pricing: <https://fly.io/docs/about/pricing/>
- Fly.io Free plan: <https://fly.io/docs/about/free-plan/>
- Fly.io billing: <https://fly.io/docs/about/billing/>
- Cost management: <https://fly.io/docs/about/cost-management/>
- Sprites pricing: <https://fly.io/sprites>
- Sprites lifecycle and billing: <https://docs.fly.io/sprites/concepts/lifecycle.md>
- Sprites checkpoints and storage: <https://docs.fly.io/sprites/concepts/checkpoints.md>
