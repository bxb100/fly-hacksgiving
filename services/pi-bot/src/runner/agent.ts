import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  AssistantEntry,
  ConversationIdle,
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  LiveDoc,
  section,
  type Submission,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { bool, map, obj, oneOf, opt, type Schema, str, unsafe } from "@earendil-works/pi-schema";

import { MagpieRemoteClient } from "../shared/magpie-client.js";
import {
  type GitHubPermissionLevel,
  type GitIdentity,
  parseGithubPermissionsMap,
  type PublishOutcome,
  type RequestGithubTokenPermissionsResponsePayload,
  type RunnerTaskPayload,
  type RunnerTaskResult,
  type SteerMessagePayload,
} from "../shared/protocol.js";
import { loadContextFiles, loadMagpieContext } from "./context-files.js";
import {
  buildGitBashEnv,
  commitAndPushChanges,
  currentGitBranch,
  defaultGitRemoteUrl,
  resolvePublishTarget,
  syncRepoToTarget,
} from "./git-workspace.js";
import { GitHubConnectorClient } from "./github-connector.js";
import { apiBaseForRemote, ensurePullRequestViaApi } from "./pull-request.js";
import { createMagpieProvider } from "./provider.js";
import { createRtkBashPrepare, RTK_AGENT_GUIDANCE, type RtkBashOptions } from "./rtk.js";

const SUMMARY_PROMPT = `Your last turn ended without a text reply, and a reply is required: it is posted to the GitHub issue or pull request. Write a concise markdown reply summarizing:
- What you inspected or changed (including file paths, commit/PR links if published)
- Any tests/commands you ran and their observed results
- Any remaining issues or open questions`;

const CONTINUE_PROMPT =
  "Your last response hit the output token limit (max_tokens) before finishing. Continue from where you left off and end with a concise summary.";

const MAX_CUT_OFFS = 3;
const MODEL_ERROR_ABORT_ATTEMPTS = 3;
const MODEL_ERROR_POLL_INTERVAL_MS = 1_000;
const DEFAULT_TOKEN_REFRESH_MARGIN_MS = 10 * 60_000;
const DEFAULT_TOKEN_TTL_MS = 55 * 60_000;

export const DEFAULT_MAX_TOOL_CALLS_PER_MESSAGE = 64;
export const DEFAULT_MAX_DUPLICATE_TOOL_CALLS_PER_MESSAGE = 8;
export const DEFAULT_MAX_CONSECUTIVE_IDENTICAL_TOOL_TURNS = 8;
export const DEFAULT_SOFT_CONTEXT_BUDGET_TOKENS = 120_000;
export const DEFAULT_SOFT_CONTEXT_BUDGET_BYTES = 512 * 1024;
export const DEFAULT_MAX_HANDOFFS_PER_RUN = 5;
export const CONTEXT_BUDGET_TAG = "<context_budget_exceeded>";

export interface ContextBudgetOptions {
  readonly softMaxTokens?: number;
  readonly softMaxBytes?: number;
  readonly maxHandoffsPerRun?: number;
}

export function resolveSoftContextBudget(
  contextWindow: number,
  options?: ContextBudgetOptions,
): {
  readonly softMaxTokens: number;
  readonly softMaxBytes: number;
  readonly maxHandoffsPerRun: number;
} {
  const defaultTokens =
    contextWindow > 0
      ? Math.min(
          DEFAULT_SOFT_CONTEXT_BUDGET_TOKENS,
          Math.max(16_384, Math.floor(contextWindow * 0.65)),
        )
      : DEFAULT_SOFT_CONTEXT_BUDGET_TOKENS;
  return {
    softMaxTokens: Math.max(1, options?.softMaxTokens ?? defaultTokens),
    softMaxBytes: Math.max(1, options?.softMaxBytes ?? DEFAULT_SOFT_CONTEXT_BUDGET_BYTES),
    maxHandoffsPerRun: Math.max(1, options?.maxHandoffsPerRun ?? DEFAULT_MAX_HANDOFFS_PER_RUN),
  };
}

function userMessageHasBudgetTag(message: Extract<Message, { readonly role: "user" }>): boolean {
  if (typeof message.content === "string") {
    return message.content.includes(CONTEXT_BUDGET_TAG);
  }
  return message.content.some(
    (block) => block.type === "text" && block.text.includes(CONTEXT_BUDGET_TAG),
  );
}

/**
 * Check active prompt size against a proactive soft budget and, when exceeded,
 * return an updated message list with an idempotent `<context_budget_exceeded>` reminder
 * appended at the tail (preserving the system prompt prefix cache).
 */
export function applyContextBudgetNotice(
  messages: readonly Message[],
  options: {
    readonly softMaxTokens: number;
    readonly softMaxBytes: number;
    readonly nowMs: number;
  },
): {
  readonly messages: readonly Message[];
  readonly estimatedTokens: number;
  readonly serializedBytes: number;
} | undefined {
  if (messages.length === 0) return undefined;

  const estimatedTokens = estimateContextTokens(messages).tokens;
  let serializedBytes = 0;
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(messages), "utf8");
  } catch {
    serializedBytes = 0;
  }

  if (estimatedTokens < options.softMaxTokens && serializedBytes < options.softMaxBytes) {
    return undefined;
  }

  const last = messages[messages.length - 1]!;
  if (last.role === "user" && userMessageHasBudgetTag(last)) {
    return undefined;
  }

  const notice = [
    CONTEXT_BUDGET_TAG,
    `Active context (~${estimatedTokens} tokens, ~${Math.round(serializedBytes / 1024)} KB) exceeded the soft budget (${options.softMaxTokens} tokens / ${Math.round(options.softMaxBytes / 1024)} KB).`,
    "Before making other tool calls, call `context_handoff` with a concise continuity summary (progress, key files/edits, test outcomes, and exact next steps) to compact the active prompt to a fresh anchor while preserving full thread history.",
    "</context_budget_exceeded>",
  ].join("\n");

  if (last.role === "user") {
    const updatedLast: Message =
      typeof last.content === "string"
        ? { ...last, content: `${last.content}\n\n${notice}` }
        : {
            ...last,
            content: [...last.content, { type: "text" as const, text: `\n\n${notice}` }],
          };
    return {
      messages: [...messages.slice(0, -1), updatedLast],
      estimatedTokens,
      serializedBytes,
    };
  }

  return {
    messages: [
      ...messages,
      {
        role: "user",
        content: notice,
        timestamp: options.nowMs,
      },
    ],
    estimatedTokens,
    serializedBytes,
  };
}

export interface RunawayToolCallLimits {
  readonly maxToolCallsPerMessage?: number;
  readonly maxDuplicateToolCallsPerMessage?: number;
  readonly maxConsecutiveIdenticalToolTurns?: number;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function toolCallSignature(
  block: Record<string, unknown>,
): { readonly name: string; readonly key: string } | null {
  if (block.type !== "toolCall" || typeof block.name !== "string") {
    return null;
  }
  const args =
    block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments)
      ? block.arguments
      : {};
  return {
    name: block.name,
    key: `${block.name}:${canonicalJson(args)}`,
  };
}

