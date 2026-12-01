# Pi-Bot PR #13 Agent Stall Diagnosis (2026-12-01)

Status: diagnosis complete; the minimal fixes are deployed as pi-bot v20 and verified end-to-end by job 39, which created PR #15.

## Summary

PR #13 itself is healthy: it is `OPEN`, `MERGEABLE`, `CLEAN`, and its CI checks pass. The execution failures came from four independent layers in the pi-bot pipeline, not from the pull request:

1. A stale `output.json` was replayed for three jobs before output identity checks were deployed.
2. A stale `placed` submission and running generation from an interrupted job blocked later requests in the durable thread session.
3. After those stale artifacts were cleared, job 30 made real phase-one progress but its model streams failed with `read ECONNRESET`. Later probes showed `group/auto` routing to `deepseek/deepseek-flash` with HTTP 200 responses, so the failures were transient connection or gateway-suspend incidents rather than a permanently unavailable model route.
4. PR conversation tasks may only publish to the PR head branch. Phase one was planned as a new stacked branch (`pi-bot/issue-12-policy`), so a successful implementation still could not have created the stacked PR through `github_publish_changes`.

## Timeline (UTC)

| Time | Event |
| -- | -- |
| 16:48 | Job 25 merged `按照三阶段先做阶段一` and `继续`. It failed after 31 seconds with `write failed with status 503` and left submission `gh-e2361352...` in `placed` state with a running generation. |
| 17:04 | Job 26 failed with a Sprites `500 Internal Server Error` HTML response. |
| 17:56-18:07 | Jobs 27, 28, and 29 completed but posted the same old `gh stack` completion text. These were stale `output.json` replays, not new work. |
| 18:26:43 | User posted `先做阶段一`, creating job 30. |
| 18:26:47-18:37:55 | Job 30 actually executed for 665 seconds. The agent inspected the repository and started planning the policy layer, then the model stream failed four times. The job ended with `Agent execution timed out`. |
| 21:28:39 | pi-bot v20 released with the runner fixes: output identity checks, SQLite sidecar cleanup, model fail-fast, and stacked child publishing. |
| 23:41:56 | User posted `/pi 先做阶段一`, creating job 39. |
| 23:56:57 | Job 39 opened PR #15 as a stacked child of `pi-bot/issue-12`. |
| 23:58:53 | Job 39 finished `done` (1,015,177 ms); PR #13 received the success comment. |

## Evidence

### Stale output replay

Jobs 27, 28, and 29 all returned the identical comment that had already been posted for the earlier `gh stack` request. The runner used to write `output.json` without job identity, and the control plane accepted any parseable `success: true` result. The current working tree tags output with `deliveryId`, `jobId`, and `attempt`, and the async dispatch/reconcile paths call `parseMatchingOutputJson(..., { requireIdentity: true })`.

The synchronous finalization path still calls `parseMatchingOutputJson` without `requireIdentity`; it only checks identity fields when present. This is safe with the current runner because the runner now always writes `deliveryId`, but the sync path is weaker than the async path.

### Stale durable session

At job 29 time, `/data/threads/bxb100__fly-hacksgiving__16b125a6__13.sqlite` contained:

- submission `264` (`gh-e2361352...`, job 25) in `placed` state;
- generation task `324` still in `running` state;
- later submissions queued behind the abandoned run.

The session restored by later jobs therefore resumed old work instead of the new prompt. This was the direct cause of the repeated stale behavior between 17:56 and 18:07.

The session is now clean after job 30:

- no non-terminal tasks;
- submissions `264`, `345`, and `365` are all `unanswered`;
- maximum committed entry is `383`.

The stale-session blocker has therefore cleared itself, but the code path that produced it has not been hardened.

### Model upstream failure during job 30

The last entries from the thread-13 session show real phase-one work:

- entry `374`: `git branch -a` shows only `main` and `pi-bot/issue-12`;
- entry `376`: the agent explicitly notes that the environment only allows pushing `pi-bot/issue-12`, so creating a new stacked PR is restricted;
- entry `378`: the agent reads `gh stack init --help`.

Entries `380` through `383` are four empty assistant messages, each with `stopReason: "error"` and `errorMessage: "terminated: read ECONNRESET"`, with durations of roughly 50-59 seconds. Generation task `379` terminated as failed with `reason: model_error`.

The gateway logs corroborate upstream instability:

- `18:02:46 gateway: pi's call to group/auto on relayfor failed: 200 after 1m11.448s: Upstream request failed`;
- `18:27:55-18:31:36` repeated masking warnings where the local model read only 50-67 of 93-100 texts before the 2-second deadline;
- the gateway machine auto-suspended between requests.

