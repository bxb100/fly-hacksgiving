import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { fetchWithRetry, redactSensitiveText } from "../shared/http.js";
import type {
  BootstrapRailpackPayload,
  MaterializePayload,
  RefreshGithubTokenRequestPayload,
  RequestGithubTokenPermissionsPayload,
  RequestGithubTokenPermissionsResponsePayload,
  RunnerCallbackConfig,
  RunnerRunningState,
  RunnerTaskPayload,
  RunnerTaskResult,
  TaskCompleteCallbackPayload,
} from "../shared/protocol.js";
import { executeAgentTask } from "./agent.js";
import { cloneBaseRepo } from "./git-workspace.js";
import { runRailpackBootstrap } from "./railpack.js";
import {
  startSpriteTaskKeepalive,
  type SpriteTaskKeepalive,
} from "./sprite-task.js";

async function readJsonFile<T>(filePath: string): Promise<T> {
  const raw = await fsp.readFile(filePath, "utf8");
  return JSON.parse(raw) as T;
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`);
  await fsp.writeFile(tmpPath, JSON.stringify(value, null, 2), "utf8");
  await fsp.rename(tmpPath, filePath);
}

export async function revokeGithubTokenBestEffort(
  token: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  if (!token) return;
  try {
    await fetchWithRetry(
      "https://api.github.com/installation/token",
      {
        method: "DELETE",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "pi-bot-runner",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
      {
        timeoutMs: 10_000,
        maxAttempts: 2,
        ...(fetchImpl ? { fetchImpl } : {}),
      },
    );
  } catch {
    // Best-effort revocation; short-lived installation tokens expire within 1 hour.
  }
}

export async function sendCompletionCallback(
  callback: RunnerCallbackConfig,
  token: string,
  payload: TaskCompleteCallbackPayload,
  options?: {
    readonly fetchImpl?: typeof fetch;
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
  },
): Promise<boolean> {
  try {
    const resp = await fetchWithRetry(
      callback.url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
      },
      {
        retryUnsafe: true,
        maxAttempts: options?.maxAttempts ?? 6,
        baseDelayMs: options?.baseDelayMs ?? 2_000,
        maxDelayMs: options?.maxDelayMs ?? 15_000,
        timeoutMs: 30_000,
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      },
    );
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      console.error(
        `[pi-bot-runner] Completion callback failed (${resp.status}) for jobId=${callback.jobId}: ${redactSensitiveText(body)}`,
      );
      return false;
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[pi-bot-runner] Completion callback error for jobId=${callback.jobId}: ${redactSensitiveText(message)}`,
    );
    return false;
  }
}

export async function requestGithubTokenRefresh(
  tokenRefreshUrl: string,
  callbackToken: string,
  payload: RefreshGithubTokenRequestPayload,
  options?: {
    readonly fetchImpl?: typeof fetch;
  },
): Promise<{ readonly token: string; readonly expiresAt?: string } | null> {
  try {
    const resp = await fetchWithRetry(
      tokenRefreshUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(callbackToken ? { Authorization: `Bearer ${callbackToken}` } : {}),
        },
        body: JSON.stringify(payload),
      },
      {
        retryUnsafe: true,
        maxAttempts: 5,
        baseDelayMs: 2_000,
        maxDelayMs: 15_000,
        timeoutMs: 30_000,
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      },
    );
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      console.error(
        `[pi-bot-runner] Token refresh failed (${resp.status}) for jobId=${payload.jobId}: ${redactSensitiveText(body)}`,
      );
      return null;
    }
    const json = (await resp.json()) as {
      ok?: unknown;
      token?: unknown;
      expiresAt?: unknown;
    };
    if (json.ok !== true || typeof json.token !== "string" || json.token.length === 0) {
      console.error(
        `[pi-bot-runner] Token refresh returned an invalid payload for jobId=${payload.jobId}`,
      );
      return null;
    }
    return {
      token: json.token,
      ...(typeof json.expiresAt === "string" ? { expiresAt: json.expiresAt } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `[pi-bot-runner] Token refresh error for jobId=${payload.jobId}: ${redactSensitiveText(message)}`,
    );
    return null;
  }
}