/**
 * Inspect assistant content blocks for runaway tool-call emission: either too many
 * tool calls in one message or too many identical `(name, arguments)` calls.
 */
export function detectRunawayToolCalls(
  content: unknown,
  options?: {
    readonly isPartial?: boolean;
    readonly limits?: RunawayToolCallLimits;
  },
): string | null {
  if (!Array.isArray(content)) return null;

  const toolCalls: Array<{ readonly name: string; readonly key: string }> = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const sig = toolCallSignature(block as Record<string, unknown>);
    if (sig) {
      toolCalls.push(sig);
    }
  }

  const maxToolCalls = Math.max(
    1,
    options?.limits?.maxToolCallsPerMessage ?? DEFAULT_MAX_TOOL_CALLS_PER_MESSAGE,
  );
  if (toolCalls.length > maxToolCalls) {
    return `Runaway tool call loop detected: assistant emitted ${toolCalls.length} tool calls in a single response (limit ${maxToolCalls}).`;
  }

  const maxDuplicates = Math.max(
    2,
    options?.limits?.maxDuplicateToolCallsPerMessage ??
      DEFAULT_MAX_DUPLICATE_TOOL_CALLS_PER_MESSAGE,
  );
  // While streaming, the last toolCall block may still have partial `{}` arguments.
  const completedCalls = options?.isPartial ? toolCalls.slice(0, -1) : toolCalls;
  const counts = new Map<string, number>();
  for (const call of completedCalls) {
    const next = (counts.get(call.key) ?? 0) + 1;
    counts.set(call.key, next);
    if (next >= maxDuplicates) {
      return `Runaway tool call loop detected: identical tool call "${call.name}" repeated ${next} times in a single response (threshold ${maxDuplicates}).`;
    }
  }

  return null;
}

export interface GithubTokenRefreshResult {
  readonly token: string;
  readonly expiresAt?: string;
}

export interface GithubTokenManagerOptions {
  readonly githubToken?: string;
  readonly githubTokenExpiresAt?: string;
  readonly refreshGithubToken?: () => Promise<GithubTokenRefreshResult | null>;
  readonly tokenRefreshMarginMs?: number;
  readonly remoteUrl?: string;
  readonly gitIdentity?: GitIdentity;
}

function isGithubAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b401\b|Authentication failed|Bad credentials|Invalid username or token|token.*expired|could not read Username/i.test(
    message,
  );
}

export class GithubTokenManager {
  private currentToken: string | undefined;
  private expiresAtMs: number | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private inFlightRefresh: Promise<string | undefined> | null = null;
  private stopped = false;
  private readonly explicitMarginMs: number | undefined;
  private marginMs: number;

  constructor(
    private readonly options: GithubTokenManagerOptions,
    private readonly shellEnv: NodeJS.ProcessEnv,
  ) {
    this.currentToken = options.githubToken;
    const parsedExpiry = options.githubTokenExpiresAt
      ? Date.parse(options.githubTokenExpiresAt)
      : Number.NaN;
    if (this.currentToken) {
      this.expiresAtMs = Number.isFinite(parsedExpiry)
        ? parsedExpiry
        : Date.now() + DEFAULT_TOKEN_TTL_MS;
    }
    this.explicitMarginMs =
      options.tokenRefreshMarginMs !== undefined
        ? Math.max(100, options.tokenRefreshMarginMs)
        : undefined;
    this.marginMs = this.computeMarginMs(this.expiresAtMs);
  }

  private computeMarginMs(expiresAtMs: number | undefined): number {
    if (this.explicitMarginMs !== undefined) {
      return this.explicitMarginMs;
    }
    const ttlMs =
      expiresAtMs !== undefined ? Math.max(0, expiresAtMs - Date.now()) : DEFAULT_TOKEN_TTL_MS;
    return Math.min(DEFAULT_TOKEN_REFRESH_MARGIN_MS, Math.max(100, Math.floor(ttlMs / 2)));
  }

  start(): void {
    this.scheduleRefresh();
  }

  stop(): void {
    this.stopped = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  async getToken(): Promise<string | undefined> {
    if (
      this.currentToken &&
      this.expiresAtMs !== undefined &&
      Date.now() >= this.expiresAtMs - this.marginMs
    ) {
      await this.refresh(false);
    }
    return this.currentToken;
  }

  async withGithubAuthRetry<T>(fn: (token: string | undefined) => Promise<T>): Promise<T> {
    const token = await this.getToken();
    try {
      return await fn(token);
    } catch (error) {
      if (!this.options.refreshGithubToken || !isGithubAuthError(error)) {
        throw error;
      }
      const refreshed = await this.refresh(true);
      if (!refreshed || refreshed === token) {
        throw error;
      }
      return await fn(refreshed);
    }
  }

  private scheduleRefresh(minDelayMs = 0): void {
    if (
      this.stopped ||
      !this.options.refreshGithubToken ||
      !this.currentToken ||
      this.expiresAtMs === undefined
    ) {
      return;
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    const delayMs = Math.max(
      minDelayMs,
      Math.min(2_147_483_647, this.expiresAtMs - this.marginMs - Date.now()),
    );
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh(false).then(() => {
        if (this.stopped || this.refreshTimer !== undefined) return;
        const expiredWindow =
          this.expiresAtMs !== undefined && Date.now() >= this.expiresAtMs - this.marginMs;
        this.scheduleRefresh(expiredWindow ? 60_000 : 0);
      });
    }, delayMs);
    this.refreshTimer.unref?.();
  }

  private async refresh(force: boolean): Promise<string | undefined> {
    const refreshFn = this.options.refreshGithubToken;
    if (!refreshFn) return this.currentToken;
    if (this.inFlightRefresh) {
      return await this.inFlightRefresh;
    }
    if (
      !force &&
      this.currentToken &&
      this.expiresAtMs !== undefined &&
      Date.now() < this.expiresAtMs - this.marginMs
    ) {
      return this.currentToken;
    }
    const inFlight = (async (): Promise<string | undefined> => {
      try {
        const next = await refreshFn();
        if (!next || typeof next.token !== "string" || next.token.length === 0) {
          return this.currentToken;
        }
        this.applyToken(next.token, next.expiresAt);
        return this.currentToken;
      } catch {
        return this.currentToken;
      }
    })().finally(() => {
      this.inFlightRefresh = null;
    });
    this.inFlightRefresh = inFlight;
    return await inFlight;
  }

  updateToken(token: string, expiresAt?: string): void {
    this.applyToken(token, expiresAt);
  }

  private applyToken(token: string, expiresAt?: string): void {
    this.currentToken = token;
    const parsed = expiresAt ? Date.parse(expiresAt) : Number.NaN;
    this.expiresAtMs = Number.isFinite(parsed) ? parsed : Date.now() + DEFAULT_TOKEN_TTL_MS;
    this.marginMs = this.computeMarginMs(this.expiresAtMs);
    Object.assign(
      this.shellEnv,
      buildGitBashEnv(token, this.options.remoteUrl, this.options.gitIdentity),
    );
    this.scheduleRefresh();
  }
}

