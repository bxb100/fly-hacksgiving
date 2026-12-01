import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

import { redactSensitiveText } from "../shared/http.js";
import { MagpieRemoteClient } from "../shared/magpie-client.js";
import {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_STEERS_PER_TURN,
  type InFlightMode,
  MAGPIE_CONFIG_PATH,
  type MagpieRepoConfig,
  type MagpieSteerRules,
  parseMagpieYaml,
  resolveGatewayConfig,
  resolveGatewayToken,
} from "../shared/magpie-config.js";
import { buildAgentPrompt, buildSteerPrompt } from "../shared/prompts.js";
import {
  type GitHubPermissionLevel,
  type BootstrapRailpackPayload,
  type MaterializePayload,
  type MaterializeResult,
  mergeGithubPermissions,
  parseGithubPermissionsMap,
  permissionsAlreadySatisfied,
  type RefreshGithubTokenRequestPayload,
  type RequestGithubTokenPermissionsPayload,
  type RequestGithubTokenPermissionsResponsePayload,
  type RunnerRunningState,
  type RunnerTaskPayload,
  type RunnerTaskResult,
  type SteerMessagePayload,
  type TaskCompleteCallbackPayload,
} from "../shared/protocol.js";
import {
  ControlDb,
  type JobDispatchMeta,
  type JobPhase,
  type JobRecord,
  type MentionJobPayload,
  type RefreshSnapshotJobPayload,
  type RepoSpriteRecord,
  type ThreadMessageRecord,
} from "./db.js";
import {
  evaluatePermissionDecision,
  findProgrammaticPermissionApproval,
  type PermissionApprovalMessage,
  resolveRepoDecisionConfig,
} from "./decision.js";
import type { BotEnv } from "./env.js";
import {
  GitHubAppClient,
  type GitHubReaction,
  type GitHubReactionTarget,
  reactionTargetOf,
} from "./github-app.js";
import {
  FLY6PN_SETUP_VERSION,
  installSpriteToolkit,
  waitForFly6pnReady,
  type SpriteBackend,
  type SpriteExecOutput,
  type SpriteInstance,
  type SpriteSessionInfo,
} from "./sprites.js";

export interface OrchestratorDeps {
  readonly env: BotEnv;
  readonly db: ControlDb;
  readonly github: GitHubAppClient;
  readonly sprites: SpriteBackend;
  readonly toolkitInstaller?: (sprite: SpriteInstance, runnerPath: string) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (msg: string) => void;
  readonly tokenRefreshMinIntervalMs?: number;
  readonly maxTokenRefreshesPerAttempt?: number;
  readonly evaluatePermissionDecision?: typeof evaluatePermissionDecision;
  readonly permissionRequestMinIntervalMs?: number;
  readonly maxPermissionRequestsPerAttempt?: number;
}

const DEFAULT_TOKEN_REFRESH_MIN_INTERVAL_MS = 60_000;
const DEFAULT_MAX_TOKEN_REFRESHES_PER_ATTEMPT = 24;
const DEFAULT_PERMISSION_REQUEST_MIN_INTERVAL_MS = 5_000;
const DEFAULT_MAX_PERMISSION_REQUESTS_PER_ATTEMPT = 10;

function defaultTaskPermissions(
  isReadOnlyTask: boolean,
): Record<string, GitHubPermissionLevel> {
  return isReadOnlyTask
    ? { contents: "read", pull_requests: "read", issues: "read", metadata: "read" }
    : { contents: "write", pull_requests: "write", issues: "read", metadata: "read" };
}

function summarizePublicError(message: string, deliveryId: string): string {
  const scrubbed = redactSensitiveText(message)
    .replace(/\s+/g, " ")
    .trim();
  const short = scrubbed.length > 360 ? `${scrubbed.slice(0, 360)}...` : scrubbed;
  return [
    "### pi-bot failed",
    "",
    short || "Task failed with an unexpected error.",
    "",
    `Run ID: \`${deliveryId}\``,
  ].join("\n");
}

function formatBotComment(result: RunnerTaskResult, deliveryId: string): string {
  if (!result.success) {
    return summarizePublicError(result.error ?? result.response ?? "Unknown error", deliveryId);
  }

  const lines = [result.response.trim()];
  if (result.published) {
    lines.push("", "---");
    const details: string[] = [
      `Branch: \`${result.published.branchName}\``,
      `Commit: \`${result.published.commitSha.slice(0, 7)}\``,
    ];
    if (result.published.prUrl) {
      details.push(`PR: ${result.published.prUrl}`);
    }
    lines.push(details.join(" | "));
  }
  return lines.join("\n");
}

async function writeFileAtomic(targetPath: string, data: Buffer): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`,
  );
  const handle = await fs.open(tmpPath, "w", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmpPath, targetPath);

  const dirHandle = await fs.open(dir, "r").catch(() => null);
  if (dirHandle) {
    await dirHandle.sync().catch(() => undefined);
    await dirHandle.close().catch(() => undefined);
  }
}

function inspectSqliteFile(
  filePath: string,
): { ok: true; userVersion: number } | { ok: false } {
  try {
    const db = new DatabaseSync(filePath, { readOnly: true });
    try {
      const check = db.prepare("PRAGMA integrity_check").get() as
        | { integrity_check?: string }
        | undefined;
      if (check?.integrity_check !== "ok") {
        return { ok: false };
      }
      const ver = db.prepare("PRAGMA user_version").get() as
        | { user_version?: number }
        | undefined;
      return { ok: true, userVersion: ver?.user_version ?? 0 };
    } finally {
      db.close();
    }
  } catch {
    return { ok: false };
  }
}

async function removeSqliteSidecars(dbPath: string): Promise<void> {
  await Promise.all([
    fs.rm(`${dbPath}-wal`, { force: true }),
    fs.rm(`${dbPath}-shm`, { force: true }),
  ]).catch(() => undefined);
}

interface ActiveTurnHandle {
  readonly jobId: number;
  readonly sprite: SpriteInstance;
  readonly actors: Set<string>;
  readonly inFlightMode: InFlightMode;
  readonly steerRules: MagpieSteerRules | undefined;
  readonly steerDir: string;
  steersInjected: number;
}

export interface ExplicitRequestDispatchResult {
  readonly enqueued: boolean;
  readonly merged: boolean;
  readonly steered: boolean;
  readonly jobId?: number;
}

export type TaskCallbackResult =
  | {
      readonly ok: true;
      readonly status: "finalized" | "already_finalized";
      readonly outcome?: "done" | "failed";
    }
  | {
      readonly ok: false;
      readonly statusCode: 401 | 404 | 409;
      readonly error: string;
    };

export type GithubTokenRefreshResult =
  | {
      readonly ok: true;
      readonly token: string;
      readonly expiresAt?: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: 401 | 404 | 409 | 429 | 500;
      readonly error: string;
    };

export type GithubTokenPermissionRequestResult =
  | RequestGithubTokenPermissionsResponsePayload
  | {
      readonly ok: false;
      readonly statusCode: 400 | 401 | 404 | 409 | 429 | 500;
      readonly error: string;
    };

function hashCallbackToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function verifyCallbackToken(
  token: string | undefined,
  expectedHash: string | null,
): boolean {
  if (!token || !expectedHash) return false;
  const actualBuf = Buffer.from(hashCallbackToken(token), "hex");
  const expectedBuf = Buffer.from(expectedHash, "hex");
  if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

function parseMatchingOutputJson(
  outputBuf: Buffer | null,
  job: JobRecord,
  options?: { readonly requireIdentity?: boolean },
): RunnerTaskResult | null {
  if (!outputBuf || outputBuf.byteLength === 0) return null;
  let parsed: RunnerTaskResult;
  try {
    parsed = JSON.parse(outputBuf.toString("utf8")) as RunnerTaskResult;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.success !== "boolean") {
    return null;
  }
  if (options?.requireIdentity) {
    if (
      parsed.deliveryId !== job.deliveryId ||
      parsed.attempt !== job.attempt ||
      parsed.jobId !== job.id
    ) {
      return null;
    }
    return parsed;
  }
  if (parsed.deliveryId !== undefined && parsed.deliveryId !== job.deliveryId) {
    return null;
  }
  if (parsed.attempt !== undefined && parsed.attempt !== job.attempt) {
    return null;
  }
  if (parsed.jobId !== undefined && parsed.jobId !== job.id) {
    return null;
  }
  return parsed;
}

function threadTurnKey(repoFullName: string, issueNumber: number): string {
  return `${repoFullName.toLowerCase()}#${issueNumber}`;
}