The masking deadline is a latency issue handled by rules. The `group/auto` failure was fatal during job 30 because the runner retried the generation and then exhausted its 600-second deadline.

### Model availability probe

After the v18 deploy, jobs 32, 34, and 35 failed with `terminated: read ECONNRESET`, while job 33 failed with an Evomap HTTP 400. A direct probe from the pi-bot Machine found:

- `relayfor/gpt-6.2-sol` returns HTTP 402 `insufficient_quota`, so the relayfor side of `group/auto` is exhausted rather than merely slow.
- `deepseek/deepseek-v4-pro` returns HTTP 200 in about 1.5 seconds and emits a valid OpenAI `tool_calls` response.
- `deepseek/deepseek-flash` returns HTTP 200 in about 1 second and also emits valid `tool_calls`.
- `google-vertex/gemini-4-carbon` did not answer within the 25-second probe timeout.

The gateway routing log for job 38 showed every `group/auto` request going to `deepseek/deepseek-flash` with HTTP 200 responses in roughly 3.5-17 seconds, and job 39 completed on the same `group/auto` model. Model selection was therefore not the root cause; the `ECONNRESET` failures were transient connection, proxy, or gateway-suspend incidents, not a permanently unavailable route.

### Timeout configuration and the 3-second observation

The "3-second timeout" in the Antigravity files is not a pi-bot model timeout. Those captures are `fly logs` outputs: `machine became reachable in 3.324050767s` (conversation `fda599fe-c6bc-45a2-9905-1a0c795bc498`, step 185) and `3.478380159s` (conversation `8cc7b824-b99c-4eb5-a48e-0b3acf317455`, step 17) record the cold start of pi-bot Machine `82d337c7051768` after an auto-stop/restart. The same captures show Magpie Machine `286d5e2b3361e8` reachable in 7-10ms, so the 3s figure is control-plane cold start, not model latency.

Current pi-bot timeout settings:

- `services/pi-bot/src/runner/agent.ts:930`: pi-ai request `timeoutMs: 120_000` (HTTP request timeout; stream idleness on WebSocket transport) and provider/SDK `maxRetries: 2` inside one attempt.
- `services/pi-bot/src/runner/agent.ts:931`: durable generation retry policy `maxRetries: 3`, `baseDelayMs: 1000`.
- `BOT_IDLE_TIMEOUT_SECONDS` default `300`: abort only when there is no forward progress for five minutes.
- `BOT_MAX_RUNTIME_SECONDS` default `0`: no wall-clock limit.
- `PI_BOT_LEASE_SECONDS` default `900`: job lease heartbeat window.
- `BOT_SPRITE_MAX_RUN_AFTER_DISCONNECT` default `24h`.

A 3-second cold start is therefore well below the model request timeout and does not require a config change. The separate gateway concern is `magpie-gateway` auto-suspend: the Machine suspended at 23:49:03 during job 39 and resumed at 23:49:22 without failing the job, but `min_machines_running = 1` avoids that class of interruption at the cost of one always-running 1 GB Machine. `services/magpie/fly.toml` carried that setting only in the working tree until release v5; `fly config show -a magpie-gateway` now reports `min_machines_running: 1` and `http_options.idle_timeout: 600` for the deployed app.

### Publish branch conflict

For a pull-request conversation, `orchestrator.ts` sets:

```ts
allowedPublishBranch = pr.isFork ? null : pr.headRef;
```

For PR #13 the allowed branch is `pi-bot/issue-12`. The runner rejects any other `branchName` in `github_publish_changes`, and the agent prompt also says to push only to the allowed branch. The planned phase-one branch `pi-bot/issue-12-policy` does not exist remotely and cannot be published through the tool. Remote branches currently contain only `pi-bot/issue-12`, `pi-bot/issue-9`, and `pi-bot/magpie-sync`.

This is a design conflict for "create a stacked PR from a PR conversation". The working-tree fix now accepts strict child branches of the allowed head branch, and it was deployed in v20: job 39 pushed `pi-bot/issue-12-policy` and opened PR #15 against `pi-bot/issue-12`.

## Recommended Fixes

Priority order:

1. Allow stacked child branches from a PR thread. Permit branch names that are strict children of the allowed PR head branch (for example, `pi-bot/issue-12-policy`), create the PR with `base = allowedPublishBranch`, and continue to forbid pushes to the default branch. Add tests for allowed children, sibling branches, and the default branch.
2. Stabilize the model path. Keep `magpie-gateway` warm and add a gateway fallback for the exhausted `relayfor` provider. The runner-side fail-fast is implemented, so repeated `model_error` results surface quickly instead of consuming the full task deadline.
3. Clear SQLite sidecars when replacing sessions. `rebuildBaseSnapshot` and the restore path remove `session.sqlite` but not `session.sqlite-wal` / `session.sqlite-shm`. `pullAndPersistSession` atomically replaces the host database but also leaves old sidecars. Clear all three files when installing a session.
4. Recover abandoned submissions automatically. Detect `placed` submissions with no live task after restore, abort them, and start the new request cleanly. The current incident resolved itself only because job 30 eventually timed out.
5. Make output identity mandatory in the synchronous path as well, matching the async dispatch and reconcile paths.

## Implemented Minimal Fixes

The approved "A" scope is implemented in the working tree:

1. Stacked child publishing: `resolvePublishTarget()` accepts the allowed PR head branch and direct children named `<allowed>-<name>`. The publish tool and the native git guard share the same policy. A stacked child opens its PR against the allowed parent branch; the default branch remains forbidden. The runner also skips the final auto-publish fallback when the worktree is not on the allowed branch, so a `gh stack` child branch cannot be accidentally replayed onto the PR head.
2. Session sidecars: base snapshot rebuilds and checkpoint restores now remove `session.sqlite-wal` and `session.sqlite-shm` together with `session.sqlite`. Host-side session reads and atomic session pulls remove stale sidecars as well.
3. Model fail-fast: the runner polls `pi.live` during a submission wait. It aborts and reports `Model request failed after N attempts: ...` after three consecutive generation retries, or immediately when `runFailure.reason` is `model_error`. A repeated `ECONNRESET` no longer has to consume the full 600-second task deadline.

Tests added or extended:

- `services/pi-bot/test/git-workspace.test.ts`: stacked child publish, parent ref isolation, sibling/nested rejection, and publish target resolution.
- `services/pi-bot/test/agent.test.ts`: repeated model retry errors fail quickly instead of hitting the task deadline.
- `services/pi-bot/test/orchestrator.test.ts`: Sprite and host SQLite sidecars are removed during snapshot/dispatch and session pull.

Validation: `vitest run` passes 55 tests across 11 files; `npm run build` passes.

## Final Execution (2026-12-01)

- `pi-bot` release v20 was built at 2026-11-30T21:28:39Z. The deployed `/app/dist/runner/agent.js` SHA-256 matches the local build, so job 39 ran the fixed code.
- Job 39 ran from 2026-11-30T23:41:56Z to 23:58:53Z (1,015,177 ms) and finished `done` via callback.
- At 23:56:57Z the bot opened PR #15, `feat(pi-bot): centralized Magpie policy layer (phase 1)`, with base `pi-bot/issue-12` and head `pi-bot/issue-12-policy`. It contains three commits: `0fc9345`, `6849050`, and `f189528`.
- PR #15 CI checks (`infra`, `ingress-guard`, `pi-bot`) all pass.
- PR #13 received the success comment at 23:58:52Z describing the stacked PR.

The pipeline is verified end-to-end: a PR conversation can publish a strict child branch and open a stacked PR against the PR head.

### Magpie Warm Gateway Deployment (2026-12-01)

- `magpie-gateway` release v5 was deployed at 2026-12-01T04:22Z from `services/magpie/fly.toml` with `min_machines_running = 1` and `http_options.idle_timeout = 600`.
- Machine `286d5e2b3361e8` restarted on image `deployment-01M8QXBBAW1EEV4XK6KA555W5F`. The gateway then served its normal web sign-in response (HTTP 401 without `MAGPIE_WEB_KEY`), so the upstream was healthy.
- A status check at 2026-12-01T04:30Z, after the six-minute idle window that previously triggered suspension, still reported the Machine `started`; no autosuspend entries appeared after the deploy.

## Retry Outcome

The retry after v20 succeeded; no further trigger is required for phase one. Phase two has not been started.

### Phase-Two Retry and Fly Proxy TCP_USER_TIMEOUT (2026-12-01)

After the warm-gateway deploy, a phase-two retry on PR #15 (job 40) failed after 728,707 ms with `Model request failed after 3 attempts: terminated: read ECONNRESET`.

The Magpie `usage.jsonl` rows for the failing attempts carry `status: 200` and final `stop: tool_calls`; their `response_id` values match the `pi.assistant` entries in the thread session (`a2d2377a-...`, `51ac57e9-...`, `22044d0b-...`). Magpie therefore received the full upstream reply and wrote the complete SSE body (1.3-3.0 MB per response), while the runner's HTTP client saw `read ECONNRESET`. This rules out upstream failure and Magpie suspension.