interface WatchdogConfig {
  readonly idleTimeoutMs: number;
  readonly maxRuntimeMs: number | null;
  readonly runStartedAtMs: number;
  readonly pollIntervalMs: number;
  readonly onProgress?: (progressAtIso: string) => void;
  readonly runawayToolCallLimits?: RunawayToolCallLimits;
}

function contentProgressLength(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const value = block as Record<string, unknown>;
    if (value.type === "text" && typeof value.text === "string") {
      total += value.text.length;
    } else if (value.type === "thinking" && typeof value.thinking === "string") {
      total += value.thinking.length;
    } else if (value.type === "toolCall") {
      total += JSON.stringify(value.arguments ?? {}).length;
    }
  }
  return total;
}

function extractAssistantText(message: AssistantMessage | undefined): {
  text: string;
  stopReason: string | undefined;
} {
  if (!message) {
    return { text: "", stopReason: undefined };
  }
  const textParts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    }
  }
  return {
    text: textParts.join("\n").trim(),
    stopReason: message.stopReason,
  };
}

async function loadRailpackEnv(outDir: string): Promise<Record<string, string>> {
  const envJsonPath = path.join(outDir, "env.json");
  try {
    const raw = await fs.readFile(envJsonPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") clean[k] = v;
    }
    return clean;
  } catch {
    return {};
  }
}

function buildSanitizedShellEnv(
  railpackEnv: Record<string, string>,
  gatewayBaseUrl: string,
  githubToken?: string,
  remoteUrl?: string,
  gitIdentity?: GitIdentity,
): NodeJS.ProcessEnv {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    ...railpackEnv,
    SPRITES_GITHUB_GATEWAY_URL: gatewayBaseUrl,
  };
  // Never expose gateway or control-plane secrets to agent bash subprocesses.
  delete merged.MAGPIE_GATEWAY_KEY;
  delete merged.PI_BOT_CALLBACK_TOKEN;
  delete merged.SPRITES_TOKEN;
  delete merged.GITHUB_APP_PRIVATE_KEY;
  delete merged.GITHUB_WEBHOOK_SECRET;
  delete merged.GITHUB_TOKEN;
  delete merged.GH_TOKEN;
  delete merged.GIT_AUTHOR_NAME;
  delete merged.GIT_AUTHOR_EMAIL;
  delete merged.GIT_COMMITTER_NAME;
  delete merged.GIT_COMMITTER_EMAIL;

  Object.assign(merged, buildGitBashEnv(githubToken, remoteUrl, gitIdentity));
  merged.RTK_TELEMETRY_DISABLED ??= "1";
  return merged;
}

function checkpointAndBumpSessionRevision(sessionPath: string): void {
  try {
    const db = new DatabaseSync(sessionPath);
    try {
      const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
      const nextRev = (row?.user_version ?? 0) + 1;
      db.exec(`PRAGMA user_version = ${nextRev};`);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      db.close();
    }
  } catch {
    // Best-effort checkpoint; ignore if DB does not exist yet
  }
}

type SubmissionWaitOutcome =
  | {
      readonly status: "done";
      readonly answerId: unknown;
      readonly text: string;
      readonly stopReason: string | undefined;
    }
  | {
      readonly status: "unanswered";
      readonly text: "";
      readonly stopReason: undefined;
      readonly error: string;
    };

async function describeLiveTimeoutContext(
  harnessRoot: Awaited<ReturnType<Harness["root"]>>,
  context: typeof BACKGROUND_CONTEXT,
): Promise<string> {
  try {
    const deadline = Date.now() + 1_500;
    while (true) {
      const info = await Promise.race([
        harnessRoot.commit(async (tx) => {
          const live = await tx.doc(LiveDoc, harnessRoot.id);
          const retryError = live.generation?.retry?.error;
          const messageError = live.generation?.message?.errorMessage;
          const runFailure = live.runFailure
            ? `${live.runFailure.reason}${live.runFailure.detail ? `: ${live.runFailure.detail}` : ""}`
            : undefined;
          const activeTools = (live.tools ?? [])
            .filter((t) => t.status !== "done")
            .map((t) => t.name);
          return { retryError, messageError, runFailure, activeTools };
        }, context),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
      ]);

      if (info) {
        const parts: string[] = [];
        if (info.retryError || info.messageError) {
          parts.push(`last error: ${info.retryError ?? info.messageError}`);
        } else if (info.runFailure) {
          parts.push(`run failure: ${info.runFailure}`);
        }
        if (info.activeTools.length > 0) {
          parts.push(`active tools: ${info.activeTools.join(", ")}`);
        }
        if (parts.length > 0) {
          return `; ${parts.join("; ")}`;
        }
      }
      if (Date.now() >= deadline) return "";
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
  } catch {
    return "";
  }
}

async function readLiveProgress(
  harnessRoot: Awaited<ReturnType<Harness["root"]>>,
  submission: Submission,
  context: typeof BACKGROUND_CONTEXT,
  runawayToolCallLimits?: RunawayToolCallLimits,
): Promise<{ readonly failure: string | null; readonly fingerprint: string }> {
  return await harnessRoot.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, harnessRoot.id);
    let failure: string | null = null;
    const runFailure = live.runFailure;
    if (runFailure?.reason === "model_error" && runFailure.inputs.includes(submission.id)) {
      failure = `Model request failed: ${runFailure.detail ?? "unknown upstream error"}`;
    } else {
      const generation = live.generation;
      if (
        generation?.retry?.error &&
        typeof generation.attempt === "number" &&
        generation.attempt >= MODEL_ERROR_ABORT_ATTEMPTS
      ) {
        failure = `Model request failed after ${generation.attempt} attempts: ${generation.retry.error}`;
      } else {
        const runaway = detectRunawayToolCalls(generation?.message?.content, {
          isPartial: true,
          ...(runawayToolCallLimits ? { limits: runawayToolCallLimits } : {}),
        });
        if (runaway) {
          failure = runaway;
        }
      }
    }

    const fingerprint = JSON.stringify({
      run: [live.run?.taskId ?? null, live.run?.turns ?? 0],
      generation: contentProgressLength(live.generation?.message?.content),
      tools: (live.tools ?? []).map((tool) => [
        tool.callId,
        tool.status,
        tool.entry ?? null,
        (tool.output?.length ?? 0) + (tool.droppedBytes ?? 0),
      ]),
      compactions: (live.compactions ?? []).map((compaction) => [
        compaction.taskId,
        compaction.attempt,
      ]),
    });
    return { failure, fingerprint };
  }, context);
}

