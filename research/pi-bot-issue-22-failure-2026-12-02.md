# Pi-Bot Issue #22 Failure Diagnosis (2026-12-02)

Status: diagnosis complete. Issue #22 is blocked by a poisoned durable thread session, not by its implementation scope.

## Summary

Six `/pi` attempts on `bxb100/fly-hacksgiving#22` failed between 14:16 and 21:48 UTC. The first attempt triggered a runaway model response on turn 27 (entry 141): `group/auto` (served by `zai/glm-5.3-flash`) hit its 128,000-token output ceiling while emitting 0 thinking blocks and 4,694 tool calls (4,663 identical `sed -n '84,84p' ...` calls). Upstream `api.z.ai` reported `reasoning: 127,999`, but cross-checking the stored content, other zero-thinking turns, and SSE byte counts proves that is an upstream `reasoning_tokens` accounting bug (`output - 1` whenever no thinking block is emitted); virtually all 128,000 output tokens were the tool calls themselves.

That single response expanded the thread-22 context from roughly 68k to roughly 196k tokens. Every later retry restored the same 2.6 MB durable session and sent ~1.5 MB / ~204k-token prompts. On that payload size, Magpie spends 30-90 seconds masking and sometimes holds requests for more than 32 seconds behind `catalog.loadGen`; the runner's 120-second HTTP timeout cancels each request, its retries pile up, and the job fails after about 18 minutes with `Model request failed after 3 attempts`.

## Timeline (UTC)

| Time | Job | Event |
| -- | -- | -- |
| 14:16:21 | 61 (`eea036d0`) | First `/pi` attempt enqueued. |
| 14:21:06 | 61 | Turn 27 (entry 141): `glm-5.3-flash` starts a 787-second response that emits 128,000 output tokens (0 thinking blocks) and 4,694 tool calls. |
| 14:34:13 | 61 | Runaway response ends with `stopReason=length`. |
| 14:37-14:49 | 61 | Three consecutive 6-minute model failures (3 HTTP attempts x 120s each). |
| 14:55:31 | 61 | Job fails: `Request timed out.: This operation was aborted (20)`. |
| 18:30:45 | 62 (`fb045974`) | Retry fails in 43 seconds with `relay upstream unavailable` (transient provider route). |
| 20:01-20:19 | 63 (`172cb850`) | Retry fails with 504 `magpie held this request for 32s without routing it to any provider`. |
| 20:26-20:38 | 64 (`96c4666e`) | Retry fails with 502 `magpie upstream is starting or unavailable`. |
| 20:44-21:01 | 65 (`25fd7576`) | Retry fails with `Request timed out`. |
| 21:26-21:48 | 66 (`fea51398`) | Retry fails with `Request timed out`; first two model calls succeed in 46s and 93s, the third exceeds 120s. |

All six jobs used session revision 5 for issue 22 (`/data/threads/bxb100__fly-hacksgiving__16b125a6__22.sqlite`, 2.6 MB, 101 entries).

## Evidence

### Runaway response

Entry 141 (27th assistant turn) of thread 22:

- timestamp: `2026-12-02T14:21:06.120Z` (Magpie `route_id: 1796144949113`, `responseId: 2026120222210840c3420791d742a3`)
- duration: 787,335 ms (Magpie: 786,445 ms)
- usage: input 1,884, output 128,000, cache read 66,368; upstream reported `reasoning: 127,999` (accounting bug — see below)
- stop reason: `length`
- content: 1 text block (106 chars), **0 thinking blocks**, and 4,694 tool calls (380,692 chars of names/arguments), 4,663 of them exactly
  `sed -n '84,84p' services/pi-bot/src/runner/github-connector.ts`

The agent had just applied its first edit to `github-connector.ts` (entry 137/139); it then emitted a short status sentence and entered a runaway multi-tool-call stream without stopping.

### Why the tool calls are identical

This is model-side repetition collapse, not a duplicate serialization bug:

- The 4,694 calls have 4,694 distinct `call_*` IDs and 32 distinct `(name, arguments)` entries.
- The first 29 distinct `bash` commands start with repo/test checks (`sed -n '600,616p' ... agent.ts`, `cat .gitignore`, `npx tsc --noEmit`, etc.) and then narrow down a `sed` range on `github-connector.ts` (`82,120p` → `84,105p` → ... → `84,85p`).
- After that, `sed -n '84,84p' services/pi-bot/src/runner/github-connector.ts` repeats 4,663 times. The last two entries are truncated/unparseable calls at the 128k output ceiling: an `edit` call targeting `agent.ts` and a 4,664th `sed -n '84,84p' services/pi` call.
- `pi-ai` merges streaming deltas by tool-call `index` and `id`; distinct IDs mean these are separate calls in the provider stream, not one call emitted repeatedly by the parser.
- The provider reported `stop: length` with 128,000 output tokens, so generation continued until the model's output ceiling rather than stopping at a tool-call boundary.

