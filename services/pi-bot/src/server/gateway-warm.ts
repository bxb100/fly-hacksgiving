import { setTimeout as sleep } from "node:timers/promises";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000;

export interface WarmMagpieGatewayOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly retryDelayMs?: number;
  readonly attemptTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface WarmMagpieGatewayResult {
  readonly ok: boolean;
  readonly attempts: number;
  readonly durationMs: number;
  readonly status?: number;
  readonly error?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.name === "AbortError" ? "request aborted" : error.message;
  }
  return String(error);
}

function buildGatewayProbeUrl(gatewayUrl: string): string {
  const parsed = new URL(gatewayUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`unsupported protocol: ${parsed.protocol}`);
  }
  // Probe from the gateway root regardless of chat protocol version suffix (`/v1`, `/v1beta`).
  parsed.pathname = parsed.pathname.replace(/\/+$/, "").replace(/\/(?:v1|v1beta)$/, "") + "/v1/models";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/**
 * Best-effort wake-up request for `magpie-gateway`.
 *
 * Probes `GET /v1/models` so Flycast traffic traverses Fly Proxy and `ingress-guard`'s
 * API path (`127.0.0.1:3425`), waking a suspended Machine and confirming the API gateway
 * listener is up. Any HTTP response below 500 means the gateway is reachable; 502/503/504
 * means the proxy or ingress guard is still waiting for the upstream process.
 */
export async function warmMagpieGateway(
  gatewayUrl: string,
  options: WarmMagpieGatewayOptions = {},
): Promise<WarmMagpieGatewayResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const attemptTimeoutMs = Math.max(1, options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  let url: string;
  try {
    url = buildGatewayProbeUrl(gatewayUrl);
  } catch (error) {
    return {
      ok: false,
      attempts: 0,
      durationMs: Date.now() - startedAt,
      error: `invalid gateway URL: ${errorMessage(error)}`,
    };
  }

  let attempts = 0;
  let status: number | undefined;
  let lastError: string | undefined;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        attempts,
        durationMs: Date.now() - startedAt,
        ...(status !== undefined ? { status } : {}),
        error: "aborted",
      };
    }

    attempts += 1;
    const attemptMs = Math.max(1, Math.min(attemptTimeoutMs, deadline - Date.now()));
    const attemptController = new AbortController();
    const timer = setTimeout(() => attemptController.abort(), attemptMs);
    const onAbort = () => attemptController.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal: attemptController.signal,
        headers: { "User-Agent": "pi-bot-gateway-warmup" },
      });
      status = response.status;
      await response.body?.cancel().catch(() => undefined);
      if (response.status < 500) {
        return {
          ok: true,
          attempts,
          durationMs: Date.now() - startedAt,
          status,
        };
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = errorMessage(error);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await sleep(
      Math.min(retryDelayMs, remainingMs),
      undefined,
      options.signal ? { signal: options.signal } : undefined,
    ).catch(() => undefined);
  }

  return {
    ok: false,
    attempts,
    durationMs: Date.now() - startedAt,
    ...(status !== undefined ? { status } : {}),
    ...(lastError !== undefined ? { error: lastError } : {}),
  };
}