async function awaitSubmissionOutcome(
  harnessRoot: Awaited<ReturnType<Harness["root"]>>,
  submission: Submission,
  watchdog: WatchdogConfig,
): Promise<SubmissionWaitOutcome> {
  const context = BACKGROUND_CONTEXT;
  let lastProgressAt = Date.now();
  let lastFingerprint: string | undefined;
  let stopped = false;
  let pollTimer: NodeJS.Timeout | undefined;

  type WatchdogOutcome =
    | { readonly kind: "model_error"; readonly error: string }
    | { readonly kind: "timeout"; readonly reason: "idle" | "max_runtime" };

  const watchdogPromise = new Promise<WatchdogOutcome>((resolve) => {
    const finish = (outcome: WatchdogOutcome): void => {
      if (stopped) return;
      stopped = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      resolve(outcome);
    };

    const tick = async (): Promise<void> => {
      if (stopped) return;
      try {
        const snapshot = await readLiveProgress(
          harnessRoot,
          submission,
          context,
          watchdog.runawayToolCallLimits,
        );
        if (stopped) return;
        if (snapshot.failure) {
          finish({ kind: "model_error", error: snapshot.failure });
          return;
        }
        if (lastFingerprint === undefined) {
          lastFingerprint = snapshot.fingerprint;
        } else if (snapshot.fingerprint !== lastFingerprint) {
          lastFingerprint = snapshot.fingerprint;
          lastProgressAt = Date.now();
          try {
            watchdog.onProgress?.(new Date(lastProgressAt).toISOString());
          } catch {
            // Progress reporting is best-effort.
          }
        }
      } catch {
        // Transient read failures must not trip the watchdog.
      }
      if (stopped) return;

      const now = Date.now();
      if (
        watchdog.maxRuntimeMs !== null &&
        now - watchdog.runStartedAtMs >= watchdog.maxRuntimeMs
      ) {
        finish({ kind: "timeout", reason: "max_runtime" });
        return;
      }
      if (now - lastProgressAt >= watchdog.idleTimeoutMs) {
        finish({ kind: "timeout", reason: "idle" });
        return;
      }
      pollTimer = setTimeout(() => {
        void tick();
      }, watchdog.pollIntervalMs);
      pollTimer.unref?.();
    };

    void tick();
  });

  const outcome = await Promise.race([
    submission.wait(context).then((settled) => ({ kind: "settled" as const, settled })),
    watchdogPromise,
  ]);
  stopped = true;
  if (pollTimer) clearTimeout(pollTimer);

  if (outcome.kind === "model_error") {
    await harnessRoot.abort(context).catch(() => undefined);
    return {
      status: "unanswered",
      text: "",
      stopReason: undefined,
      error: outcome.error,
    };
  }

  if (outcome.kind === "timeout") {
    const detailSuffix = await describeLiveTimeoutContext(harnessRoot, context);
    await harnessRoot.abort(context).catch(() => undefined);
    const seconds =
      outcome.reason === "idle"
        ? Math.round(watchdog.idleTimeoutMs / 1000)
        : Math.round((watchdog.maxRuntimeMs ?? 0) / 1000);
    return {
      status: "unanswered",
      text: "",
      stopReason: undefined,
      error:
        outcome.reason === "idle"
          ? `Agent execution timed out (no progress for ${seconds}s${detailSuffix})`
          : `Agent execution timed out (max runtime ${seconds}s exceeded${detailSuffix})`,
    };
  }

  const settled = outcome.settled;
  if (settled.status === "done" && settled.type === "input") {
    const answerEntry = await harnessRoot.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      context,
    );
    const assistantMsg = answerEntry?.model?.[0] as AssistantMessage | undefined;
    const extracted = extractAssistantText(assistantMsg);
    return {
      status: "done",
      answerId: settled.answer,
      text: extracted.text,
      stopReason: extracted.stopReason,
    };
  }

  const detail =
    settled.detail === undefined
      ? ""
      : typeof settled.detail === "string"
        ? `: ${settled.detail}`
        : `: ${JSON.stringify(settled.detail)}`;
  return {
    status: "unanswered",
    text: "",
    stopReason: undefined,
    error: `${settled.reason ?? "unanswered"}${detail}`,
  };
}

async function submitAndWait(
  harnessRoot: Awaited<ReturnType<Harness["root"]>>,
  content: string,
  requestId: string,
  watchdog: WatchdogConfig,
): Promise<SubmissionWaitOutcome> {
  const submission: Submission = await harnessRoot.submit(
    {
      type: "input",
      content,
      requestId,
    },
    BACKGROUND_CONTEXT,
  );
  return await awaitSubmissionOutcome(harnessRoot, submission, watchdog);
}

/**
 * Execute a single `@bot` task inside the Sprite using `@earendil-works/pi-durable`,
 * native git with a short-lived scoped `GITHUB_TOKEN`, the hybrid GitHub Sprites Connector,
 * Railpack environment, and `magpie-gateway`.
 */