export class JobOrchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly installToolkit: (sprite: SpriteInstance, runnerPath: string) => Promise<void>;
  private readonly logFn: (msg: string) => void;
  private readonly activeWorkers = new Set<Promise<void>>();
  private readonly activeJobAborters = new Map<number, AbortController>();
  private readonly activeTurns = new Map<string, ActiveTurnHandle>();
  private readonly finalizingJobs = new Map<number, Promise<"done" | "failed">>();
  private readonly ephemeralTaskTokens = new Map<number, Set<string>>();
  private debounceTimer: NodeJS.Timeout | undefined;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private reconciling = false;
  private stopped = false;

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.installToolkit = deps.toolkitInstaller ?? installSpriteToolkit;
    this.logFn = deps.log ?? ((msg) => console.log(msg));
  }

  private logEvent(
    event: string,
    fields: Record<string, unknown>,
  ): void {
    this.logFn(
      JSON.stringify({
        ts: new Date().toISOString(),
        service: "pi-bot",
        event,
        ...fields,
      }),
    );
  }

  private trackEphemeralToken(jobId: number, token: string): void {
    let tokens = this.ephemeralTaskTokens.get(jobId);
    if (!tokens) {
      tokens = new Set<string>();
      this.ephemeralTaskTokens.set(jobId, tokens);
    }
    tokens.add(token);
  }

  private async revokeTrackedTokens(jobId: number): Promise<void> {
    const tokens = this.ephemeralTaskTokens.get(jobId);
    if (!tokens) return;
    this.ephemeralTaskTokens.delete(jobId);
    await Promise.all(
      [...tokens].map((token) =>
        this.deps.github.revokeInstallationToken(token).catch(() => undefined),
      ),
    );
  }

  private scheduleDebounceWakeup(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.stopped) return;

    const nextRunAfterMs = this.deps.db.getNextQueuedRunAfterMs();
    if (nextRunAfterMs === null) return;

    const delayMs = Math.min(2_147_483_647, Math.max(10, nextRunAfterMs - Date.now()));
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (!this.stopped) {
        this.kick();
      }
    }, delayMs);
    this.debounceTimer.unref?.();
  }

  kick(): void {
    if (this.stopped) return;
    const maxWorkers = Math.max(1, this.deps.env.concurrency);
    while (this.activeWorkers.size < maxWorkers) {
      const job = this.deps.db.claimNextJob(this.deps.env.jobLeaseSeconds);
      if (!job) break;
      const worker = this.runJobWorker(job).finally(() => {
        this.activeWorkers.delete(worker);
        if (!this.stopped) {
          this.kick();
        }
      });
      this.activeWorkers.add(worker);
    }
    this.scheduleDebounceWakeup();
  }

  async stop(graceTimeoutMs = 10_000): Promise<void> {
    this.stopped = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    for (const [jobId, controller] of this.activeJobAborters.entries()) {
      controller.abort(new Error("Control plane shutting down"));
      this.deps.db.markJobInterrupted(jobId);
    }
    if (this.activeWorkers.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.activeWorkers]),
        sleep(graceTimeoutMs),
      ]);
    }
  }

  /**
   * Start periodic reconciliation for remotely dispatched Sprite tasks so missed callbacks
   * or Sprite crashes recover automatically.
   */
  startReconciler(): void {
    if (this.reconcileTimer || this.stopped) return;
    void this.reconcileDispatchedJobs().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logEvent("reconcile_error", { error: redactSensitiveText(msg) });
    });
    const intervalMs = Math.max(5_000, this.deps.env.reconcileIntervalSeconds * 1000);
    this.reconcileTimer = setInterval(() => {
      if (this.stopped) return;
      void this.reconcileDispatchedJobs().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logEvent("reconcile_error", { error: redactSensitiveText(msg) });
      });
    }, intervalMs);
    this.reconcileTimer.unref?.();
  }

  private shouldUseAsyncDispatch(sprite: SpriteInstance): boolean {
    return (
      this.deps.env.execMode === "async" &&
      Boolean(this.deps.env.callbackBaseUrl) &&
      typeof sprite.startDetachedSession === "function"
    );
  }

  private async writeSteerToSprite(input: {
    readonly sprite: SpriteInstance;
    readonly steerDir: string;
    readonly steerSeq: number;
    readonly insertedId: number | undefined;
    readonly payload: MentionJobPayload;
  }): Promise<void> {
    const bufferedCandidates = this.deps.db.listThreadMessages(
      input.payload.repoFullName,
      input.payload.issueNumber,
      ["buffered"],
    );
    const steerPrompt = buildSteerPrompt({
      actor: input.payload.actor,
      userPrompt: input.payload.userPrompt,
      ...(input.payload.reviewCommentPath
        ? { reviewCommentPath: input.payload.reviewCommentPath }
        : {}),
      ...(input.payload.reviewCommentLine !== undefined
        ? { reviewCommentLine: input.payload.reviewCommentLine }
        : {}),
      ...(input.payload.reviewCommentDiffHunk
        ? { reviewCommentDiffHunk: input.payload.reviewCommentDiffHunk }
        : {}),
      ...(bufferedCandidates.length > 0
        ? {
            candidateContext: bufferedCandidates.map((c) => ({
              actor: c.actor,
              body: c.rawBody || c.userPrompt,
              createdAt: c.createdAt,
              ...(c.reviewCommentPath ? { reviewCommentPath: c.reviewCommentPath } : {}),
              ...(c.reviewCommentLine !== null
                ? { reviewCommentLine: c.reviewCommentLine }
                : {}),
            })),
          }
        : {}),
    });

    const safeDelivery = input.payload.deliveryId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const steerFile = `${input.steerDir}/${String(input.steerSeq).padStart(4, "0")}-${safeDelivery}.json`;
    const steerPayload: SteerMessagePayload = {
      id: input.insertedId ?? input.steerSeq,
      deliveryId: input.payload.deliveryId,
      actor: input.payload.actor,
      prompt: steerPrompt,
      createdAt: new Date().toISOString(),
    };

    await input.sprite.writeFile(
      steerFile,
      JSON.stringify(steerPayload, null, 2),
      0o600,
    );
  }

  /**
   * Dispatch an explicit request through debounce/merge or in-flight steering.
   */
  async handleExplicitRequest(
    payload: MentionJobPayload,
    options?: {
      readonly repoConfig?: MagpieRepoConfig;
      readonly rawBody?: string;
    },
  ): Promise<ExplicitRequestDispatchResult> {
    const inserted = this.deps.db.insertThreadMessage({
      payload,
      ...(options?.rawBody !== undefined ? { rawBody: options.rawBody } : {}),
      level: "explicit_request",
      status: "pending",
    });

    if (!inserted.inserted && this.deps.db.hasJobByDeliveryId(payload.deliveryId)) {
      return { enqueued: false, merged: false, steered: false };
    }

    const actorKey = payload.actor.trim().toLowerCase();
    const canAllowSteer = (
      rules: MagpieSteerRules | undefined,
      actors: ReadonlySet<string>,
      steersInjected: number,
    ): boolean => {
      const maxSteers = rules?.maxSteersPerTurn ?? DEFAULT_MAX_STEERS_PER_TURN;
      return (
        !(rules?.explicitTriggerOnly && !payload.viaTrigger) &&
        !(rules?.sameActorOnly && !actors.has(actorKey)) &&
        steersInjected < maxSteers
      );
    };

    const turnKey = threadTurnKey(payload.repoFullName, payload.issueNumber);
    const active = this.activeTurns.get(turnKey);
    if (
      active &&
      active.inFlightMode === "steer" &&
      canAllowSteer(active.steerRules, active.actors, active.steersInjected)
    ) {
      active.steersInjected += 1;
      const steerSeq = active.steersInjected;
      try {
        await this.writeSteerToSprite({
          sprite: active.sprite,
          steerDir: active.steerDir,
          steerSeq,
          insertedId: inserted.id,
          payload,
        });
        active.actors.add(actorKey);
        this.logEvent("steer_injected", {
          jobId: active.jobId,
          deliveryId: payload.deliveryId,
          repo: payload.repoFullName,
          issue: payload.issueNumber,
          steerSeq,
          mode: "sync",
        });
        return {
          enqueued: true,
          merged: false,
          steered: true,
          jobId: active.jobId,
        };
      } catch (error) {
        active.steersInjected = Math.max(0, active.steersInjected - 1);
        this.logEvent("steer_inject_fallback", {
          jobId: active.jobId,
          deliveryId: payload.deliveryId,
          repo: payload.repoFullName,
          issue: payload.issueNumber,
          error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        });
      }
    } else if (!active && payload.issueNumber > 0) {
      // Support cross-restart in-flight steering for remotely dispatched Sprite sessions.
      const runningJob = this.deps.db.findRunningMentionJobForIssue(
        payload.repoFullName,
        payload.issueNumber,
      );
      const meta = runningJob?.dispatchMeta;
      if (
        runningJob &&
        runningJob.phase === "dispatched" &&
        meta &&
        meta.inFlightMode === "steer" &&
        canAllowSteer(meta.steerRules, new Set(meta.actors), meta.steersInjected)
      ) {
        try {
          const { sprite } = await this.deps.sprites.ensureSprite(payload.repoFullName);
          let remoteStillRunning = true;
          if (
            runningJob.remoteSessionId &&
            runningJob.remoteSessionId !== "starting"
          ) {
            const sessions =
              typeof sprite.listSessions === "function"
                ? await sprite.listSessions().catch(() => null)
                : null;
            if (sessions !== null) {
              const liveness = await this.isDispatchedJobAliveOnSprite(
                sprite,
                runningJob,
                sessions,
              );
              remoteStillRunning = liveness.alive;
            }
          }
          if (remoteStillRunning) {
            const steerSeq = meta.steersInjected + 1;
            const steerDir = meta.steerDir ?? "/var/lib/pi-bot/steer";
            await this.writeSteerToSprite({
              sprite,
              steerDir,
              steerSeq,
              insertedId: inserted.id,
              payload,
            });
            const nextActors = meta.actors.includes(actorKey)
              ? meta.actors
              : [...meta.actors, actorKey];
            const prevSteeredIds = meta.steeredDeliveryIds ?? [];
            const nextSteeredIds = prevSteeredIds.includes(payload.deliveryId)
              ? prevSteeredIds
              : [...prevSteeredIds, payload.deliveryId];
            this.deps.db.updateJobDispatchMeta(runningJob.id, {
              ...meta,
              actors: nextActors,
              steersInjected: steerSeq,
              steeredDeliveryIds: nextSteeredIds,
            });
            this.logEvent("steer_injected", {
              jobId: runningJob.id,
              deliveryId: payload.deliveryId,
              repo: payload.repoFullName,
              issue: payload.issueNumber,
              steerSeq,
              mode: "dispatched",
            });
            return {
              enqueued: true,
              merged: false,
              steered: true,
              jobId: runningJob.id,
            };
          }
        } catch (error) {
          this.logEvent("steer_inject_fallback", {
            jobId: runningJob.id,
            deliveryId: payload.deliveryId,
            repo: payload.repoFullName,
            issue: payload.issueNumber,
            error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
          });
        }
      }
    }

    const debounceMs =
      options?.repoConfig?.reply?.debounceMs ??
      this.deps.env.debounceMs ??
      DEFAULT_DEBOUNCE_MS;
    const queued = this.deps.db.upsertOrMergeMentionJob(payload, { debounceMs });
    this.kick();
    return {
      enqueued: queued.enqueued,
      merged: queued.merged,
      steered: false,
      jobId: queued.id,
    };
  }

  private async runJobWorker(firstJob: JobRecord): Promise<void> {
    let current: JobRecord | undefined = firstJob;
    while (current && !this.stopped) {
      await this.processJob(current);
      if (this.stopped) break;
      current = this.deps.db.claimNextJob(this.deps.env.jobLeaseSeconds);
    }
  }

  private setPhase(job: JobRecord, phase: JobPhase): void {
    this.deps.db.updateJobPhase(job.id, phase);
    this.logEvent("job_phase", {
      jobId: job.id,
      deliveryId: job.deliveryId,
      repo: job.repoFullName,
      kind: job.payload.kind,
      attempt: job.attempt,
      phase,
    });
  }

  private async updateReactionsForTurn(
    fallbackPayload: MentionJobPayload,
    fallbackTarget: GitHubReactionTarget,
    fallbackEyesId: number | undefined,
    claimedRequests: readonly ThreadMessageRecord[],
    steeredMessages: readonly ThreadMessageRecord[],
    nextReaction: Exclude<GitHubReaction, "eyes">,
  ): Promise<void> {
    const seen = new Set<string>();
    const targets: Array<{
      deliveryId: string;
      installationId: number;
      owner: string;
      repo: string;
      target: GitHubReactionTarget;
      eyesId: number | undefined;
    }> = [];

    for (const msg of [...claimedRequests, ...steeredMessages]) {
      if (seen.has(msg.deliveryId)) continue;
      seen.add(msg.deliveryId);
      targets.push({
        deliveryId: msg.deliveryId,
        installationId: msg.installationId,
        owner: msg.owner,
        repo: msg.repo,
        target: reactionTargetOf({
          triggerItemType: msg.triggerItemType,
          ...(msg.triggerCommentId !== null ? { triggerCommentId: msg.triggerCommentId } : {}),
          issueNumber: msg.issueNumber,
        }),
        eyesId:
          msg.eyesReactionId !== null
            ? msg.eyesReactionId
            : msg.deliveryId === fallbackPayload.deliveryId
              ? fallbackEyesId
              : undefined,
      });
    }

    if (targets.length === 0) {
      targets.push({
        deliveryId: fallbackPayload.deliveryId,
        installationId: fallbackPayload.installationId,
        owner: fallbackPayload.owner,
        repo: fallbackPayload.repo,
        target: fallbackTarget,
        eyesId: fallbackEyesId,
      });
    }

    for (const item of targets) {
      if (item.eyesId !== undefined) {
        await this.deps.github
          .deleteReaction(item.installationId, item.owner, item.repo, item.target, item.eyesId)
          .catch(() => undefined);
      }
      await this.deps.github
        .addReaction(item.installationId, item.owner, item.repo, item.target, nextReaction)
        .catch(() => undefined);
    }
  }

  private async computeRunnerHash(): Promise<string> {
    const runnerBytes = await fs.readFile(this.deps.env.runnerBundlePath);
    return createHash("sha256")
      .update(runnerBytes)
      .update(`fly6pn:${FLY6PN_SETUP_VERSION}`)
      .digest("hex")
      .slice(0, 24);
  }

  private async syncMagpieLibraryToSprite(
    sprite: SpriteInstance,
    gatewayUrl: string,
    gatewayToken: string | undefined,
  ): Promise<string> {
    const magpieRoot = "/opt/pi-bot/magpie";
    await sprite.exec(`rm -rf ${magpieRoot} && mkdir -p ${magpieRoot}/skills`).catch(() => undefined);
    await sprite.mkdir(`${magpieRoot}/skills`);

    if (!gatewayToken) {
      await sprite.writeFile(
        `${magpieRoot}/manifest.json`,
        JSON.stringify({ etag: "", instructionsActive: "", skills: [] }, null, 2),
        0o644,
      );
      return "";
    }

    const client = new MagpieRemoteClient({
      gatewayUrl,
      token: gatewayToken,
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
    });

    const lib = await client.fetchLibrary().catch(() => null);
    if (!lib || lib.notModified) {
      await sprite.writeFile(
        `${magpieRoot}/manifest.json`,
        JSON.stringify({ etag: "", instructionsActive: "", skills: [] }, null, 2),
        0o644,
      );
      return "";
    }

    const snap = lib.snapshot;
    if (snap.instructionsText.trim().length > 0) {
      await sprite.writeFile(`${magpieRoot}/AGENTS.md`, snap.instructionsText, 0o644);
    }

    const skillMetas: Array<{ name: string; note?: string; path: string }> = [];
    for (const skill of snap.skills) {
      const safeName = skill.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const skillDir = `${magpieRoot}/skills/${safeName}`;
      await sprite.mkdir(skillDir);
      const execSet = new Set(skill.exec);
      for (const [relPath, content] of Object.entries(skill.files)) {
        const cleanRel = path.posix.normalize(relPath).replace(/^\/+/, "");
        if (!cleanRel || cleanRel === ".." || cleanRel.startsWith("../")) continue;
        const mode = execSet.has(relPath) ? 0o755 : 0o644;
        await sprite.writeFile(`${skillDir}/${cleanRel}`, content, mode);
      }
      skillMetas.push({
        name: skill.name,
        ...(skill.note ? { note: skill.note } : {}),
        path: skillDir,
      });
    }

    await sprite.writeFile(
      `${magpieRoot}/manifest.json`,
      JSON.stringify(
        {
          etag: snap.etag,
          instructionsActive: snap.instructionsActive,
          skills: skillMetas,
        },
        null,
        2,
      ),
      0o644,
    );

    return snap.etag;
  }

  private async rebuildBaseSnapshot(
    job: JobRecord,
    sprite: SpriteInstance,
    installationId: number,
    owner: string,
    repo: string,
    defaultBranch: string,
    gatewayUrl: string,
    gatewayToken: string | undefined,
    runnerHash: string,
  ): Promise<RepoSpriteRecord> {
    const repoFullName = `${owner}/${repo}`;
    this.setPhase(job, "bootstrap");
    await this.installToolkit(sprite, this.deps.env.runnerBundlePath);

    const gitIdentity = await this.deps.github.getBotGitIdentity(installationId);
    const materializePayload: MaterializePayload = {
      owner,
      repo,
      ref: defaultBranch,
      destDir: "/workspace/repo",
      gitIdentity,
    };
    await sprite.writeFile(
      "/var/lib/pi-bot/materialize.json",
      JSON.stringify(materializePayload, null, 2),
      0o644,
    );

    const scopedCloneToken = await this.deps.github.createScopedInstallationToken({
      installationId,
      repositoryName: repo,
      permissions: { contents: "read", metadata: "read" },
    });

    let matExec: SpriteExecOutput;
    try {
      matExec = await sprite.exec(
        'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:$PATH"; node /opt/pi-bot/runner.mjs materialize /var/lib/pi-bot/materialize.json /var/lib/pi-bot/materialize-out.json',
        {
          env: { GITHUB_TOKEN: scopedCloneToken.token },
          timeoutMs: 10 * 60_000,
        },
      );
    } finally {
      await this.deps.github.revokeInstallationToken(scopedCloneToken.token).catch(() => undefined);
    }
    if (matExec.exitCode !== 0) {
      throw new Error(
        `Materializing ${repoFullName}@${defaultBranch} via git clone failed (${matExec.exitCode}): ${matExec.stderr || matExec.stdout}`,
      );
    }
    const matOutBuf = await sprite.readFile("/var/lib/pi-bot/materialize-out.json");
    if (!matOutBuf) {
      throw new Error("Missing /var/lib/pi-bot/materialize-out.json after materialize");
    }
    const matResult = JSON.parse(matOutBuf.toString("utf8")) as MaterializeResult;

    const bootstrapPayload: BootstrapRailpackPayload = {
      repoDir: "/workspace/repo",
      outDir: "/opt/pi-bot",
      runBuild: this.deps.env.railpackRunBuild,
    };
    await sprite.writeFile(
      "/var/lib/pi-bot/bootstrap.json",
      JSON.stringify(bootstrapPayload, null, 2),
      0o644,
    );

    const rpExec = await sprite.exec(
      'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:$PATH"; node /opt/pi-bot/runner.mjs bootstrap-railpack /var/lib/pi-bot/bootstrap.json /var/lib/pi-bot/bootstrap-out.json',
      { timeoutMs: 15 * 60_000 },
    );
    if (rpExec.exitCode !== 0) {
      throw new Error(
        `Railpack bootstrap failed for ${repoFullName} (${rpExec.exitCode}): ${rpExec.stderr || rpExec.stdout}`,
      );
    }

    const magpieEtag = await this.syncMagpieLibraryToSprite(sprite, gatewayUrl, gatewayToken);
    const etagShort = magpieEtag.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "none";
    await sprite
      .exec(
        "rm -rf /var/lib/pi-bot/output.json /var/lib/pi-bot/running.json /var/lib/pi-bot/runner.log /var/lib/pi-bot/session.sqlite /var/lib/pi-bot/session.sqlite-wal /var/lib/pi-bot/session.sqlite-shm /var/lib/pi-bot/task.json /var/lib/pi-bot/steer",
      )
      .catch(() => undefined);
    const checkpointId = await sprite.createCheckpoint(
      `base:${repoFullName}:${matResult.sha.slice(0, 7)}:${etagShort}`,
    );

    return this.deps.db.upsertRepoSprite({
      repoFullName,
      spriteName: sprite.name,
      baseCheckpointId: checkpointId,
      repoRev: matResult.sha,
      magpieLibraryEtag: magpieEtag,
      runnerHash,
      defaultBranch,
    });
  }

  private async salvageSpriteSessionBeforeRestore(
    sprite: SpriteInstance,
    hostThreadDb: string,
    repoFullName: string,
    issueNumber: number,
  ): Promise<void> {
    const spriteBuf = await sprite.readFile("/var/lib/pi-bot/session.sqlite").catch(() => null);
    if (!spriteBuf || spriteBuf.byteLength === 0) return;
    if (spriteBuf.byteLength > this.deps.env.sessionMaxBytes) {
      this.logEvent("session_salvage_skipped", {
        repo: repoFullName,
        issue: issueNumber,
        bytes: spriteBuf.byteLength,
        reason: "exceeds_max_bytes",
      });
      return;
    }

    const tmpFile = path.join(
      os.tmpdir(),
      `pi-bot-salvage-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
    );
    try {
      await fs.writeFile(tmpFile, spriteBuf);
      const spriteCheck = inspectSqliteFile(tmpFile);
      if (!spriteCheck.ok) return;

      const hostCheck = inspectSqliteFile(hostThreadDb);
      if (!hostCheck.ok || spriteCheck.userVersion > hostCheck.userVersion) {
        await writeFileAtomic(hostThreadDb, spriteBuf);
        this.deps.db.upsertThread({
          repoFullName,
          issueNumber,
          sessionRevision: spriteCheck.userVersion,
          sessionBytes: spriteBuf.byteLength,
        });
        this.logEvent("session_salvaged", {
          repo: repoFullName,
          issue: issueNumber,
          userVersion: spriteCheck.userVersion,
          bytes: spriteBuf.byteLength,
        });
      }
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => undefined);
    }
  }

  private async readHostSessionForPush(
    hostThreadDb: string,
    repoFullName: string,
    issueNumber: number,
  ): Promise<{ bytes: Buffer; userVersion: number } | null> {
    await removeSqliteSidecars(hostThreadDb);
    let buf: Buffer;
    try {
      buf = await fs.readFile(hostThreadDb);
    } catch {
      return null;
    }
    if (buf.byteLength === 0) return null;
    if (buf.byteLength > this.deps.env.sessionMaxBytes) {
      throw new Error(
        `Session database exceeds PI_BOT_SESSION_MAX_BYTES (${buf.byteLength} > ${this.deps.env.sessionMaxBytes})`,
      );
    }

    const check = inspectSqliteFile(hostThreadDb);
    if (!check.ok) {
      const quarantined = `${hostThreadDb}.corrupt.${Date.now()}`;
      await fs.rename(hostThreadDb, quarantined).catch(() => undefined);
      this.logEvent("session_quarantined", {
        repo: repoFullName,
        issue: issueNumber,
        quarantinedPath: quarantined,
      });
      return null;
    }
    return { bytes: buf, userVersion: check.userVersion };
  }

  private async pullAndPersistSession(
    sprite: SpriteInstance,
    hostThreadDb: string,
    repoFullName: string,
    issueNumber: number,
    workBranch?: string,
  ): Promise<void> {
    const updatedSession = await sprite
      .readFile("/var/lib/pi-bot/session.sqlite")
      .catch(() => null);
    if (!updatedSession || updatedSession.byteLength === 0) return;

    if (updatedSession.byteLength > this.deps.env.sessionMaxBytes) {
      this.logEvent("session_pull_rejected", {
        repo: repoFullName,
        issue: issueNumber,
        bytes: updatedSession.byteLength,
      });
      return;
    }

    const tmpFile = path.join(
      os.tmpdir(),
      `pi-bot-pull-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
    );
    try {
      await fs.writeFile(tmpFile, updatedSession);
      const check = inspectSqliteFile(tmpFile);
      if (!check.ok) {
        this.logEvent("session_pull_corrupt", {
          repo: repoFullName,
          issue: issueNumber,
        });
        return;
      }
      await writeFileAtomic(hostThreadDb, updatedSession);
      await removeSqliteSidecars(hostThreadDb);
      this.deps.db.upsertThread({
        repoFullName,
        issueNumber,
        sessionRevision: check.userVersion,
        sessionBytes: updatedSession.byteLength,
        ...(workBranch !== undefined ? { workBranch } : {}),
      });
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => undefined);
    }
  }

  private async processRefreshSnapshotJob(
    job: JobRecord,
    p: RefreshSnapshotJobPayload,
    startedAt: number,
  ): Promise<void> {
    const magpieRaw = await this.deps.github.getFileContent(
      p.installationId,
      p.owner,
      p.repo,
      MAGPIE_CONFIG_PATH,
      p.defaultBranch,
    );
    if (magpieRaw === null) {
      this.deps.db.completeJob(job.id, { durationMs: Date.now() - startedAt });
      return;
    }

    const repoConfig = parseMagpieYaml(magpieRaw);
    const gatewayConfig = resolveGatewayConfig(repoConfig, {
      MAGPIE_GATEWAY_URL: this.deps.env.magpieGatewayUrl,
      MAGPIE_GATEWAY_API: this.deps.env.magpieGatewayApi,
    });
    const gatewayToken = resolveGatewayToken(repoConfig, {
      MAGPIE_GATEWAY_KEY: this.deps.env.magpieGatewayKey,
    });

    const { sprite } = await this.deps.sprites.ensureSprite(p.repoFullName);
    const runnerHash = await this.computeRunnerHash();

    const record = await this.rebuildBaseSnapshot(
      job,
      sprite,
      p.installationId,
      p.owner,
      p.repo,
      p.defaultBranch,
      gatewayConfig.baseUrl,
      gatewayToken,
      runnerHash,
    );

    const durationMs = Date.now() - startedAt;
    this.deps.db.completeJob(job.id, {
      publishedSha: record.repoRev,
      durationMs,
    });
    this.logEvent("snapshot_refreshed", {
      jobId: job.id,
      deliveryId: p.deliveryId,
      repo: p.repoFullName,
      reason: p.reason,
      repoRev: record.repoRev,
      checkpointId: record.baseCheckpointId,
      magpieLibraryEtag: record.magpieLibraryEtag,
      durationMs,
    });
  }

  private async processMentionJob(
    job: JobRecord,
    p: MentionJobPayload,
    startedAt: number,
    controller: AbortController,
  ): Promise<void> {
    const target = reactionTargetOf(p);
    const eyesId =
      p.eyesReactionId ??
      (await this.deps.github
        .addReaction(p.installationId, p.owner, p.repo, target, "eyes")
        .catch(() => undefined));

    const turnKey = threadTurnKey(p.repoFullName, p.issueNumber);
    let claimedRequests: ThreadMessageRecord[] = [];
    let claimedCandidates: ThreadMessageRecord[] = [];

    try {
      const defaultBranch = await this.deps.github.getRepositoryDefaultBranch(
        p.installationId,
        p.owner,
        p.repo,
      );
      const defaultBranchSha = await this.deps.github.getCommitSha(
        p.installationId,
        p.owner,
        p.repo,
        defaultBranch,
      );

      let targetBranch = defaultBranch;
      let targetSha = defaultBranchSha;
      let isForkPr = false;
      let baseBranch = defaultBranch;
      let prDiff: string | undefined;
      let allowedPublishBranch: string | null = null;

      if (p.isPullRequest) {
        const pr = await this.deps.github.getPullRequest(
          p.installationId,
          p.owner,
          p.repo,
          p.issueNumber,
        );
        baseBranch = pr.baseRef;
        isForkPr = pr.isFork;
        targetBranch = pr.isFork ? pr.baseRef : pr.headRef;
        targetSha = pr.isFork ? pr.baseSha : pr.headSha;
        allowedPublishBranch = pr.isFork ? null : pr.headRef;
        prDiff = await this.deps.github.getPullRequestDiff(
          p.installationId,
          p.owner,
          p.repo,
          p.issueNumber,
        );
      } else {
        const issueBranch = `pi-bot/issue-${p.issueNumber}`;
        const existingWorkBranch = await this.deps.github.getBranchHead(
          p.installationId,
          p.owner,
          p.repo,
          issueBranch,
        );
        if (existingWorkBranch && !existingWorkBranch.protected) {
          targetBranch = issueBranch;
          targetSha = existingWorkBranch.sha;
        }
        allowedPublishBranch = issueBranch;
      }

      // Security: always read .github/magpie.yaml from the base/default branch on fork PRs.
      // For non-fork PRs on an older branch, also read defaultBranch so control-plane reply
      // policy (in_flight_mode, steer_rules, debounce_ms) stays aligned with webhook.ts and
      // cannot be downgraded by a stale PR branch.
      const configRef = isForkPr ? defaultBranch : targetBranch;
      const [targetMagpieRaw, defaultMagpieRaw] =
        configRef !== defaultBranch
          ? await Promise.all([
              this.deps.github.getFileContent(
                p.installationId,
                p.owner,
                p.repo,
                MAGPIE_CONFIG_PATH,
                configRef,
              ),
              this.deps.github.getFileContent(
                p.installationId,
                p.owner,
                p.repo,
                MAGPIE_CONFIG_PATH,
                defaultBranch,
              ),
            ])
          : [
              await this.deps.github.getFileContent(
                p.installationId,
                p.owner,
                p.repo,
                MAGPIE_CONFIG_PATH,
                defaultBranch,
              ),
              null,
            ];

      const magpieRaw = targetMagpieRaw ?? defaultMagpieRaw;
      if (magpieRaw === null) {
        throw new Error(
          `Repository is missing \`${MAGPIE_CONFIG_PATH}\` (merge the Configure Magpie onboarding PR first).`,
        );
      }

      const repoConfig = parseMagpieYaml(magpieRaw);
      const defaultBranchConfig =
        configRef !== defaultBranch && defaultMagpieRaw !== null
          ? parseMagpieYaml(defaultMagpieRaw)
          : repoConfig;
      const replyPolicy = defaultBranchConfig.reply ?? repoConfig.reply;
      const inFlightMode: InFlightMode =
        replyPolicy?.inFlightMode ?? this.deps.env.inFlightMode;
      const steerRules = replyPolicy?.steerRules;
      const debounceMs = replyPolicy?.debounceMs ?? this.deps.env.debounceMs;

      const gatewayConfig = resolveGatewayConfig(repoConfig, {
        MAGPIE_GATEWAY_URL: this.deps.env.magpieGatewayUrl,
        MAGPIE_GATEWAY_API: this.deps.env.magpieGatewayApi,
      });
      const gatewayToken = resolveGatewayToken(repoConfig, {
        MAGPIE_GATEWAY_KEY: this.deps.env.magpieGatewayKey,
      });
      if (!gatewayToken) {
        throw new Error(
          `Missing gateway token: configure \`gateway.token\` in \`${MAGPIE_CONFIG_PATH}\` or \`MAGPIE_GATEWAY_KEY\` on pi-bot.`,
        );
      }

      const { sprite, created } = await this.deps.sprites.ensureSprite(p.repoFullName);
      if (created) {
        this.deps.db.clearRepoSprite(p.repoFullName);
      }

      const hostThreadDb = this.deps.db.threadDbPath(p.owner, p.repo, p.issueNumber);
      if (job.attempt > 1) {
        await this.salvageSpriteSessionBeforeRestore(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
        );
      }

      const runnerHash = await this.computeRunnerHash();
      let snapshot = this.deps.db.getRepoSprite(p.repoFullName);

      if (
        !snapshot ||
        !snapshot.baseCheckpointId ||
        snapshot.runnerHash !== runnerHash ||
        snapshot.defaultBranch !== defaultBranch
      ) {
        snapshot = await this.rebuildBaseSnapshot(
          job,
          sprite,
          p.installationId,
          p.owner,
          p.repo,
          defaultBranch,
          gatewayConfig.baseUrl,
          gatewayToken,
          runnerHash,
        );
      }

      this.setPhase(job, "sync");
      const checkpoints = await sprite.listCheckpoints().catch(() => []);
      const hasCheckpoint = checkpoints.some((cp) => cp.id === snapshot!.baseCheckpointId);
      if (!hasCheckpoint) {
        snapshot = await this.rebuildBaseSnapshot(
          job,
          sprite,
          p.installationId,
          p.owner,
          p.repo,
          defaultBranch,
          gatewayConfig.baseUrl,
          gatewayToken,
          runnerHash,
        );
      }

      try {
        await sprite.restoreCheckpoint(snapshot.baseCheckpointId);
      } catch {
        snapshot = await this.rebuildBaseSnapshot(
          job,
          sprite,
          p.installationId,
          p.owner,
          p.repo,
          defaultBranch,
          gatewayConfig.baseUrl,
          gatewayToken,
          runnerHash,
        );
        await sprite.restoreCheckpoint(snapshot.baseCheckpointId);
      }

      await waitForFly6pnReady(sprite, gatewayConfig.baseUrl, {
        signal: controller.signal,
      });

      // Clear any stale runtime artifacts that may have leaked into an older base checkpoint.
      await sprite
        .exec(
          "rm -f /var/lib/pi-bot/output.json /var/lib/pi-bot/running.json /var/lib/pi-bot/runner.log /var/lib/pi-bot/session.sqlite /var/lib/pi-bot/session.sqlite-wal /var/lib/pi-bot/session.sqlite-shm",
        )
        .catch(() => undefined);

      const hostSession = await this.readHostSessionForPush(
        hostThreadDb,
        p.repoFullName,
        p.issueNumber,
      );
      const isFirstTurn = hostSession === null;
      if (hostSession) {
        await sprite.writeFile("/var/lib/pi-bot/session.sqlite", hostSession.bytes, 0o600);
      }

      const claimed = this.deps.db.claimThreadMessagesForJob(
        p.repoFullName,
        p.issueNumber,
        job.id,
      );
      claimedRequests = claimed.requests;
      claimedCandidates = claimed.candidates;

      const mergedRequests =
        claimedRequests.length > 0
          ? claimedRequests.map((msg) => ({
              actor: msg.actor,
              userPrompt: msg.userPrompt,
              ...(msg.reviewCommentPath ? { reviewCommentPath: msg.reviewCommentPath } : {}),
              ...(msg.reviewCommentLine !== null
                ? { reviewCommentLine: msg.reviewCommentLine }
                : {}),
              ...(msg.reviewCommentDiffHunk
                ? { reviewCommentDiffHunk: msg.reviewCommentDiffHunk }
                : {}),
            }))
          : undefined;

      const candidateContext =
        claimedCandidates.length > 0
          ? claimedCandidates.map((msg) => ({
              actor: msg.actor,
              body: msg.rawBody || msg.userPrompt,
              createdAt: msg.createdAt,
              ...(msg.reviewCommentPath ? { reviewCommentPath: msg.reviewCommentPath } : {}),
              ...(msg.reviewCommentLine !== null
                ? { reviewCommentLine: msg.reviewCommentLine }
                : {}),
            }))
          : undefined;

      const prompt = buildAgentPrompt({
        repoFullName: p.repoFullName,
        issueNumber: p.issueNumber,
        isPullRequest: p.isPullRequest,
        isFirstTurn,
        title: p.title,
        issueBody: p.issueBody,
        actor: p.actor,
        userPrompt: p.userPrompt,
        ...(p.isPullRequest ? { baseBranch, headBranch: targetBranch } : {}),
        ...(prDiff ? { prDiff } : {}),
        ...(p.reviewCommentPath ? { reviewCommentPath: p.reviewCommentPath } : {}),
        ...(p.reviewCommentLine !== undefined ? { reviewCommentLine: p.reviewCommentLine } : {}),
        ...(p.reviewCommentDiffHunk ? { reviewCommentDiffHunk: p.reviewCommentDiffHunk } : {}),
        ...(mergedRequests ? { mergedRequests } : {}),
        ...(candidateContext ? { candidateContext } : {}),
      });

      const steerDir = "/var/lib/pi-bot/steer";
      if (inFlightMode === "steer") {
        await sprite.exec(`rm -rf ${steerDir} && mkdir -p ${steerDir}`).catch(() => undefined);
        await sprite.mkdir(steerDir).catch(() => undefined);
      }

      const gitIdentity = await this.deps.github.getBotGitIdentity(p.installationId);
      const useAsyncDispatch = this.shouldUseAsyncDispatch(sprite);
      const callbackToken = useAsyncDispatch ? randomBytes(32).toString("hex") : undefined;
      const isReadOnlyTask = isForkPr || allowedPublishBranch === null;
      const initialPermissions = defaultTaskPermissions(isReadOnlyTask);
      const scopedTaskToken = await this.deps.github.createScopedInstallationToken({
        installationId: p.installationId,
        repositoryName: p.repo,
        permissions: initialPermissions,
      });
      const taskPayload: RunnerTaskPayload = {
        outputPath: "/var/lib/pi-bot/output.json",
        ...(useAsyncDispatch ? { runningStatePath: "/var/lib/pi-bot/running.json" } : {}),
        sessionPath: "/var/lib/pi-bot/session.sqlite",
        repoDir: "/workspace/repo",
        gatewayBaseUrl: this.deps.env.spritesGithubGatewayUrl,
        owner: p.owner,
        repo: p.repo,
        baseSha: snapshot.repoRev,
        targetSha,
        targetBranch,
        defaultBranch,
        allowedPublishBranch,
        deliveryId: p.deliveryId,
        issueNumber: p.issueNumber,
        isPullRequest: p.isPullRequest,
        isForkPr,
        requestId: `gh-${p.deliveryId}`,
        prompt,
        timeoutSeconds: this.deps.env.idleTimeoutSeconds,
        idleTimeoutSeconds: this.deps.env.idleTimeoutSeconds,
        maxRuntimeSeconds: this.deps.env.maxRuntimeSeconds,
        ...(scopedTaskToken.expiresAt ? { githubTokenExpiresAt: scopedTaskToken.expiresAt } : {}),
        githubTokenPermissions: initialPermissions,
        maxTurns: this.deps.env.maxTurns,
        autoPublish: this.deps.env.botAutoPublish,
        gateway: gatewayConfig,
        magpieDir: "/opt/pi-bot/magpie",
        magpieMcpEnabled: true,
        gitIdentity,
        ...(inFlightMode === "steer" ? { steerInboxDir: steerDir } : {}),
        ...(useAsyncDispatch
          ? {
              callback: {
                url: `${this.deps.env.callbackBaseUrl}/internal/task-complete`,
                tokenRefreshUrl: `${this.deps.env.callbackBaseUrl}/internal/refresh-github-token`,
                tokenPermissionRequestUrl: `${this.deps.env.callbackBaseUrl}/internal/request-github-token-permissions`,
                jobId: job.id,
                attempt: job.attempt,
              },
            }
          : {}),
      };

      try {
        await sprite.writeFile(
          "/var/lib/pi-bot/task.json",
          JSON.stringify(taskPayload, null, 2),
          0o644,
        );
      } catch (writeError) {
        await this.deps.github
          .revokeInstallationToken(scopedTaskToken.token)
          .catch(() => undefined);
        throw writeError;
      }

      const activeActors = new Set<string>([
        p.actor.trim().toLowerCase(),
        ...claimedRequests.map((r) => r.actor.trim().toLowerCase()),
      ]);

      if (useAsyncDispatch && callbackToken) {
        const dispatchLeaseSeconds = Math.max(
          this.deps.env.jobLeaseSeconds,
          this.deps.env.idleTimeoutSeconds + 180,
        );
        const maxRunAfterDisconnect = this.deps.env.spriteMaxRunAfterDisconnect;
        const dispatchMeta: JobDispatchMeta = {
          spriteName: sprite.name,
          defaultBranch,
          allowedPublishBranch,
          ...(eyesId !== undefined ? { eyesReactionId: eyesId } : {}),
          inFlightMode,
          ...(steerRules ? { steerRules } : {}),
          ...(inFlightMode === "steer" ? { steerDir } : {}),
          debounceMs,
          actors: [...activeActors],
          steersInjected: 0,
          startedAtMs: startedAt,
          isReadOnlyTask,
          grantedPermissions: initialPermissions,
        };

        this.deps.db.markJobDispatched(job.id, {
          remoteSessionId: "starting",
          callbackTokenHash: hashCallbackToken(callbackToken),
          dispatchMeta,
          leaseSeconds: dispatchLeaseSeconds,
        });

        try {
          const { sessionId } = await sprite.startDetachedSession!(
            "bash",
            [
              "-c",
              'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:$PATH"; exec node /opt/pi-bot/runner.mjs run-task /var/lib/pi-bot/task.json > /var/lib/pi-bot/runner.log 2>&1',
            ],
            {
              cwd: "/workspace/repo",
              env: {
                MAGPIE_GATEWAY_KEY: gatewayToken,
                GITHUB_TOKEN: scopedTaskToken.token,
                SPRITES_GITHUB_GATEWAY_URL: this.deps.env.spritesGithubGatewayUrl,
                PI_BOT_CALLBACK_TOKEN: callbackToken,
              },
              maxRunAfterDisconnect,
              signal: controller.signal,
            },
          );
          this.deps.db.setJobRemoteSessionId(job.id, sessionId);
          this.trackEphemeralToken(job.id, scopedTaskToken.token);
          this.logEvent("job_dispatched", {
            jobId: job.id,
            deliveryId: p.deliveryId,
            repo: p.repoFullName,
            issue: p.issueNumber,
            attempt: job.attempt,
            sessionId,
          });
          return;
        } catch (dispatchError) {
          await this.deps.github
            .revokeInstallationToken(scopedTaskToken.token)
            .catch(() => undefined);
          throw dispatchError;
        }
      }

      this.setPhase(job, "running");
      const activeTurn: ActiveTurnHandle = {
        jobId: job.id,
        sprite,
        actors: activeActors,
        inFlightMode,
        steerRules,
        steerDir,
        steersInjected: 0,
      };
      this.activeTurns.set(turnKey, activeTurn);

      let execResult;
      try {
        // Inject MAGPIE_GATEWAY_KEY and short-lived scoped GITHUB_TOKEN strictly as transient env vars.
        execResult = await sprite.execFile(
          "node",
          ["/opt/pi-bot/runner.mjs", "run-task", "/var/lib/pi-bot/task.json"],
          {
            cwd: "/workspace/repo",
            env: {
              MAGPIE_GATEWAY_KEY: gatewayToken,
              GITHUB_TOKEN: scopedTaskToken.token,
              SPRITES_GITHUB_GATEWAY_URL: this.deps.env.spritesGithubGatewayUrl,
            },
            ...(this.deps.env.maxRuntimeSeconds > 0
              ? { timeoutMs: (this.deps.env.maxRuntimeSeconds + 60) * 1000 }
              : {}),
            signal: controller.signal,
          },
        );
      } finally {
        if (this.activeTurns.get(turnKey) === activeTurn) {
          this.activeTurns.delete(turnKey);
        }
        await this.pullAndPersistSession(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
          allowedPublishBranch ?? undefined,
        );
        await this.deps.github
          .revokeInstallationToken(scopedTaskToken.token)
          .catch(() => undefined);
      }

      if (this.stopped) {
        this.deps.db.finalizeThreadMessagesForJob(job.id, "requeue");
        return;
      }

      const outputBuf = await sprite.readFile("/var/lib/pi-bot/output.json");
      const taskResult: RunnerTaskResult =
        parseMatchingOutputJson(outputBuf, job) ?? {
          success: false,
          response: execResult.stderr || execResult.stdout || "Runner exited without output",
          error: execResult.stderr || execResult.stdout || "Runner exited without output",
        };

      await this.completeMentionTurn({
        job,
        p,
        target,
        eyesId,
        claimedRequests,
        taskResult,
        debounceMs,
        startedAtMs: startedAt,
        source: "sync",
      });
    } catch (error) {
      if (this.stopped) {
        this.deps.db.finalizeThreadMessagesForJob(job.id, "requeue");
        return;
      }
      if (claimedRequests.length > 0 || claimedCandidates.length > 0) {
        this.deps.db.finalizeThreadMessagesForJob(job.id, "consumed");
      } else {
        this.deps.db.consumeDeliveryId(p.deliveryId, job.id);
      }

      const message = error instanceof Error ? error.message : String(error);
      const durationMs = Date.now() - startedAt;
      this.deps.db.failJob(job.id, message, durationMs);
      this.logEvent("job_failed", {
        jobId: job.id,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        issue: p.issueNumber,
        attempt: job.attempt,
        durationMs,
        error: redactSensitiveText(message),
      });

      await this.deps.github
        .createComment(
          p.installationId,
          p.owner,
          p.repo,
          p.issueNumber,
          summarizePublicError(message, p.deliveryId),
        )
        .catch(() => undefined);

      await this.updateReactionsForTurn(
        p,
        target,
        eyesId,
        claimedRequests,
        [],
        "confused",
      );
    }
  }

  private async completeMentionTurn(input: {
    readonly job: JobRecord;
    readonly p: MentionJobPayload;
    readonly target: GitHubReactionTarget;
    readonly eyesId: number | undefined;
    readonly claimedRequests: readonly ThreadMessageRecord[];
    readonly taskResult: RunnerTaskResult;
    readonly debounceMs: number;
    readonly startedAtMs: number;
    readonly source: "sync" | "callback" | "reconcile";
  }): Promise<"done" | "failed"> {
    const { job, p, target, eyesId, claimedRequests, taskResult, debounceMs, startedAtMs, source } =
      input;

    this.deps.db.finalizeThreadMessagesForJob(job.id, "consumed");
    const steeredMessages =
      taskResult.steeredDeliveryIds && taskResult.steeredDeliveryIds.length > 0
        ? this.deps.db.markThreadMessagesSteered(taskResult.steeredDeliveryIds, job.id)
        : [];
    if (steeredMessages.length > 0) {
      const maxSteeredId = Math.max(...steeredMessages.map((m) => m.id));
      this.deps.db.consumeBufferedCandidatesUpTo(
        p.repoFullName,
        p.issueNumber,
        maxSteeredId,
        job.id,
      );
    }

    if (taskResult.published) {
      this.deps.db.upsertThread({
        repoFullName: p.repoFullName,
        issueNumber: p.issueNumber,
        workBranch: taskResult.published.branchName,
        lastPublishedUrl: taskResult.published.prUrl ?? taskResult.published.commitUrl ?? null,
      });
    }

    await this.deps.github.createComment(
      p.installationId,
      p.owner,
      p.repo,
      p.issueNumber,
      formatBotComment(taskResult, p.deliveryId),
    );

    await this.updateReactionsForTurn(
      p,
      target,
      eyesId,
      claimedRequests,
      steeredMessages,
      taskResult.success ? "rocket" : "confused",
    );

    const durationMs = Math.max(0, Date.now() - startedAtMs);
    if (taskResult.success) {
      this.deps.db.completeJob(job.id, {
        ...(taskResult.published?.commitSha ? { publishedSha: taskResult.published.commitSha } : {}),
        ...(taskResult.published?.prUrl || taskResult.published?.commitUrl
          ? { publishedUrl: taskResult.published.prUrl ?? taskResult.published.commitUrl }
          : {}),
        durationMs,
      });
    } else {
      this.deps.db.failJob(job.id, taskResult.error ?? taskResult.response, durationMs);
    }

    this.logEvent("job_finished", {
      jobId: job.id,
      deliveryId: p.deliveryId,
      repo: p.repoFullName,
      issue: p.issueNumber,
      attempt: job.attempt,
      durationMs,
      mergedCount: claimedRequests.length,
      steeredCount: steeredMessages.length,
      source,
      outcome: taskResult.success ? "done" : "failed",
    });

    const remainingPending = this.deps.db.listThreadMessages(
      p.repoFullName,
      p.issueNumber,
      ["pending"],
    );
    if (
      remainingPending.length > 0 &&
      !this.deps.db.findQueuedMentionJobForIssue(p.repoFullName, p.issueNumber)
    ) {
      const latest = remainingPending[remainingPending.length - 1]!;
      const followupDeliveryId = this.deps.db.hasJobByDeliveryId(latest.deliveryId)
        ? `followup-${job.id}-${latest.deliveryId}`
        : latest.deliveryId;
      const followupPayload: MentionJobPayload = {
        kind: "mention",
        deliveryId: followupDeliveryId,
        installationId: latest.installationId,
        owner: latest.owner,
        repo: latest.repo,
        repoFullName: latest.repoFullName,
        issueNumber: latest.issueNumber,
        isPullRequest: latest.isPullRequest,
        title: latest.title,
        issueBody: latest.issueBody,
        actor: latest.actor,
        ...(latest.actorId !== null ? { actorId: latest.actorId } : {}),
        userPrompt: latest.userPrompt,
        viaTrigger: latest.viaTrigger,
        triggerItemType: latest.triggerItemType,
        ...(latest.triggerCommentId !== null ? { triggerCommentId: latest.triggerCommentId } : {}),
        ...(latest.eyesReactionId !== null ? { eyesReactionId: latest.eyesReactionId } : {}),
        ...(latest.reviewCommentPath ? { reviewCommentPath: latest.reviewCommentPath } : {}),
        ...(latest.reviewCommentLine !== null
          ? { reviewCommentLine: latest.reviewCommentLine }
          : {}),
        ...(latest.reviewCommentDiffHunk
          ? { reviewCommentDiffHunk: latest.reviewCommentDiffHunk }
          : {}),
      };
      this.deps.db.upsertOrMergeMentionJob(followupPayload, { debounceMs });
      this.scheduleDebounceWakeup();
    }

    return taskResult.success ? "done" : "failed";
  }

  async handleTaskCompleteCallback(
    payload: TaskCompleteCallbackPayload,
    bearerToken: string | undefined,
  ): Promise<TaskCallbackResult> {
    const job = this.deps.db.getJob(payload.jobId);
    if (!job || job.payload.kind !== "mention") {
      return { ok: false, statusCode: 404, error: "Job not found" };
    }

    if (!verifyCallbackToken(bearerToken, job.callbackTokenHash)) {
      return { ok: false, statusCode: 401, error: "Unauthorized" };
    }

    if (job.status === "done" || job.status === "failed") {
      return { ok: true, status: "already_finalized", outcome: job.status };
    }

    if (
      job.phase !== "dispatched" ||
      job.attempt !== payload.attempt ||
      job.deliveryId !== payload.deliveryId
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: "Job attempt mismatch or not dispatched",
      };
    }

    const outcome = await this.finalizeDispatchedJob(job.id, {
      exitCode: payload.exitCode,
      source: "callback",
    });
    return { ok: true, status: "finalized", outcome };
  }

  async handleRefreshGithubToken(
    payload: RefreshGithubTokenRequestPayload,
    bearerToken: string | undefined,
  ): Promise<GithubTokenRefreshResult> {
    const job = this.deps.db.getJob(payload.jobId);
    if (!job || job.payload.kind !== "mention") {
      return { ok: false, statusCode: 404, error: "Job not found" };
    }

    if (!verifyCallbackToken(bearerToken, job.callbackTokenHash)) {
      return { ok: false, statusCode: 401, error: "Unauthorized" };
    }

    if (
      job.status !== "running" ||
      job.phase !== "dispatched" ||
      job.attempt !== payload.attempt ||
      job.deliveryId !== payload.deliveryId
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: "Job attempt mismatch or not dispatched",
      };
    }

    const nowMs = Date.now();
    const meta = job.dispatchMeta;
    const startedAtMs =
      meta?.startedAtMs ??
      (Number.isFinite(Date.parse(job.createdAt)) ? Date.parse(job.createdAt) : nowMs);
    if (
      this.deps.env.maxRuntimeSeconds > 0 &&
      nowMs - startedAtMs >= this.deps.env.maxRuntimeSeconds * 1000
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: "Job exceeded max runtime",
      };
    }

    const maxRefreshes =
      this.deps.maxTokenRefreshesPerAttempt ?? DEFAULT_MAX_TOKEN_REFRESHES_PER_ATTEMPT;
    const refreshCount = meta?.tokenRefreshCount ?? 0;
    if (refreshCount >= maxRefreshes) {
      return {
        ok: false,
        statusCode: 409,
        error: "Token refresh limit exceeded",
      };
    }

    const minIntervalMs =
      this.deps.tokenRefreshMinIntervalMs ?? DEFAULT_TOKEN_REFRESH_MIN_INTERVAL_MS;
    if (
      meta?.lastTokenRefreshAtMs !== undefined &&
      nowMs - meta.lastTokenRefreshAtMs < minIntervalMs
    ) {
      return {
        ok: false,
        statusCode: 429,
        error: "Token refresh rate limit exceeded",
      };
    }

    const p = job.payload;
    const isReadOnlyTask =
      meta?.isReadOnlyTask ??
      (meta?.allowedPublishBranch === null);
    const activePermissions =
      meta?.grantedPermissions ?? defaultTaskPermissions(isReadOnlyTask);
    try {
      const fresh = await this.deps.github.createScopedInstallationToken({
        installationId: p.installationId,
        repositoryName: p.repo,
        permissions: activePermissions,
      });
      this.trackEphemeralToken(job.id, fresh.token);
      const latestMeta = this.deps.db.getJob(job.id)?.dispatchMeta ?? meta;
      if (latestMeta) {
        this.deps.db.updateJobDispatchMeta(job.id, {
          ...latestMeta,
          tokenRefreshCount: (latestMeta.tokenRefreshCount ?? 0) + 1,
          lastTokenRefreshAtMs: Date.now(),
        });
      }
      this.deps.db.renewLease(
        job.id,
        Math.max(this.deps.env.jobLeaseSeconds, this.deps.env.idleTimeoutSeconds + 180),
      );
      this.logEvent("github_token_refreshed", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        readOnly: isReadOnlyTask,
        ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
      });
      return {
        ok: true,
        token: fresh.token,
        ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logEvent("github_token_refresh_failed", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        error: redactSensitiveText(message),
      });
      return {
        ok: false,
        statusCode: 500,
        error: "Failed to mint a replacement GitHub token",
      };
    }
  }

  async handleRequestGithubTokenPermissions(
    payload: RequestGithubTokenPermissionsPayload,
    bearerToken: string | undefined,
  ): Promise<GithubTokenPermissionRequestResult> {
    const job = this.deps.db.getJob(payload.jobId);
    if (!job || job.payload.kind !== "mention") {
      return { ok: false, statusCode: 404, error: "Job not found" };
    }

    if (!verifyCallbackToken(bearerToken, job.callbackTokenHash)) {
      return { ok: false, statusCode: 401, error: "Unauthorized" };
    }

    if (
      job.status !== "running" ||
      job.phase !== "dispatched" ||
      job.attempt !== payload.attempt ||
      job.deliveryId !== payload.deliveryId
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: "Job attempt mismatch or not dispatched",
      };
    }

    const requestedPermissions = parseGithubPermissionsMap(payload.permissions);
    const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    if (!requestedPermissions || reason.length === 0 || reason.length > 2000) {
      return {
        ok: false,
        statusCode: 400,
        error: "Invalid permissions map or reason",
      };
    }

    const nowMs = Date.now();
    const meta = job.dispatchMeta;
    const startedAtMs =
      meta?.startedAtMs ??
      (Number.isFinite(Date.parse(job.createdAt)) ? Date.parse(job.createdAt) : nowMs);
    if (
      this.deps.env.maxRuntimeSeconds > 0 &&
      nowMs - startedAtMs >= this.deps.env.maxRuntimeSeconds * 1000
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: "Job exceeded max runtime",
      };
    }

    const isReadOnlyTask =
      meta?.isReadOnlyTask ??
      (meta?.allowedPublishBranch === null);
    const currentPermissions =
      meta?.grantedPermissions ?? defaultTaskPermissions(isReadOnlyTask);

    if (permissionsAlreadySatisfied(currentPermissions, requestedPermissions)) {
      return {
        ok: true,
        approved: true,
        via: "already_granted",
        permissions: currentPermissions,
        reason: "Requested permissions are already granted for this task.",
      };
    }

    const maxRequests =
      this.deps.maxPermissionRequestsPerAttempt ?? DEFAULT_MAX_PERMISSION_REQUESTS_PER_ATTEMPT;
    const requestCount = meta?.permissionRequestCount ?? 0;
    if (requestCount >= maxRequests) {
      return {
        ok: false,
        statusCode: 409,
        error: "Permission request limit exceeded for this attempt",
      };
    }

    const minIntervalMs =
      this.deps.permissionRequestMinIntervalMs ?? DEFAULT_PERMISSION_REQUEST_MIN_INTERVAL_MS;
    if (
      meta?.lastPermissionRequestAtMs !== undefined &&
      nowMs - meta.lastPermissionRequestAtMs < minIntervalMs
    ) {
      return {
        ok: false,
        statusCode: 429,
        error: "Permission request rate limit exceeded",
      };
    }

    const p = job.payload;
    const claimed = this.deps.db.listClaimedThreadMessagesForJob(job.id);
    const steered =
      meta?.steeredDeliveryIds && meta.steeredDeliveryIds.length > 0
        ? this.deps.db.listThreadMessagesByDeliveryIds(meta.steeredDeliveryIds)
        : [];
    const seenDeliveries = new Set<string>();
    const turnMessages: PermissionApprovalMessage[] = [];
    for (const msg of [...claimed.requests, ...steered]) {
      if (seenDeliveries.has(msg.deliveryId)) continue;
      seenDeliveries.add(msg.deliveryId);
      turnMessages.push({
        actor: msg.actor,
        body: msg.rawBody || msg.userPrompt,
        createdAt: msg.createdAt,
      });
    }
    if (turnMessages.length === 0) {
      turnMessages.push({
        actor: p.actor,
        body: p.userPrompt,
        createdAt: job.createdAt,
      });
    }

    const recordPermissionAttempt = (
      nextGranted?: Readonly<Record<string, GitHubPermissionLevel>>,
    ): void => {
      const latestMeta = this.deps.db.getJob(job.id)?.dispatchMeta ?? meta;
      if (!latestMeta) return;
      this.deps.db.updateJobDispatchMeta(job.id, {
        ...latestMeta,
        permissionRequestCount: (latestMeta.permissionRequestCount ?? 0) + 1,
        lastPermissionRequestAtMs: Date.now(),
        ...(nextGranted ? { grantedPermissions: nextGranted } : {}),
      });
    };

    const prog = findProgrammaticPermissionApproval(turnMessages);
    let via: "programmatic" | "decision_model";
    let approvalReason: string;

    if (prog.approved) {
      via = "programmatic";
      approvalReason = `Programmatic approval matched (${prog.matchedPhrase ?? "approval"}) from @${prog.matchedActor ?? p.actor}.`;
    } else {
      const defaultBranch =
        meta?.defaultBranch ??
        (await this.deps.github
          .getRepositoryDefaultBranch(p.installationId, p.owner, p.repo)
          .catch(() => "main"));
      let defaultBranchConfig: MagpieRepoConfig | undefined;
      try {
        const rawConfig = await this.deps.github.getFileContent(
          p.installationId,
          p.owner,
          p.repo,
          MAGPIE_CONFIG_PATH,
          defaultBranch,
        );
        if (rawConfig !== null) {
          defaultBranchConfig = parseMagpieYaml(rawConfig);
        }
      } catch {
        defaultBranchConfig = undefined;
      }

      const decisionConfig = resolveRepoDecisionConfig(
        defaultBranchConfig,
        this.deps.env,
        this.deps.fetchImpl,
      );
      if (!decisionConfig) {
        recordPermissionAttempt();
        this.logEvent("github_token_permission_denied", {
          jobId: job.id,
          attempt: job.attempt,
          deliveryId: p.deliveryId,
          repo: p.repoFullName,
          requestedPermissions,
          reason: "decision_unconfigured_or_disabled",
        });
        return {
          ok: true,
          approved: false,
          reason:
            "No explicit programmatic approval found and the decision model is not configured or is disabled.",
          hint: "Ask an authorized user in this thread to reply with `agree to appeal` or `授权` to grant the requested permissions, then retry.",
        };
      }

      const recentComments = await this.deps.github
        .listRecentIssueComments(p.installationId, p.owner, p.repo, p.issueNumber, { limit: 8 })
        .then((items) =>
          items.map((c) => ({
            actor: c.author,
            isBot: c.isBot,
            body: c.body,
            ...(c.createdAt ? { createdAt: c.createdAt } : {}),
          })),
        )
        .catch(() => []);

      const decide = this.deps.evaluatePermissionDecision ?? evaluatePermissionDecision;
      const decisionResult = await decide(
        {
          repoFullName: p.repoFullName,
          issueNumber: p.issueNumber,
          isPullRequest: p.isPullRequest,
          isForkPr: isReadOnlyTask && meta?.allowedPublishBranch === null && p.isPullRequest,
          title: p.title,
          ...(p.issueBody.trim().length > 0 ? { issueBody: p.issueBody } : {}),
          actor: p.actor,
          currentPermissions,
          requestedPermissions,
          reason,
          turnMessages,
          ...(recentComments.length > 0 ? { recentComments } : {}),
        },
        decisionConfig,
      );

      if (decisionResult.decision !== "allow") {
        recordPermissionAttempt();
        this.logEvent("github_token_permission_denied", {
          jobId: job.id,
          attempt: job.attempt,
          deliveryId: p.deliveryId,
          repo: p.repoFullName,
          requestedPermissions,
          api: decisionResult.api,
          model: decisionResult.model,
          rawChoice: decisionResult.rawChoice ?? decisionResult.decision,
          ...(decisionResult.confidence !== undefined
            ? { confidence: decisionResult.confidence }
            : {}),
          ...(decisionResult.probability !== undefined
            ? { probability: decisionResult.probability }
            : {}),
          ...(decisionResult.noulProbability !== undefined
            ? { noulProbability: decisionResult.noulProbability }
            : {}),
          reason: decisionResult.reason ?? "denied_by_decision_model",
        });
        return {
          ok: true,
          approved: false,
          reason:
            decisionResult.reason ??
            "Permission escalation denied by decision model.",
          hint: "Ask an authorized user in this thread to reply with `agree to appeal` or `授权` (or explicitly confirm the requested GitHub action), then retry.",
        };
      }

      via = "decision_model";
      approvalReason = decisionResult.reason ?? "Approved by decision model.";
    }

    const mergedPermissions = mergeGithubPermissions(currentPermissions, requestedPermissions);
    try {
      const fresh = await this.deps.github.createScopedInstallationToken({
        installationId: p.installationId,
        repositoryName: p.repo,
        permissions: mergedPermissions,
      });
      this.trackEphemeralToken(job.id, fresh.token);
      recordPermissionAttempt(mergedPermissions);
      this.deps.db.renewLease(
        job.id,
        Math.max(this.deps.env.jobLeaseSeconds, this.deps.env.idleTimeoutSeconds + 180),
      );
      this.logEvent("github_token_permission_granted", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        via,
        permissions: mergedPermissions,
        ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
      });
      return {
        ok: true,
        approved: true,
        via,
        token: fresh.token,
        ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
        permissions: mergedPermissions,
        reason: approvalReason,
      };
    } catch (error) {
      recordPermissionAttempt();
      const message = redactSensitiveText(
        error instanceof Error ? error.message : String(error),
      );
      this.logEvent("github_token_permission_mint_failed", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        requestedPermissions: mergedPermissions,
        error: message,
      });
      return {
        ok: true,
        approved: false,
        reason: `Failed to mint elevated GitHub token (the GitHub App installation may not have the requested permissions enabled): ${message.slice(0, 240)}`,
        hint: "Inform the user that the GitHub App installation lacks the requested repository permissions.",
      };
    }
  }

  async finalizeDispatchedJob(
    jobId: number,
    options: {
      readonly exitCode?: number;
      readonly source: "callback" | "reconcile";
    },
  ): Promise<"done" | "failed"> {
    const existing = this.finalizingJobs.get(jobId);
    if (existing) {
      return await existing;
    }

    const run = (async (): Promise<"done" | "failed"> => {
      const job = this.deps.db.getJob(jobId);
      if (!job || job.payload.kind !== "mention") {
        throw new Error(`Dispatched mention job ${jobId} not found`);
      }
      if (job.status === "done" || job.status === "failed") {
        return job.status;
      }

      const p = job.payload;
      const dispatchMeta = job.dispatchMeta;
      const target = reactionTargetOf(p);
      const eyesId = dispatchMeta?.eyesReactionId ?? p.eyesReactionId;
      const hostThreadDb = this.deps.db.threadDbPath(p.owner, p.repo, p.issueNumber);

      const { sprite } = await this.deps.sprites.ensureSprite(p.repoFullName);
      await this.pullAndPersistSession(
        sprite,
        hostThreadDb,
        p.repoFullName,
        p.issueNumber,
        dispatchMeta?.allowedPublishBranch ?? undefined,
      );

      const outputBuf = await sprite.readFile("/var/lib/pi-bot/output.json").catch(() => null);
      const parsedOutput = parseMatchingOutputJson(outputBuf, job, { requireIdentity: true });
      let fallbackError =
        options.exitCode !== undefined
          ? `Runner exited with code ${options.exitCode} without matching output`
          : "Runner exited without matching output";
      if (!parsedOutput) {
        const logTail = await this.readRunnerLogTail(sprite);
        if (logTail) {
          fallbackError = `${fallbackError}: ${logTail}`;
        }
      }
      const taskResult: RunnerTaskResult = parsedOutput ?? {
        success: false,
        response: fallbackError,
        error: fallbackError,
      };

      await this.revokeTrackedTokens(job.id);

      const claimed = this.deps.db.listClaimedThreadMessagesForJob(job.id);
      const startedAtMs =
        dispatchMeta?.startedAtMs ??
        (Number.isFinite(Date.parse(job.createdAt)) ? Date.parse(job.createdAt) : Date.now());

      const outcome = await this.completeMentionTurn({
        job,
        p,
        target,
        eyesId,
        claimedRequests: claimed.requests,
        taskResult,
        debounceMs: dispatchMeta?.debounceMs ?? this.deps.env.debounceMs,
        startedAtMs,
        source: options.source,
      });

      setImmediate(() => {
        if (!this.stopped) {
          this.kick();
        }
      });

      return outcome;
    })().finally(() => {
      this.finalizingJobs.delete(jobId);
    });

    this.finalizingJobs.set(jobId, run);
    return await run;
  }

  private async failDispatchedJobWithComment(
    job: JobRecord,
    p: MentionJobPayload,
    errorMessage: string,
  ): Promise<void> {
    const claimed = this.deps.db.listClaimedThreadMessagesForJob(job.id);
    this.deps.db.finalizeThreadMessagesForJob(job.id, "consumed");
    const startedAtMs =
      job.dispatchMeta?.startedAtMs ??
      (Number.isFinite(Date.parse(job.createdAt)) ? Date.parse(job.createdAt) : Date.now());
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    this.deps.db.failJob(job.id, errorMessage, durationMs);
    this.logEvent("job_failed", {
      jobId: job.id,
      deliveryId: p.deliveryId,
      repo: p.repoFullName,
      issue: p.issueNumber,
      attempt: job.attempt,
      durationMs,
      source: "reconcile",
      error: redactSensitiveText(errorMessage),
    });

    await this.deps.github
      .createComment(
        p.installationId,
        p.owner,
        p.repo,
        p.issueNumber,
        summarizePublicError(errorMessage, p.deliveryId),
      )
      .catch(() => undefined);

    await this.updateReactionsForTurn(
      p,
      reactionTargetOf(p),
      job.dispatchMeta?.eyesReactionId ?? p.eyesReactionId,
      claimed.requests,
      [],
      "confused",
    );
  }

  private async readMatchingRunningState(
    sprite: SpriteInstance,
    job: JobRecord,
  ): Promise<RunnerRunningState | null> {
    const buf = await sprite.readFile("/var/lib/pi-bot/running.json").catch(() => null);
    if (!buf || buf.byteLength === 0) return null;
    let parsed: RunnerRunningState;
    try {
      parsed = JSON.parse(buf.toString("utf8")) as RunnerRunningState;
    } catch {
      return null;
    }
    if (
      !parsed ||
      parsed.jobId !== job.id ||
      parsed.attempt !== job.attempt ||
      parsed.deliveryId !== job.deliveryId ||
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return null;
    }
    return parsed;
  }

  private async isDispatchedJobAliveOnSprite(
    sprite: SpriteInstance,
    job: JobRecord,
    sessions: readonly SpriteSessionInfo[] | null,
  ): Promise<{
    readonly alive: boolean;
    readonly sessionPresent: boolean;
    readonly pid?: number;
    readonly lastProgressAtMs?: number;
  }> {
    const targetSessionId = job.remoteSessionId ? String(job.remoteSessionId) : null;
    const session =
      sessions && targetSessionId
        ? sessions.find((s) => String(s.id) === targetSessionId)
        : undefined;
    const sessionPresent = Boolean(session);

    const runningState = await this.readMatchingRunningState(sprite, job);
    const progressRaw = runningState?.lastProgressAt ?? runningState?.startedAt;
    const progressMs = progressRaw ? Date.parse(progressRaw) : Number.NaN;
    const lastProgressAtMs = Number.isFinite(progressMs) ? progressMs : undefined;

    if (session?.isActive) {
      return {
        alive: true,
        sessionPresent: true,
        ...(runningState ? { pid: runningState.pid } : {}),
        ...(lastProgressAtMs !== undefined ? { lastProgressAtMs } : {}),
      };
    }

    if (runningState) {
      const probe = await sprite.exec(`kill -0 ${runningState.pid}`).catch(() => null);
      if (probe && probe.exitCode === 0) {
        return {
          alive: true,
          sessionPresent,
          pid: runningState.pid,
          ...(lastProgressAtMs !== undefined ? { lastProgressAtMs } : {}),
        };
      }
      return {
        alive: false,
        sessionPresent,
        pid: runningState.pid,
        ...(lastProgressAtMs !== undefined ? { lastProgressAtMs } : {}),
      };
    }

    if (sessionPresent) {
      const startedAtMs =
        job.dispatchMeta?.startedAtMs ??
        (Number.isFinite(Date.parse(job.updatedAt)) ? Date.parse(job.updatedAt) : Date.now());
      if (Date.now() - startedAtMs < 30_000) {
        return { alive: true, sessionPresent: true };
      }
    }

    return { alive: false, sessionPresent };
  }

  private async readRunnerLogTail(
    sprite: SpriteInstance,
    maxBytes = 2048,
  ): Promise<string> {
    const buf = await sprite.readFile("/var/lib/pi-bot/runner.log").catch(() => null);
    if (!buf || buf.byteLength === 0) return "";
    const sliced = buf.byteLength > maxBytes ? buf.subarray(buf.byteLength - maxBytes) : buf;
    return redactSensitiveText(sliced.toString("utf8").trim());
  }

  async reconcileDispatchedJobs(): Promise<void> {
    if (this.reconciling || this.stopped) return;
    this.reconciling = true;
    try {
      const dispatched = this.deps.db.listDispatchedJobs();
      for (const job of dispatched) {
        if (this.stopped) break;
        if (this.finalizingJobs.has(job.id)) continue;
        if (job.payload.kind !== "mention") continue;
        if (job.remoteSessionId === "starting") {
          const startedAt =
            job.dispatchMeta?.startedAtMs ??
            (Number.isFinite(Date.parse(job.updatedAt)) ? Date.parse(job.updatedAt) : Date.now());
          // Give an in-progress `startDetachedSession` handshake up to 60s before treating as stuck.
          if (Date.now() - startedAt < 60_000) {
            continue;
          }
        }

        const p = job.payload;
        const { sprite } = await this.deps.sprites.ensureSprite(job.repoFullName);

        // Always check for a matching completed output first before inspecting liveness.
        const initialOutputBuf = await sprite.readFile("/var/lib/pi-bot/output.json").catch(() => null);
        const initialMatched = parseMatchingOutputJson(initialOutputBuf, job, {
          requireIdentity: true,
        });
        if (initialMatched) {
          await this.finalizeDispatchedJob(job.id, { source: "reconcile" });
          continue;
        }

        const leaseExpired =
          job.leaseExpiresAt !== null && Date.parse(job.leaseExpiresAt) < Date.now();
        const sessions =
          typeof sprite.listSessions === "function"
            ? await sprite.listSessions().catch(() => null)
            : null;
        if (!sessions && !leaseExpired) {
          continue;
        }

        const liveness = await this.isDispatchedJobAliveOnSprite(sprite, job, sessions);
        if (liveness.alive && !leaseExpired) {
          continue;
        }

        if (liveness.alive && leaseExpired) {
          const startedAtMs =
            job.dispatchMeta?.startedAtMs ??
            (Number.isFinite(Date.parse(job.createdAt)) ? Date.parse(job.createdAt) : Date.now());
          const maxRuntimeExceeded =
            this.deps.env.maxRuntimeSeconds > 0 &&
            Date.now() - startedAtMs >= this.deps.env.maxRuntimeSeconds * 1000;
          const stallGraceMs = (this.deps.env.idleTimeoutSeconds + 180) * 1000;
          const progressFresh =
            !maxRuntimeExceeded &&
            liveness.lastProgressAtMs !== undefined &&
            Date.now() - liveness.lastProgressAtMs < stallGraceMs;
          if (progressFresh) {
            this.deps.db.renewLease(
              job.id,
              Math.max(this.deps.env.jobLeaseSeconds, this.deps.env.idleTimeoutSeconds + 180),
            );
            this.logEvent("dispatched_job_lease_renewed", {
              jobId: job.id,
              deliveryId: p.deliveryId,
              repo: p.repoFullName,
              lastProgressAtMs: liveness.lastProgressAtMs,
            });
            continue;
          }

          if (job.remoteSessionId && job.remoteSessionId !== "starting") {
            await sprite
              .killSession?.(job.remoteSessionId, "SIGTERM", "10s")
              .catch(() => undefined);
          }
          if (liveness.pid) {
            await sprite.exec(`kill -TERM ${liveness.pid}`).catch(() => undefined);
          }
          const hostThreadDb = this.deps.db.threadDbPath(p.owner, p.repo, p.issueNumber);
          await this.salvageSpriteSessionBeforeRestore(
            sprite,
            hostThreadDb,
            p.repoFullName,
            p.issueNumber,
          );
          await this.revokeTrackedTokens(job.id);

          const logTail = await this.readRunnerLogTail(sprite);
          if (job.attempt >= this.deps.db.maxAttempts) {
            await this.failDispatchedJobWithComment(
              job,
              p,
              `Remote Sprite session exceeded lease timeout${logTail ? `: ${logTail}` : ""}`,
            );
          } else {
            this.deps.db.markJobInterrupted(job.id);
          }
          this.logEvent("dispatched_job_reconciled", {
            jobId: job.id,
            deliveryId: p.deliveryId,
            repo: p.repoFullName,
            reason: "lease_expired",
            ...(logTail ? { runnerLogTail: logTail } : {}),
          });
          this.kick();
          continue;
        }

        // Session/process is not alive; double-check output.json in case it completed during the liveness probe.
        const outputBuf = await sprite.readFile("/var/lib/pi-bot/output.json").catch(() => null);
        const matched = parseMatchingOutputJson(outputBuf, job, { requireIdentity: true });
        if (matched) {
          await this.finalizeDispatchedJob(job.id, { source: "reconcile" });
          continue;
        }

        const hostThreadDb = this.deps.db.threadDbPath(p.owner, p.repo, p.issueNumber);
        await this.salvageSpriteSessionBeforeRestore(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
        );
        await this.revokeTrackedTokens(job.id);

        const logTail = await this.readRunnerLogTail(sprite);
        if (job.attempt >= this.deps.db.maxAttempts) {
          await this.failDispatchedJobWithComment(
            job,
            p,
            `Remote Sprite session exited without output${logTail ? `: ${logTail}` : ""}`,
          );
        } else {
          this.deps.db.markJobInterrupted(job.id);
        }
        this.logEvent("dispatched_job_reconciled", {
          jobId: job.id,
          deliveryId: p.deliveryId,
          repo: p.repoFullName,
          reason: "session_exited_without_output",
          ...(logTail ? { runnerLogTail: logTail } : {}),
        });
        this.kick();
      }
    } finally {
      this.reconciling = false;
    }
  }

  private async processJob(job: JobRecord): Promise<void> {
    const startedAt = Date.now();
    const controller = new AbortController();
    this.activeJobAborters.set(job.id, controller);

    const leaseTimer = setInterval(() => {
      this.deps.db.renewLease(job.id, this.deps.env.jobLeaseSeconds);
    }, 30_000);
    leaseTimer.unref?.();

    try {
      if (job.payload.kind === "refresh_snapshot") {
        try {
          await this.processRefreshSnapshotJob(job, job.payload, startedAt);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.deps.db.failJob(job.id, message, Date.now() - startedAt);
          this.logEvent("snapshot_refresh_failed", {
            jobId: job.id,
            deliveryId: job.deliveryId,
            repo: job.repoFullName,
            error: redactSensitiveText(message),
          });
        }
        return;
      }

      await this.processMentionJob(job, job.payload, startedAt, controller);
    } finally {
      clearInterval(leaseTimer);
      this.activeJobAborters.delete(job.id);
    }
  }
}