The transport-level cause is Fly Proxy's non-configurable 30-second `TCP_USER_TIMEOUT`. When the client stops draining its socket long enough for the TCP receive window to collapse to zero for 30 seconds, Fly Proxy resets the connection; `http_options.idle_timeout = 600` governs a different timer and does not help (Fly.io community report, 2026-10: https://community.fly.io/t/fly-proxy-resets-a-stalled-http-stream-after-30s-on-edge-and-flycast-hops-http-options-idle-timeout-has-no-effect/28755). A 30 MB slow download from the Sprite over normal internet completed in 97.6 seconds, so the Sprite's general egress path has no such cap; the reset is specific to the Fly Proxy hop.

The fix is to connect model clients directly over 6PN and bypass Fly Proxy:

- `services/pi-bot/fly.toml` now sets `MAGPIE_GATEWAY_URL = "http://magpie-gateway.internal:3425"`.
- `magpie-gateway` keeps `min_machines_running = 1`, so direct `.internal` connections do not need Fly Proxy auto-start.
- A Sprite probe confirmed `http://magpie-gateway.internal:3425` resolves to the Magpie Machine's `fdaa:...` address and returns the gateway's normal `401` without a key.

The 3-second `machine became reachable` observation is unrelated: it is the cold-start time of the `lemon-pi-bot` Fly Machine, not model latency, and is far below the 120-second model stream timeout.

## Job 41 Idle-Watchdog Abort and Phase-Two Completion (2026-12-01)