### Why `reasoning: 127,999` is an upstream accounting bug (not a reasoning loop)

Entry 141 did **not** spend 127,999 tokens on reasoning; `api.z.ai` systematically misreports `completion_tokens_details.reasoning_tokens = completion_tokens - 1` whenever `glm-5.3-flash` emits no `reasoning_content`, and `pi-ai` (`openai-completions.js`) forwards that field verbatim:

1. **Arithmetic impossibility:** If 127,999 of 128,000 tokens were reasoning, the 106-char text block plus 4,694 tool calls (380,692 chars of names/arguments) would have to fit in **1 token**. At ~3.0 chars/token (matching other tool-only turns in this thread), the tool calls alone account for ~127k–128k tokens.
2. **Zero thinking blocks stored:** Entry 141's `content` has `{ text: 1, toolCall: 4694 }` and `0` thinking chars, whereas all 25 turns in thread 22 that actually reasoned preserve their `type: "thinking"` blocks.
3. **7/7 deterministic reproduction in thread 22:** Every zero-thinking `glm-5.3-flash` turn in this thread reports `reasoning = output - 1`: entries 23 (`46/47`), 93 (`29/30`), 97 (`20/21`), 117 (`61/62`), 125 (`28/29`), 133 (`23/24`), and 141 (`127,999/128,000`). By contrast, turns with actual thinking blocks report proportional reasoning counts (~4.2–4.4 chars/token, e.g. entry 137: `thinkChars = 79`, `out = 1,808`, `reasoning = 19`).
4. **Downstream SSE byte count:** Magpie recorded `down_bytes = 1,730,295` (~1.73 MB). Normal token-by-token reasoning streams from `glm-5.3-flash` average ~190–200 bytes/token (e.g. `route_id 1796144949101`: 1,328 reasoning tokens → 274 KB), so 127,999 reasoning tokens would require ~24 MB. Actual `down_bytes` matches 4,694 tool-call frames (~369 bytes/call).

### Why `MAGPIE_MODEL_MAX_TOKENS` (16,384) did not cap the response

`pi-ai`'s `buildBaseOptions` (`simple-options.js`) *does* pass `model.maxTokens` (16,384) into the request. However, `services/pi-bot/src/runner/provider.ts` registers provider `magpie-gateway` with `baseUrl: http://magpie-gateway.flycast/v1` and omits `model.compat`. `pi-ai`'s `detectCompat()` therefore cannot detect z.ai and defaults `maxTokensField` to `"max_completion_tokens"` (instead of `"max_tokens"`, which `pi-ai` explicitly uses for `isZai`). `api.z.ai` ignores `max_completion_tokens` and falls back to `glm-5.3-flash`'s 128,000-token ceiling.

### Context growth

Thread 22 usage totals across all entries: 2,233,194 prompt tokens, 147,411 output tokens, 2,399,358 total tokens. After entry 141, the per-request payload was approximately 204k input tokens and 1.5 MB of JSON. Magpie's own log for this thread reports `up_bytes: 1,569,502` and `masking_ms: 33,140-84,078`.

### Magpie request pile-up

The failing retries all show the same trace:

- Magpie `usage.jsonl` records only two successful model calls in job 66: 204,452 input tokens in 46.2s and 204,644 input tokens in 93.5s.
- Every later attempt is cancelled by the client every 120 seconds (`ingress-guard upstream error (POST /v1/chat/completions): context canceled`).
- `/config/cache/magpie/held/` contains five reports from 20:29-20:52. Each reports a 1.5 MB request body held for 33-35 seconds with 4-15 requests in flight, while the goroutine sits in `catalog.loadGen` or JSON price parsing.

This is a gateway-side latency problem at large request sizes, not a provider-authorization problem.

### Runner retry amplification

`services/pi-bot/src/runner/agent.ts` configures:

- `stream: { timeoutMs: 120_000, maxRetries: 2 }` (three HTTP attempts per generation)
- `retry: { enabled: true, maxRetries: 3, baseDelayMs: 1000 }` (three generation attempts)
- `MODEL_ERROR_ABORT_ATTEMPTS = 3`

So a single stalled generation consumes about 18 minutes before the fail-fast path reports `Model request failed after 3 attempts`, matching the observed job durations.

### Lost work between attempts

The first edit to `services/pi-bot/src/runner/github-connector.ts` was applied successfully in entry 139, but entry 188 shows a clean worktree after retry. A retry restores the base checkpoint and does not preserve uncommitted tracked edits. The same regression was already documented in `research/pi-bot-pr13-agent-stall-2026-12-01.md` for job 41.

