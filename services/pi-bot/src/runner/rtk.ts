import { execFile } from "node:child_process";

import type { BashPrepare } from "@earendil-works/pi-durable/tools";

const DEFAULT_RTK_BINARY = "rtk";
const DEFAULT_RTK_REWRITE_TIMEOUT_MS = 3_000;
const RTK_REWRITE_MAX_BUFFER_BYTES = 1024 * 1024;

/**
 * System prompt guidance informing the agent about transparent `rtk` output condensation.
 */
export const RTK_AGENT_GUIDANCE =
  "Shell commands run via `bash` are transparently proxied through `rtk` to condense verbose output; treat condensed output as authoritative, use `rtk recall <hash>` if a filter prints a recall hint for omitted details, and only re-run with `rtk bypass <cmd>` or `RTK_DISABLED=1 <cmd>` when exact raw output is strictly required.";

export interface RtkBashOptions {
  readonly enabled?: boolean;
  readonly binary?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

interface RewriteResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly spawnErrorCode?: string;
}

function runRtkRewrite(
  binary: string,
  command: string,
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly abortSignal?: AbortSignal;
  },
): Promise<RewriteResult> {
  return new Promise((resolve) => {
    execFile(
      binary,
      ["rewrite", "--", command],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: RTK_REWRITE_MAX_BUFFER_BYTES,
        ...(options.abortSignal ? { signal: options.abortSignal } : {}),
      },
      (error, stdout) => {
        const text = typeof stdout === "string" ? stdout : "";
        if (!error) {
          resolve({ exitCode: 0, stdout: text });
          return;
        }
        const errWithCode = error as NodeJS.ErrnoException & { code?: number | string };
        if (typeof errWithCode.code === "number") {
          resolve({ exitCode: errWithCode.code, stdout: text });
          return;
        }
        resolve({
          exitCode: null,
          stdout: "",
          ...(typeof errWithCode.code === "string" ? { spawnErrorCode: errWithCode.code } : {}),
        });
      },
    );
  });
}

function buildRewriteEnv(
  inheritEnv: boolean,
  baseEnv: NodeJS.ProcessEnv | undefined,
  executionEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {
    ...(inheritEnv ? process.env : {}),
    ...baseEnv,
    ...executionEnv,
  };
  // Prevent inherited host delegation flags from altering `rtk rewrite` approval exit codes.
  delete merged.RTK_REWRITE_HOST;
  merged.RTK_TELEMETRY_DISABLED ??= "1";
  return merged;
}

/**
 * Create a `BashPrepare` hook that transparently rewrites shell commands through `rtk rewrite`.
 *
 * Honors all `rtk rewrite` exit codes (`0` and `3` rewrite, `1` passes through unchanged,
 * `2` enforces pipeline deny messages), scrubs `RTK_REWRITE_HOST`, respects `RTK_DISABLED=1`,
 * and fails open if the `rtk` binary is unavailable or times out.
 */
export function createRtkBashPrepare(options?: RtkBashOptions): BashPrepare {
  const enabled = options?.enabled ?? true;
  const binary = options?.binary ?? DEFAULT_RTK_BINARY;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_RTK_REWRITE_TIMEOUT_MS;
  let binaryMissing = false;

  return async (execution, _api, context) => {
    if (!enabled || binaryMissing) return;
    if (execution.command.trim().length === 0) return;

    if (
      options?.env?.RTK_DISABLED === "1" ||
      execution.env.RTK_DISABLED === "1" ||
      (execution.inheritEnv && process.env.RTK_DISABLED === "1")
    ) {
      return;
    }

    const rewriteEnv = buildRewriteEnv(execution.inheritEnv, options?.env, execution.env);
    const result = await runRtkRewrite(binary, execution.command, {
      cwd: execution.cwd,
      env: rewriteEnv,
      timeoutMs,
      ...(context.abortSignal ? { abortSignal: context.abortSignal } : {}),
    });

    if (result.spawnErrorCode === "ENOENT") {
      binaryMissing = true;
      return;
    }

    if (result.exitCode === 0 || result.exitCode === 3) {
      const rewritten = result.stdout.replace(/\r?\n$/, "");
      if (rewritten.length > 0 && rewritten !== execution.command) {
        execution.command = rewritten;
      }
      return;
    }

    if (result.exitCode === 2) {
      const denyMessage = result.stdout.replace(/\r?\n$/, "").trim();
      if (denyMessage.length > 0) {
        throw new Error(denyMessage);
      }
    }
  };
}