Job 41 (`263a0dd4`, PR #15 continuation) ran for 1,695,148 ms and failed with `Agent execution timed out (no progress for 300s (active tools: bash))`. The failing command was a loop of four full `test/orchestrator.test.ts` runs; the runner's watchdog derives progress from `pi.live` entries and streamed tool output, so a silent bash command that exceeds 300 seconds is indistinguishable from a stall. The bash tool itself allows 900 seconds per command, making the default `BOT_IDLE_TIMEOUT_SECONDS=300` shorter than a single legitimate tool call.

`services/pi-bot/fly.toml` now sets `BOT_IDLE_TIMEOUT_SECONDS = "1200"` (above the 900-second tool timeout). The value was deployed as pi-bot release v22 at 2026-12-01T05:48Z and the dispatched job payload reported `timeoutSeconds: 1200` / `idleTimeoutSeconds: 1200`.

A retry exposes a related recovery gap: job 42 restored the checkpointed Sprite workspace and therefore lost job 41's uncommitted tracked edits; only files created as untracked files survived at first inspection. The retry reimplemented the lost edits from the design in the conversation. Failed jobs should checkpoint their workspace (or commit WIP to a temporary ref) before the orchestrator restores a base snapshot.

Job 42 (`fbeb9264`, PR #15 continuation) finished `done` after 2,062,401 ms (34.4 minutes) and created stacked PR #17:

- PR: https://github.com/bxb100/fly-hacksgiving/pull/17
- Base: `pi-bot/issue-12-policy` (PR #15), head: `pi-bot/issue-12-policy-bundle`
- Commit: `b5e7e8dcd2d679b4e27f29e5c133987d899a3b4c`
- CI: `pi-bot`, `ingress-guard`, and `infra` all pass; merge state `CLEAN` / `MERGEABLE`

## Job 43 Sprite Auto-Pause During PR #15 Conflict Resolution (2026-12-01)

After the owner comment `solve this conflict` at 11:00:03Z, job 43 was dispatched at 11:01:40Z to Sprite `pi-bxb100-fly-hacksgiving-16b125a6`, session 66. The control-plane Machine auto-stopped at 11:04:59Z because Fly auto-stop only tracks inbound HTTP traffic.

The runner process did not die. `/var/lib/pi-bot/running.json` recorded `startedAt=11:01:42Z` and `lastProgressAt=11:04:05Z`, then stopped changing while the Sprite was idle. `getSprite` reported `cold`; `listSessions` reported session 66 `isActive=false`; `/proc/66` still existed with 128 MB RSS and the process command was `runner.mjs run-task`. An API read woke the Sprite at 11:21:20Z; `lastProgressAt` resumed at 11:24:08Z and 11:26:13Z. After roughly three more minutes without external activity, the Sprite returned to `cold` and `lastProgressAt` froze again at 11:26:13Z.

Root cause: Fly Sprites pauses to `warm` roughly 30 seconds after its last activity; open TCP connections drop and the VM freezes. Detached sessions, background processes, and outbound model connections do not count as activity. `BOT_SPRITE_MAX_RUN_AFTER_DISCONNECT=24h` only controls how long a detached command may survive a client disconnect; it does not hold the Sprite awake. The runner never registered a Tasks API hold, and `GET /v1/tasks` on `/.sprite/api.sock` returned `{"tasks":[]}`.

The fix is the official Sprites Tasks API (`POST/PUT/DELETE /v1/tasks` over `/.sprite/api.sock`): create a task with a 5-minute expiry at runner start, refresh every 60 seconds, and delete it on exit. `pi-sprite-keepalive` uses the same pattern. A manual `pi-bot-job-43-manual` task with `expire: 10m` was added at 11:32:40Z and extended to `1h` at 11:36:09Z; `lastProgressAt` resumed immediately (11:34:28Z, 11:35:02Z) and continued without external access (11:39:33Z, 11:40:03Z).

Risk: while paused, the control plane's lease (`max(900s, 1200s + 180s)`, 23 minutes) can expire. `isDispatchedJobAliveOnSprite()` falls back to `running.json` plus `kill -0 <pid>` when `listSessions()` reports the detached session inactive, so fresh progress protects the attempt. If progress is older than the lease grace window, reconciliation kills the session and requeues the job; the next attempt restores the base checkpoint and loses uncommitted worktree changes, reproducing the job 41 rollback.

### Implementation (working tree, 2026-12-01)

- `services/pi-bot/src/runner/sprite-task.ts`: Tasks API client over `/.sprite/api.sock`; unique task name `pi-bot-job-<jobId>-<attempt>`, `5m` expiry, 60-second heartbeat, DELETE on exit, best-effort logging, and no-op outside a Sprite.
- `services/pi-bot/src/runner/cli.ts`: starts the hold after `running.json` is written, keeps it alive through `executeAgentTask`, and releases it after the completion callback in the `finally` path.
- `services/pi-bot/test/sprite-task.test.ts`: covers register/refresh/delete, no-op outside a Sprite, and transient-failure retry. `services/pi-bot/test/agent.test.ts` asserts the runner starts and stops the hold for a callback-enabled task.
- Validation: `npm run typecheck`, `npm run build`, and full `npx vitest run` (59/59) pass. Production is still running the old runner image until the next `pi-bot` deploy; job 43 is being kept alive by the manual hold described above.

Job 43 completed successfully at 11:47Z and posted both the conflict-resolution summary and the final branch/commit details to PR #15. The manual `pi-bot-job-43-manual` hold was deleted at 12:05Z.

## Flycast-Only Gateway Routing and Auto-Suspend (2026-12-02)

The gateway was switched back to Flycast-only routing so Fly native auto-suspend can manage cost:

- `services/magpie/fly.toml`: `auto_stop_machines = "suspend"`, `auto_start_machines = true`, `min_machines_running = 0`.
- `services/pi-bot/fly.toml`: `MAGPIE_GATEWAY_URL = "http://magpie-gateway.flycast"`.
- `pi-bot` performs a best-effort gateway warm-up (`GET /v1/models`, 30-second budget) right before syncing the Magpie library during base-snapshot rebuilds and concurrently with post-restore task preparation before runner dispatch, logging the result as `gateway_prewarm`.

A Sprite probe confirmed both names resolve from the Sprite; both returned the gateway's normal `401` without a key:

```text
magpie-gateway.flycast -> fdaa:2:46f0:0:1::5       (Fly Proxy)
magpie-gateway.internal -> fdaa:2:46f0:a7b:6c6:cf29:d77f:2 (Machine)
```

Production verification:

- The gateway started at 16:33:13Z and Fly logged `autosuspending` at 16:38:47Z, then `Virtual machine has been suspended` at 16:38:48Z (~5m35s idle).
- A Flycast request from the existing Sprite resumed the Machine at 16:41:51Z; the request returned the normal `401` in 1.25s, and Fly logged `machine became reachable in 8.5ms` after the snapshot restore.
- A cold Sprite needs its `fly6pn` and `fly6pn-dns` services started before `magpie-gateway.flycast` resolves; `waitForFly6pnReady` performs that step for real jobs.

Tradeoff: model SSE now traverses Fly Proxy. The proxy's non-configurable 30-second `TCP_USER_TIMEOUT` resets a stream when the client leaves its receive window at zero for 30 seconds. The runner must keep draining responses; keeping the gateway warm with direct 6PN avoids this timer but prevents Fly auto-suspend from seeing active traffic.