export async function requestGithubTokenPermissions(
  permissionRequestUrl: string,
  callbackToken: string,
  payload: RequestGithubTokenPermissionsPayload,
  options?: {
    readonly fetchImpl?: typeof fetch;
  },
): Promise<RequestGithubTokenPermissionsResponsePayload> {
  const defaultHint =
    "Ask an authorized user in this thread to reply with `agree to appeal` or `授权` and retry in a follow-up turn.";
  try {
    const resp = await fetchWithRetry(
      permissionRequestUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(callbackToken ? { Authorization: `Bearer ${callbackToken}` } : {}),
        },
        body: JSON.stringify(payload),
      },
      {
        retryUnsafe: true,
        maxAttempts: 3,
        baseDelayMs: 1_000,
        maxDelayMs: 5_000,
        timeoutMs: 30_000,
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      },
    );
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      return {
        ok: true,
        approved: false,
        reason: `Control plane rejected permission request (HTTP ${resp.status}): ${redactSensitiveText(body).slice(0, 200)}`,
        hint: defaultHint,
      };
    }
    const json = (await resp.json()) as Partial<RequestGithubTokenPermissionsResponsePayload>;
    if (json && json.ok === true && json.approved === true && json.permissions) {
      return json as RequestGithubTokenPermissionsResponsePayload;
    }
    if (json && json.ok === true && json.approved === false) {
      return {
        ok: true,
        approved: false,
        reason:
          typeof json.reason === "string" && json.reason.trim().length > 0
            ? json.reason
            : "Permission request was denied.",
        hint:
          typeof json.hint === "string" && json.hint.trim().length > 0
            ? json.hint
            : defaultHint,
      };
    }
    return {
      ok: true,
      approved: false,
      reason: "Control plane returned an invalid permission response payload.",
      hint: defaultHint,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: true,
      approved: false,
      reason: `Token permission request error: ${redactSensitiveText(message).slice(0, 200)}`,
      hint: defaultHint,
    };
  }
}