## Root Causes

1. **Primary trigger: tool-call repetition collapse + ignored `max_completion_tokens`.** `zai/glm-5.3-flash` emitted 0 thinking blocks and collapsed into a 4,694-tool-call loop that exhausted its 128,000-token ceiling (upstream misreported `reasoning: 127,999` due to a zero-thinking `output - 1` accounting bug). The configured 16,384 `MAGPIE_MODEL_MAX_TOKENS` ceiling failed to apply because `provider.ts` leaves `model.compat` unset, causing `pi-ai` to send `max_completion_tokens` instead of `max_tokens`, which `api.z.ai` ignores.
2. **Primary blocker: poisoned session.** The runaway response remains in thread 22's durable context. Every retry resumes it and sends a ~204k-token prompt, so even a correctly behaving model has little room and high latency.
3. **Amplifier: Magpie large-payload latency.** Masking alone takes 30-90 seconds on the 1.5 MB body; catalog reload parsing holds the `catalog.loadGen` mutex for over 30 seconds under concurrent retries, producing 504 "held" responses.
4. **Transient noise:** `relay upstream unavailable` and `502 upstream is starting or unavailable` are gateway cold-start/provider-route failures. They explain individual retries but not the persistent failure pattern.

### Causality: masking did not cause the repetition

The order is the reverse of that hypothesis:

1. At 14:21:06 the model request was only ~68k tokens / 290 KB (`up_bytes: 289,721`), and masking took **2,069 ms**. The 786-second request was spent generating 128,000 output tokens, not waiting for masking.
2. The model's single response produced 4,694 tool calls and grew the stored context to ~196k tokens.
3. Only after that did retries send ~204k tokens / 1.57 MB; those requests took 33-84 seconds in masking and sometimes >32 seconds waiting on `catalog.loadGen`, causing the 120-second client timeouts and 504s.

Masking is a request pre-processing step. It can delay the start of a model response, but it cannot duplicate tool calls inside a model stream. The repeated tool calls must therefore be an output-side model generation failure; the slow masking is a consequence of the resulting oversized context.

## Recommended Fixes

1. **Reset thread 22 on both control plane and Sprite before any retry.** Archive/delete `/data/threads/bxb100__fly-hacksgiving__16b125a6__22.sqlite*` (and reset the `threads` row in `/data/control.sqlite`) **and** remove `/var/lib/pi-bot/session.sqlite*` inside the Sprite. Deleting only the host file is insufficient because `salvageSessionBeforeRestore` (`services/pi-bot/src/server/sprite-runtime.ts`) copies the Sprite's session back whenever the host file is missing.
2. **Fix `max_tokens` wire compatibility for OpenAI-compatible non-OpenAI upstreams.** In `services/pi-bot/src/runner/provider.ts`, configure `compat.maxTokensField` appropriately (or translate `max_completion_tokens` ↔ `max_tokens` inside Magpie per upstream provider) so `MAGPIE_MODEL_MAX_TOKENS` (16,384) is actually enforced by `api.z.ai` and similar providers.
3. **Abort runaway tool-call streams in `readLiveProgress`.** `services/pi-bot/src/runner/agent.ts` already polls `LiveDoc` (`live.generation?.message?.content`) during streaming. Abort immediately when a single assistant message exceeds a per-message tool-call cap (e.g., 64) or repeats the same `(name, arguments)` call more than a small threshold (e.g., 8), stopping the loop before it inflates and poisons the durable session.
4. **Pin the model instead of `group/auto` for long coding tasks.** Use an explicit model route with known tool-call behavior and a bounded reasoning budget.
5. **Fix or upgrade Magpie's catalog locking.** `catalog.loadGen` parsing provider JSON under a global mutex is a gateway scalability bug; avoid sending 1.5 MB prompts until it is fixed, and add retry backoff above the current 2-minute stream timeout.
6. **Checkpoint WIP before restoring a retry.** Preserve uncommitted tracked changes (temporary ref or patch) so a retry does not silently discard the previous attempt's edits.

## Reference Data

- Control DB: jobs 61-66 for issue 22, all `failed`, all with `remote_session_id = null`.
- Thread DB: `bxb100__fly-hacksgiving__16b125a6__22.sqlite`, 101 entries, 2.6 MB.
- Magpie held reports: `held-20261202-202922-609900987.txt`, `held-20261202-203404-050576616.txt`, `held-20261202-203441-251745964.txt`, `held-20261202-205216-533936177.txt`, `held-20261202-205255-974148040.txt`.
- Related prior incident: `research/pi-bot-pr13-agent-stall-2026-12-01.md`.
