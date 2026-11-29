import { setTimeout as sleep } from "node:timers/promises";

export interface FetchRetryOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly retryUnsafe?: boolean;
  readonly signal?: AbortSignal;
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);

function parseRetryAfterMs(headerVal: string | null, maxDelayMs: number): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Math.min(maxDelayMs, Math.max(0, secs * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxDelayMs, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

function backoffDelayMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exp = baseDelayMs * 2 ** (attempt - 1);
  const jitter = Math.floor(Math.random() * Math.max(50, Math.floor(exp * 0.25)));
  return Math.min(maxDelayMs, exp + jitter);
}

/**
 * Execute an HTTP `fetch` call with per-attempt timeout (`AbortSignal.timeout`)
 * and bounded jittered retries on transient 408/429/5xx responses or network errors.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  options: FetchRetryOptions = {},
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 15_000;

  const method = (init.method ?? "GET").toUpperCase();
  const canRetryMethod = IDEMPOTENT_METHODS.has(method) || options.retryUnsafe === true;
  const effectiveMaxAttempts = canRetryMethod ? maxAttempts : 1;

  let lastError: unknown;

  for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const response = await fetchImpl(url, {
        ...init,
        signal: combinedSignal,
      });

      if (
        !response.ok &&
        RETRYABLE_STATUSES.has(response.status) &&
        attempt < effectiveMaxAttempts
      ) {
        const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"), maxDelayMs);
        await response.body?.cancel().catch(() => undefined);
        const delayMs = retryAfter ?? backoffDelayMs(attempt, baseDelayMs, maxDelayMs);
        await sleep(delayMs, undefined, options.signal ? { signal: options.signal } : undefined);
        continue;
      }

      return response;
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted || attempt >= effectiveMaxAttempts) {
        throw error;
      }
      const delayMs = backoffDelayMs(attempt, baseDelayMs, maxDelayMs);
      await sleep(delayMs, undefined, options.signal ? { signal: options.signal } : undefined);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Scrub credentials, bearer tokens, and private keys from text before logging
 * or posting errors to public GitHub comments.
 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/sk-magpie-key-[A-Za-z0-9_-]+/g, "sk-magpie-key-[REDACTED]")
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, "gh_[REDACTED]")
    .replace(/x-access-token:[^\s@"']+/gi, "x-access-token:[REDACTED]")
    .replace(/([?&]env=)[^&\s)"']+/gi, "$1[REDACTED]")
    .replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(
      /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
      "[REDACTED PRIVATE KEY]",
    );
}