export async function runTaskCommand(
  payloadPath: string,
  deps?: {
    readonly fetchImpl?: typeof fetch;
    readonly executeTask?: typeof executeAgentTask;
    readonly startSpriteTaskKeepalive?: typeof startSpriteTaskKeepalive;
    readonly callbackRetryOptions?: {
      readonly maxAttempts?: number;
      readonly baseDelayMs?: number;
      readonly maxDelayMs?: number;
    };
  },
): Promise<number> {
  const payload = await readJsonFile<RunnerTaskPayload>(payloadPath);
  const apiKey = process.env.MAGPIE_GATEWAY_KEY ?? "";
  const githubToken = process.env.GITHUB_TOKEN ?? "";
  const callbackToken = process.env.PI_BOT_CALLBACK_TOKEN ?? "";
  // Immediately scrub the one-time callback token from process.env before running agent code.
  delete process.env.PI_BOT_CALLBACK_TOKEN;

  const callback = payload.callback;
  const runningStatePath =
    payload.runningStatePath ?? path.join(path.dirname(payload.outputPath), "running.json");
  const runAgent = deps?.executeTask ?? executeAgentTask;
  const issuedTokens = new Set<string>();
  if (githubToken) issuedTokens.add(githubToken);
  let keepalive: SpriteTaskKeepalive | null = null;
  let exitCode = 1;
  let runningState: RunnerRunningState | undefined;
  let lastProgressAtIso = new Date().toISOString();
  let lastProgressWriteAt = Date.now();
  let progressStopped = false;
  let progressWriteInFlight: Promise<void> = Promise.resolve();

  if (callback) {
    runningState = {
      jobId: callback.jobId,
      attempt: callback.attempt,
      deliveryId: payload.deliveryId,
      pid: process.pid,
      startedAt: lastProgressAtIso,
      lastProgressAt: lastProgressAtIso,
    };
    await writeJsonFile(runningStatePath, runningState);
  }

  const reportProgress = (progressAtIso: string): void => {
    lastProgressAtIso = progressAtIso;
    if (progressStopped || !runningState) return;
    const now = Date.now();
    if (now - lastProgressWriteAt < 30_000) return;
    lastProgressWriteAt = now;
    const state = runningState;
    const snapshot: RunnerRunningState = {
      ...state,
      lastProgressAt: lastProgressAtIso,
    };
    progressWriteInFlight = progressWriteInFlight
      .then(() => (progressStopped ? undefined : writeJsonFile(runningStatePath, snapshot)))
      .catch(() => undefined);
  };

  const refreshGithubToken =
    callback?.tokenRefreshUrl && callbackToken
      ? async (): Promise<{ readonly token: string; readonly expiresAt?: string } | null> => {
          const fresh = await requestGithubTokenRefresh(
            callback.tokenRefreshUrl!,
            callbackToken,
            {
              jobId: callback.jobId,
              attempt: callback.attempt,
              deliveryId: payload.deliveryId,
            },
            { ...(deps?.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) },
          );
          if (fresh) issuedTokens.add(fresh.token);
          return fresh;
        }
      : undefined;

  const requestTokenPermissions =
    callback?.tokenPermissionRequestUrl && callbackToken
      ? async (input: {
          readonly permissions: RequestGithubTokenPermissionsPayload["permissions"];
          readonly reason: string;
        }): Promise<RequestGithubTokenPermissionsResponsePayload> => {
          const res = await requestGithubTokenPermissions(
            callback.tokenPermissionRequestUrl!,
            callbackToken,
            {
              jobId: callback.jobId,
              attempt: callback.attempt,
              deliveryId: payload.deliveryId,
              permissions: input.permissions,
              reason: input.reason,
            },
            { ...(deps?.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) },
          );
          if (res.approved && res.token) {
            issuedTokens.add(res.token);
          }
          return res;
        }
      : undefined;

  try {
    if (callback) {
      const startKeepalive = deps?.startSpriteTaskKeepalive ?? startSpriteTaskKeepalive;
      keepalive = await startKeepalive({
        jobId: callback.jobId,
        attempt: callback.attempt,
      }).catch((error: unknown) => {
        console.error(
          `[pi-bot-runner] Sprite keepalive start failed for jobId=${callback.jobId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return null;
      });
    }

    const result = await runAgent(payload, {
      magpieGatewayKey: apiKey,
      ...(githubToken ? { githubToken } : {}),
      ...(payload.githubTokenExpiresAt
        ? { githubTokenExpiresAt: payload.githubTokenExpiresAt }
        : {}),
      ...(refreshGithubToken ? { refreshGithubToken } : {}),
      ...(requestTokenPermissions
        ? { requestGithubTokenPermissions: requestTokenPermissions }
        : {}),
      onProgress: reportProgress,
      ...(deps?.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    const annotatedResult: RunnerTaskResult = {
      ...result,
      deliveryId: payload.deliveryId,
      ...(callback
        ? { jobId: callback.jobId, attempt: callback.attempt }
        : {}),
    };
    await writeJsonFile(payload.outputPath, annotatedResult);
    exitCode = result.success ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorResult: RunnerTaskResult = {
      success: false,
      response: message,
      error: message,
      deliveryId: payload.deliveryId,
      ...(callback
        ? { jobId: callback.jobId, attempt: callback.attempt }
        : {}),
    };
    await writeJsonFile(payload.outputPath, errorResult);
    exitCode = 1;
  } finally {
    if (callback) {
      try {
        await Promise.all(
          [...issuedTokens].map((token) =>
            revokeGithubTokenBestEffort(token, deps?.fetchImpl),
          ),
        );
        await sendCompletionCallback(
          callback,
          callbackToken,
          {
            jobId: callback.jobId,
            attempt: callback.attempt,
            deliveryId: payload.deliveryId,
            exitCode,
          },
          {
            ...(deps?.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            ...(deps?.callbackRetryOptions ? deps.callbackRetryOptions : {}),
          },
        );
      } finally {
        progressStopped = true;
        await progressWriteInFlight;
        await keepalive?.stop().catch(() => undefined);
        await fsp.rm(runningStatePath, { force: true }).catch(() => undefined);
      }
    }
  }

  return exitCode;
}

async function main(): Promise<void> {
  const [subcommand, payloadPath, outputPath] = process.argv.slice(2);
  if (!subcommand || !payloadPath) {
    console.error(
      "Usage: runner.mjs <materialize|bootstrap-railpack|run-task> <payload.json> [output.json]",
    );
    process.exit(2);
  }

  if (subcommand === "materialize") {
    const payload = await readJsonFile<MaterializePayload>(payloadPath);
    const githubToken = process.env.GITHUB_TOKEN ?? "";
    const result = await cloneBaseRepo({
      owner: payload.owner,
      repo: payload.repo,
      ref: payload.ref,
      destDir: payload.destDir,
      ...(githubToken ? { token: githubToken } : {}),
      ...(payload.remoteUrl ? { remoteUrl: payload.remoteUrl } : {}),
      ...(payload.gitIdentity ? { gitIdentity: payload.gitIdentity } : {}),
    });
    if (outputPath) {
      await writeJsonFile(outputPath, result);
    } else {
      console.log(JSON.stringify(result));
    }
    return;
  }

  if (subcommand === "bootstrap-railpack") {
    const payload = await readJsonFile<BootstrapRailpackPayload>(payloadPath);
    const result = await runRailpackBootstrap({
      repoDir: payload.repoDir,
      outDir: payload.outDir,
      ...(payload.runBuild !== undefined ? { runBuild: payload.runBuild } : {}),
    });
    if (outputPath) {
      await writeJsonFile(outputPath, result);
    } else {
      console.log(JSON.stringify(result));
    }
    return;
  }

  if (subcommand === "run-task") {
    const exitCode = await runTaskCommand(payloadPath);
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
    return;
  }

  console.error(`Unknown runner subcommand: ${subcommand}`);
  process.exit(2);
}

function isCliEntrypoint(): boolean {
  const argvPath = process.argv[1];
  if (!argvPath) return false;
  try {
    const resolvedArgv = fs.realpathSync(argvPath);
    const resolvedMeta = fs.realpathSync(new URL(import.meta.url));
    return resolvedArgv === resolvedMeta;
  } catch {
    return pathToFileURL(path.resolve(argvPath)).href === import.meta.url;
  }
}

if (isCliEntrypoint()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