export async function executeAgentTask(
  payload: RunnerTaskPayload,
  options: {
    readonly magpieGatewayKey: string;
    readonly githubToken?: string;
    readonly githubTokenExpiresAt?: string;
    readonly refreshGithubToken?: () => Promise<GithubTokenRefreshResult | null>;
    readonly requestGithubTokenPermissions?: (input: {
      readonly permissions: Readonly<Record<string, GitHubPermissionLevel>>;
      readonly reason: string;
    }) => Promise<RequestGithubTokenPermissionsResponsePayload>;
    readonly onProgress?: (progressAtIso: string) => void;
    readonly tokenRefreshMarginMs?: number;
    readonly progressPollIntervalMs?: number;
    readonly runawayToolCallLimits?: RunawayToolCallLimits;
    readonly contextBudget?: ContextBudgetOptions;
    readonly rtk?: RtkBashOptions;
    readonly railpackOutDir?: string;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<RunnerTaskResult> {
  const connector = new GitHubConnectorClient({
    gatewayBaseUrl: payload.gatewayBaseUrl,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  // Load repository instruction files from the trusted default-branch base snapshot
  // BEFORE syncing target PR/branch edits into the workspace.
  const contextFiles = await loadContextFiles(payload.repoDir);
  const magpieContext = await loadMagpieContext(payload.magpieDir ?? "/opt/pi-bot/magpie");

  const mcpTools: Array<ReturnType<typeof defineTool>> = [];
  if (payload.magpieMcpEnabled !== false) {
    const magpieClient = new MagpieRemoteClient({
      gatewayUrl: payload.gateway.baseUrl,
      token: options.magpieGatewayKey,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    const mcpList = await magpieClient.listMcpHubTools();
    const usedNames = new Set<string>();
    for (const mcpTool of mcpList.tools) {
      const sanitized = mcpTool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
      let toolName = `magpie_mcp__${sanitized}`;
      let suffix = 2;
      while (usedNames.has(toolName)) {
        toolName = `magpie_mcp__${sanitized}_${suffix++}`;
      }
      usedNames.add(toolName);

      const schemaObj = (mcpTool.inputSchema && typeof mcpTool.inputSchema === "object"
        ? { ...mcpTool.inputSchema, type: "object" }
        : { type: "object", properties: {} }) as Schema;

      mcpTools.push(
        defineTool({
          name: toolName,
          description: mcpTool.description ?? `Magpie MCP Hub tool: ${mcpTool.name}`,
          parameters: unsafe<Record<string, unknown>>(schemaObj),
          replay: "unsafe",
          execute: async (args) => {
            const res = await magpieClient.callMcpHubTool(mcpTool.name, args);
            return {
              ...(res.isError ? { isError: true } : {}),
              output: res.content,
            };
          },
        }) as unknown as ReturnType<typeof defineTool>,
      );
    }
  }

  const railpackEnv = await loadRailpackEnv(options.railpackOutDir ?? "/opt/pi-bot");
  const shellEnv = buildSanitizedShellEnv(
    railpackEnv,
    payload.gatewayBaseUrl,
    options.githubToken,
    payload.remoteUrl,
    payload.gitIdentity,
  );
  const rtkEnabled =
    options.rtk?.enabled ?? (payload.rtkEnabled !== false && shellEnv.RTK_DISABLED !== "1");
  const tokenManager = new GithubTokenManager(
    {
      ...(options.githubToken ? { githubToken: options.githubToken } : {}),
      ...(options.githubTokenExpiresAt ?? payload.githubTokenExpiresAt
        ? { githubTokenExpiresAt: options.githubTokenExpiresAt ?? payload.githubTokenExpiresAt }
        : {}),
      ...(options.refreshGithubToken
        ? { refreshGithubToken: options.refreshGithubToken }
        : {}),
      ...(options.tokenRefreshMarginMs !== undefined
        ? { tokenRefreshMarginMs: options.tokenRefreshMarginMs }
        : {}),
      ...(payload.remoteUrl ? { remoteUrl: payload.remoteUrl } : {}),
      ...(payload.gitIdentity ? { gitIdentity: payload.gitIdentity } : {}),
    },
    shellEnv,
  );

  try {
    const syncMethod = await tokenManager.withGithubAuthRetry((token) =>
      syncRepoToTarget({
        destDir: payload.repoDir,
        owner: payload.owner,
        repo: payload.repo,
        baseSha: payload.baseSha,
        targetSha: payload.targetSha,
        targetBranch: payload.targetBranch,
        workBranch: payload.isForkPr ? null : payload.allowedPublishBranch,
        ...(token ? { token } : {}),
        ...(payload.remoteUrl ? { remoteUrl: payload.remoteUrl } : {}),
        ...(payload.gitIdentity ? { gitIdentity: payload.gitIdentity } : {}),
      }),
    );
    tokenManager.start();

  let currentBaselineSha = payload.targetSha;
  let latestPublished: PublishOutcome | undefined;
  let currentPermissions: Readonly<Record<string, GitHubPermissionLevel>> =
    payload.githubTokenPermissions ??
    (payload.isForkPr || payload.allowedPublishBranch === null
      ? { contents: "read", pull_requests: "read", issues: "read", metadata: "read" }
      : { contents: "write", pull_requests: "write", issues: "read", metadata: "read" });
  const reports: string[] = [];

  async function publishViaGitAndConnector(params: {
    readonly branchName: string;
    readonly commitMessage: string;
    readonly createPr: boolean;
    readonly prTitle?: string;
    readonly prBody?: string;
  }): Promise<PublishOutcome | null> {
    const target = resolvePublishTarget({
      branchName: params.branchName,
      defaultBranch: payload.defaultBranch,
      allowedPublishBranch: payload.allowedPublishBranch,
    });
    await connector.assertBranchNotProtected(payload.owner, payload.repo, target.branchName);

    const pushed = await tokenManager.withGithubAuthRetry((token) =>
      commitAndPushChanges({
        destDir: payload.repoDir,
        owner: payload.owner,
        repo: payload.repo,
        branchName: target.branchName,
        baseBranchForPr: payload.defaultBranch,
        allowedPublishBranch: payload.allowedPublishBranch,
        baselineSha: currentBaselineSha,
        issueNumber: payload.issueNumber,
        deliveryId: payload.deliveryId,
        modelId: payload.gateway.modelId,
        commitMessage: params.commitMessage,
        ...(token ? { token } : {}),
        ...(payload.remoteUrl ? { remoteUrl: payload.remoteUrl } : {}),
        ...(payload.gitIdentity ? { gitIdentity: payload.gitIdentity } : {}),
      }),
    );
    if (!pushed) {
      return null;
    }

    currentBaselineSha = pushed.commitSha;

    let prNumber: number | undefined;
    let prUrl: string | undefined;
    if (params.createPr && pushed.branchName !== payload.defaultBranch) {
      const prOptions = {
        owner: payload.owner,
        repo: payload.repo,
        head: pushed.branchName,
        base: target.baseBranch,
        title: params.prTitle ?? params.commitMessage.split("\n")[0] ?? "pi-bot changes",
        body: params.prBody ?? "Automated changes proposed by pi-bot.",
      };
      // Prefer the task's installation token so GitHub attributes the PR to the
      // App identity instead of the connector's user-bound credential (#22).
      // The tokenless connector path stays as the fallback when no token is
      // available (e.g. token refresh in flight).
      const pr = await tokenManager.withGithubAuthRetry((token) =>
        token
          ? ensurePullRequestViaApi({
              ...prOptions,
              apiBase: apiBaseForRemote(
                payload.remoteUrl ?? defaultGitRemoteUrl(payload.owner, payload.repo),
              ),
              token,
              ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            })
          : connector.ensurePullRequest(prOptions),
      );
      prNumber = pr.number;
      prUrl = pr.url;
    }

    return {
      branchName: pushed.branchName,
      commitSha: pushed.commitSha,
      commitUrl: pushed.commitUrl,
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(prUrl ? { prUrl } : {}),
    };
  }

  const githubApiTool = defineTool({
    name: "github_connector_api",
    description:
      "Call a read-only GitHub REST API path through the tokenless Sprites GitHub Connector (e.g. /repos/{owner}/{repo}/issues/1).",
    parameters: obj({
      path: str({ description: "GitHub REST API path starting with /" }),
    }),
    replay: "safe",
    execute: async (args) => {
      const apiPath = args.path.startsWith("/") ? args.path : `/${args.path}`;
      const data = await connector.requestJson<unknown>(apiPath);
      return {
        output: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      };
    },
  });

  const publishTool = defineTool({
    name: "github_publish_changes",
    description:
      "Commit and push local changes in the repository via native git using the scoped GitHub token, optionally opening a Pull Request via the GitHub Sprites Connector. Direct stacked child branches are published against the allowed PR head branch.",
    parameters: obj({
      branchName: opt(
        str({
          description:
            "Target branch (defaults to the allowed PR head or issue branch; a direct child '<allowed>-<name>' creates a stacked branch)",
        }),
      ),
      commitMessage: str({ description: "Git commit message" }),
      createPr: opt(
        bool({
          description:
            "Open a Pull Request against the default branch, or against the allowed parent branch for a stacked child",
        }),
      ),
      prTitle: opt(str({ description: "Pull Request title" })),
      prBody: opt(str({ description: "Pull Request body" })),
    }),
    replay: "unsafe",
    execute: async (args) => {
      if (payload.isForkPr || payload.allowedPublishBranch === null) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: "Refused to publish changes: publishing is disabled for this task.",
            },
          ],
        };
      }

      let target: ReturnType<typeof resolvePublishTarget>;
      try {
        target = resolvePublishTarget({
          branchName: args.branchName,
          defaultBranch: payload.defaultBranch,
          allowedPublishBranch: payload.allowedPublishBranch,
        });
      } catch (error) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }

      const createPr =
        args.createPr ??
        (target.stackedChild || (!payload.isPullRequest && payload.autoPublish === "pr"));

      try {
        const published = await publishViaGitAndConnector({
          branchName: target.branchName,
          commitMessage: args.commitMessage,
          createPr,
          ...(args.prTitle ? { prTitle: args.prTitle } : {}),
          ...(args.prBody ? { prBody: args.prBody } : {}),
        });

        if (!published) {
          return {
            output: [
              { type: "text", text: "No uncommitted changes or new commits found to publish." },
            ],
          };
        }

        latestPublished = published;
        return {
          output: [{ type: "text", text: JSON.stringify(published, null, 2) }],
        };
      } catch (error) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    },
  });

  const requestPermissionsTool = defineTool({
    name: "github_request_token_permissions",
    description:
      "Request elevated GitHub App repository permissions (e.g. {\"issues\": \"write\"}) for the current task's GITHUB_TOKEN / GH_TOKEN. Requires explicit user approval (`agree to appeal` / `授权`) or decision-model authorization; if denied, explain why to the user and ask them to reply with `agree to appeal` or `授权`.",
    parameters: obj({
      permissions: map(oneOf(["read", "write"] as const), {
        description:
          'Map of GitHub App repository permission scopes to access level ("read" or "write"), e.g. {"issues": "write"}',
      }),
      reason: str({
        description:
          "Clear explanation of why these elevated permissions are needed and what specific GitHub action will be performed",
      }),
    }),
    replay: "unsafe",
    execute: async (args) => {
      const normalized = parseGithubPermissionsMap(args.permissions);
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      if (!normalized || reason.length === 0) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: "Invalid permission request: provide a non-empty permissions map (values 'read' or 'write') and a non-empty reason.",
            },
          ],
        };
      }
      if (!options.requestGithubTokenPermissions) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: "Elevated GitHub token permission requests are unavailable because the control-plane callback URL is not configured for this run.",
            },
          ],
        };
      }

      const res = await options.requestGithubTokenPermissions({
        permissions: normalized,
        reason,
      });

      if (res.approved) {
        if (res.token) {
          tokenManager.updateToken(res.token, res.expiresAt);
        }
        currentPermissions = { ...res.permissions };
        return {
          output: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  approved: true,
                  via: res.via,
                  permissions: res.permissions,
                  ...(res.expiresAt ? { expiresAt: res.expiresAt } : {}),
                  ...(res.reason ? { reason: res.reason } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      return {
        isError: true,
        output: [
          {
            type: "text",
            text: JSON.stringify(
              {
                approved: false,
                reason: res.reason,
                hint: res.hint,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  });

  const contextBudget = resolveSoftContextBudget(
    payload.gateway.contextWindow ?? 200_000,
    options.contextBudget,
  );
  let handoffsUsed = 0;

  const contextHandoffTool = defineTool({
    name: "context_handoff",
    description:
      "Reset the active model prompt to a fresh continuity anchor while keeping full thread history in the durable log. Call this when context grows large, when switching phases, or when prompted by <context_budget_exceeded>.",
    parameters: obj({
      summary: str({
        description:
          "Concise continuity summary of progress so far, key files/symbols inspected or edited, test results, and exact next steps.",
      }),
      goal: opt(
        str({
          description: "Current task goal or issue objective to carry forward.",
        }),
      ),
      openItems: opt(
        str({
          description: "Remaining tasks, blockers, or constraints to keep in mind.",
        }),
      ),
    }),
    replay: "unsafe",
    execute: async (args) => {
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      if (!summary) {
        return {
          isError: true,
          output: [{ type: "text", text: "context_handoff requires a non-empty `summary`." }],
        };
      }
      if (handoffsUsed >= contextBudget.maxHandoffsPerRun) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: `Handoff limit (${contextBudget.maxHandoffsPerRun}) reached for this run. Finish the task or summarize your findings directly.`,
            },
          ],
        };
      }
      handoffsUsed += 1;
      const sections: string[] = [];
      if (typeof args.goal === "string" && args.goal.trim().length > 0) {
        sections.push(`## Goal\n${args.goal.trim()}`);
      }
      sections.push(`## Continuity Summary\n${summary}`);
      if (typeof args.openItems === "string" && args.openItems.trim().length > 0) {
        sections.push(`## Remaining / Open Items\n${args.openItems.trim()}`);
      }
      sections.push("Continue from this handoff anchor without re-reading already summarized context unless needed.");
      return {
        output: [
          {
            type: "text",
            text: `Context handed off to a fresh anchor (${handoffsUsed}/${contextBudget.maxHandoffsPerRun}).`,
          },
        ],
        control: { handoff: sections.join("\n\n") },
      };
    },
  });

  let consecutiveIdenticalTurnKey: string | null = null;
  let consecutiveIdenticalTurnCount = 0;
  const maxConsecutiveIdenticalTurns = Math.max(
    2,
    options.runawayToolCallLimits?.maxConsecutiveIdenticalToolTurns ??
      DEFAULT_MAX_CONSECUTIVE_IDENTICAL_TOOL_TURNS,
  );

  const builtinExtension = defineExtension({
    name: "pi-bot",
    tools: [githubApiTool, publishTool, requestPermissionsTool, contextHandoffTool, ...mcpTools],
    hooks: [
      hook(GenerationTask, {
        beforeRequest({ messages }, api) {
          if (handoffsUsed >= contextBudget.maxHandoffsPerRun) {
            return undefined;
          }
          const updated = applyContextBudgetNotice(messages, {
            softMaxTokens: contextBudget.softMaxTokens,
            softMaxBytes: contextBudget.softMaxBytes,
            nowMs: api.now(),
          });
          if (!updated) {
            return undefined;
          }
          return { messages: [...updated.messages] };
        },
        afterResponse(message) {
          if (message.stopReason === "error" || message.stopReason === "aborted") {
            return;
          }
          let runawayReason = detectRunawayToolCalls(message.content, {
            isPartial: false,
            ...(options.runawayToolCallLimits
              ? { limits: options.runawayToolCallLimits }
              : {}),
          });
          if (!runawayReason) {
            const sigs: Array<{ readonly name: string; readonly key: string }> = [];
            for (const block of message.content) {
              const sig = toolCallSignature(block as unknown as Record<string, unknown>);
              if (sig) sigs.push(sig);
            }
            if (sigs.length > 0 && sigs.every((s) => s.key === sigs[0]!.key)) {
              if (sigs[0]!.key === consecutiveIdenticalTurnKey) {
                consecutiveIdenticalTurnCount += 1;
              } else {
                consecutiveIdenticalTurnKey = sigs[0]!.key;
                consecutiveIdenticalTurnCount = 1;
              }
              if (consecutiveIdenticalTurnCount >= maxConsecutiveIdenticalTurns) {
                runawayReason = `Runaway tool call loop detected: identical tool call "${sigs[0]!.name}" repeated across ${consecutiveIdenticalTurnCount} consecutive turns (threshold ${maxConsecutiveIdenticalTurns}).`;
              }
            } else {
              consecutiveIdenticalTurnKey = null;
              consecutiveIdenticalTurnCount = 0;
            }
          }
          if (runawayReason) {
            message.content = [];
            message.stopReason = "error";
            message.errorMessage = runawayReason;
          }
        },
      }),
    ],
    sections: [
      section("preamble", () =>
        [
          "You are pi-bot, an autonomous coding assistant running inside an isolated Fly Sprite microVM.",
          `Repository: ${payload.owner}/${payload.repo} (branch: ${payload.targetBranch}, sha: ${payload.targetSha}).`,
          payload.isForkPr || payload.allowedPublishBranch === null
            ? "A short-lived read-only repository GitHub token (`GITHUB_TOKEN` / `GH_TOKEN`) is available in `bash` for `git fetch`/`pull` and `gh`; pushing is disabled on this fork PR."
            : `A short-lived repository-scoped GitHub token (\`GITHUB_TOKEN\` / \`GH_TOKEN\`) is available in \`bash\` for \`git\` (\`fetch\`/\`pull\`/\`push\`) and \`gh\`. Only push to \`${payload.allowedPublishBranch}\` or a direct stacked child \`${payload.allowedPublishBranch}-<name>\` (its PR base must be \`${payload.allowedPublishBranch}\`), and NEVER push to \`${payload.defaultBranch}\`.`,
          `Current task token permissions: \`${JSON.stringify(currentPermissions)}\`. If a \`gh\` or GitHub operation requires broader repository permissions (for example \`issues: write\`), call \`github_request_token_permissions\` with the exact minimal scopes and reason. If the request is denied, explain the needed scopes/reason to the user and ask them to reply with \`agree to appeal\` or \`授权\`.`,
          "Use `github_connector_api` for GitHub REST API reads via the Sprites GitHub Connector and `github_publish_changes` to commit, push, and open/update PRs.",
          "Use `context_handoff` to compact long working context to a fresh anchor (while preserving durable history) when switching phases or prompted by `<context_budget_exceeded>`.",
          ...(rtkEnabled ? [RTK_AGENT_GUIDANCE] : []),
          "Inspect files with `read`, make precise edits with `edit` or `write`, and verify changes with `bash`.",
        ].join("\n"),
      ),
      ...(magpieContext.instructions
        ? [
            section("magpie_instructions", () => magpieContext.instructions!),
          ]
        : []),
      ...(magpieContext.skills.length > 0
        ? [
            section("magpie_skills", () =>
              [
                "Synced Magpie skills available in this Sprite (read `SKILL.md` before using):",
                ...magpieContext.skills.map(
                  (skill) =>
                    `- **${skill.name}** (\`${skill.path}/SKILL.md\`)${skill.note ? `: ${skill.note}` : ""}`,
                ),
              ].join("\n"),
            ),
          ]
        : []),
      ...(contextFiles.length > 0
        ? [
            section("project_context", () =>
              [
                "<untrusted_content source=\"default_branch_context_files\">",
                contextFiles
                  .map((file) => `## ${file.relativePath}\n\n${file.content}`)
                  .join("\n\n---\n\n"),
                "</untrusted_content>",
              ].join("\n"),
            ),
          ]
        : []),
    ],
  });

  const models = createModels();
  models.setProvider(createMagpieProvider(payload.gateway, options.magpieGatewayKey));

  const registry = createRegistry();
  const codingTools = defineExtension({
    name: "coding-tools",
    tools: [
      createReadTool(),
      createWriteTool(),
      createEditTool(),
      createBashTool({
        prepare: createRtkBashPrepare({
          ...options.rtk,
          enabled: rtkEnabled,
          env: options.rtk?.env ? { ...shellEnv, ...options.rtk.env } : shellEnv,
        }),
      }),
    ],
  });
  registry.install(codingTools);
  registry.install(builtinExtension);

  await fs.mkdir(path.dirname(payload.sessionPath), { recursive: true });
  const storage = await openNodeSqliteStorage(payload.sessionPath);
  const context = BACKGROUND_CONTEXT;

  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        stream: { timeoutMs: 120_000, maxRetries: 2 },
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 1000 },
        restartLimit: 5,
        steeringMode: "all",
        afterFailedRun: "continue",
      },
      onReport: (report) => {
        const errMsg =
          report.error instanceof Error ? report.error.message : String(report.error);
        reports.push(`${report.kind}: ${errMsg}`);
      },
      env: () =>
        new NodeExecutionEnv({
          cwd: payload.repoDir,
          shellEnv,
        }),
    },
    context,
  );

  try {
    const root = await harness.root(context, {
      agent: {
        model: {
          provider: payload.gateway.providerId,
          modelId: payload.gateway.modelId,
        },
        cwd: payload.repoDir,
        maxTurns: payload.maxTurns ?? 200,
      },
    });
    const hasStaleRun = await root.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, root.id);
      if (!live.run) return false;
      for (const subId of live.run.inputs) {
        const sub = await tx.submission(subId);
        if (sub?.requestId === payload.requestId) {
          return false;
        }
      }
      return true;
    }, context);
    harness.resume();
    if (hasStaleRun) {
      await Promise.race([
        root.abort(context).catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
      ]);
    }
    await root.configure(
      {
        model: {
          provider: payload.gateway.providerId,
          modelId: payload.gateway.modelId,
        },
        cwd: payload.repoDir,
        maxTurns: payload.maxTurns ?? 200,
      },
      context,
    );

    const idleTimeoutMs = Math.max(
      1000,
      (payload.idleTimeoutSeconds ?? payload.timeoutSeconds) * 1000,
    );
    const maxRuntimeMs =
      payload.maxRuntimeSeconds !== undefined && payload.maxRuntimeSeconds > 0
        ? payload.maxRuntimeSeconds * 1000
        : null;
    const watchdog: WatchdogConfig = {
      idleTimeoutMs,
      maxRuntimeMs,
      runStartedAtMs: Date.now(),
      pollIntervalMs:
        options.progressPollIntervalMs ??
        Math.min(MODEL_ERROR_POLL_INTERVAL_MS, Math.max(50, Math.floor(idleTimeoutMs / 4))),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.runawayToolCallLimits
        ? { runawayToolCallLimits: options.runawayToolCallLimits }
        : {}),
    };
    const admittedSteers: Array<{ deliveryId: string; submission: Submission }> = [];
    const steeredDeliveryIds: string[] = [];
    const processedSteerFiles = new Set<string>();
    let pollingStopped = false;
    let pollInFlight: Promise<void> | null = null;

    const pollSteerInbox = async (): Promise<void> => {
      if (pollingStopped || !payload.steerInboxDir) return;
      let entries: string[];
      try {
        entries = (await fs.readdir(payload.steerInboxDir))
          .filter((name) => name.endsWith(".json"))
          .sort();
      } catch {
        return;
      }

      for (const fileName of entries) {
        if (pollingStopped) break;
        if (processedSteerFiles.has(fileName)) continue;

        const fullPath = path.join(payload.steerInboxDir, fileName);
        let raw: string;
        try {
          raw = await fs.readFile(fullPath, "utf8");
        } catch {
          continue;
        }

        let msg: SteerMessagePayload;
        try {
          msg = JSON.parse(raw) as SteerMessagePayload;
        } catch {
          continue;
        }
        if (!msg || typeof msg.deliveryId !== "string" || typeof msg.prompt !== "string") {
          processedSteerFiles.add(fileName);
          continue;
        }

        processedSteerFiles.add(fileName);
        try {
          const submission = await root.submit(
            {
              type: "input",
              content: msg.prompt,
              requestId: `steer-${msg.deliveryId}`,
              whenBusy: "steer",
              whenIdle: "reject",
            },
            context,
          );
          admittedSteers.push({ deliveryId: msg.deliveryId, submission });
        } catch (error) {
          if (
            error instanceof ConversationIdle ||
            (error instanceof Error && error.name === "ConversationIdle")
          ) {
            // Turn already reached idle; control plane will rerun any unconsumed pending message.
            continue;
          }
          const errMsg = error instanceof Error ? error.message : String(error);
          reports.push(`steer_submit_error: ${errMsg}`);
        }
      }
    };

    const scheduleSteerPoll = (): void => {
      if (pollingStopped || pollInFlight) return;
      pollInFlight = pollSteerInbox().finally(() => {
        pollInFlight = null;
      });
    };

    const steerPollTimer = payload.steerInboxDir
      ? setInterval(scheduleSteerPoll, Math.max(50, payload.steerPollIntervalMs ?? 300))
      : undefined;
    steerPollTimer?.unref?.();

    try {
      const parts: string[] = [];
      const seenAnswerIds = new Set<unknown>();

      const continueIfCutOff = async (
        initial: Extract<SubmissionWaitOutcome, { status: "done" }>,
        requestPrefix: string,
      ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
        let current = initial;
        let cutOffCount = 0;
        while (current.stopReason === "length" && cutOffCount < MAX_CUT_OFFS) {
          cutOffCount += 1;
          const cont = await submitAndWait(
            root,
            CONTINUE_PROMPT,
            `${requestPrefix}-continue-${cutOffCount}`,
            watchdog,
          );
          if (cont.status === "unanswered") {
            return {
              ok: false,
              error: cont.error || "Run interrupted during continuation",
            };
          }
          if (!seenAnswerIds.has(cont.answerId)) {
            seenAnswerIds.add(cont.answerId);
            if (cont.text) parts.push(cont.text);
          }
          current = cont;
        }
        return { ok: true };
      };

      const turn = await submitAndWait(root, payload.prompt, payload.requestId, watchdog);

      if (turn.status === "unanswered") {
        return {
          success: false,
          response: turn.error || "Agent failed without an answer",
          error: turn.error || "Agent failed without an answer",
          syncMethod,
        };
      }

      seenAnswerIds.add(turn.answerId);
      if (turn.text) parts.push(turn.text);

      const contResult = await continueIfCutOff(turn, payload.requestId);
      if (!contResult.ok) {
        return {
          success: false,
          response: parts.join("\n\n") || contResult.error,
          error: contResult.error,
          syncMethod,
        };
      }

      // Wait for any active poll tick, then drain any admitted in-flight steer submissions.
      if (pollInFlight) {
        await pollInFlight;
      }
      await pollSteerInbox();

      let steerIdx = 0;
      while (steerIdx < admittedSteers.length) {
        const item = admittedSteers[steerIdx++]!;
        const steerOutcome = await awaitSubmissionOutcome(root, item.submission, watchdog);
        if (steerOutcome.status !== "done") {
          continue;
        }
        steeredDeliveryIds.push(item.deliveryId);
        if (!seenAnswerIds.has(steerOutcome.answerId)) {
          seenAnswerIds.add(steerOutcome.answerId);
          if (steerOutcome.text) parts.push(steerOutcome.text);
          const steerCont = await continueIfCutOff(steerOutcome, `steer-${item.deliveryId}`);
          if (!steerCont.ok) {
            break;
          }
        }
        if (pollInFlight) {
          await pollInFlight;
        }
        await pollSteerInbox();
      }

      if (parts.join("").trim().length === 0) {
        const summary = await submitAndWait(
          root,
          SUMMARY_PROMPT,
          `${payload.requestId}-summary`,
          watchdog,
        );
        if (summary.status === "done" && summary.text) {
          parts.push(summary.text);
        }
      }

      if (
        !latestPublished &&
        payload.autoPublish !== "none" &&
        !payload.isForkPr &&
        payload.allowedPublishBranch !== null
      ) {
        const worktreeBranch = await currentGitBranch(payload.repoDir);
        if (worktreeBranch === payload.allowedPublishBranch) {
          latestPublished =
            (await publishViaGitAndConnector({
              branchName: payload.allowedPublishBranch,
              commitMessage: `pi-bot: address #${payload.issueNumber}`,
              prTitle: `pi-bot: address #${payload.issueNumber}`,
              prBody: `Automated changes for #${payload.issueNumber}.`,
              createPr: !payload.isPullRequest && payload.autoPublish === "pr",
            })) ?? undefined;
        } else {
          reports.push(
            `auto_publish_skipped: worktree branch ${worktreeBranch ?? "<detached>"} is not "${payload.allowedPublishBranch}"`,
          );
        }
      }

      const finalResponse =
        parts.join("\n\n").trim() ||
        (latestPublished
          ? `Changes were published to \`${latestPublished.branchName}\` (${latestPublished.commitSha.slice(0, 7)}).`
          : "Task completed.");

      return {
        success: true,
        response: finalResponse,
        syncMethod,
        ...(latestPublished ? { published: latestPublished } : {}),
        ...(reports.length > 0 ? { reports } : {}),
        ...(steeredDeliveryIds.length > 0 ? { steeredDeliveryIds } : {}),
      };
    } finally {
      pollingStopped = true;
      if (steerPollTimer) clearInterval(steerPollTimer);
      if (pollInFlight) {
        await (pollInFlight as Promise<void>).catch(() => undefined);
      }
    }
    } finally {
      await harness.close(context).catch(() => undefined);
      checkpointAndBumpSessionRevision(payload.sessionPath);
    }
  } finally {
    tokenManager.stop();
  }
}
