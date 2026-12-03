import { setTimeout as sleep } from "node:timers/promises";

import { redactSensitiveText } from "../shared/http.js";
import type {
  GitIdentity,
  RefreshGithubTokenRequestPayload,
  RequestGithubTokenPermissionsPayload,
  RunnerTaskPayload,
  RunnerTaskResult,
  SteerMessagePayload,
  TaskCompleteCallbackPayload,
} from "../shared/protocol.js";
import {
  ControlDb,
  type JobDispatchMeta,
  type JobPhase,
  type JobRecord,
  type MentionJobPayload,
  type RefreshSnapshotJobPayload,
  type ThreadMessageRecord,
} from "./db.js";
import type { evaluatePermissionDecision } from "./decision.js";
import type { BotEnv } from "./env.js";
import { warmMagpieGateway } from "./gateway-warm.js";
import {
  GitHubAppClient,
  type GitHubReaction,
  type GitHubReactionTarget,
  reactionTargetOf,
} from "./github-app.js";
import {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_STEERS_PER_TURN,
  type InFlightMode,
  MAGPIE_CONFIG_PATH,
  type MagpieRepoConfig,
  type MagpieSteerRules,
  parseMagpieYaml,
  resolveGatewayConfig,
} from "./magpie-config.js";
import { buildAgentPrompt, buildSteerPrompt } from "./prompts.js";
import { SpriteRuntime } from "./sprite-runtime.js";
import type {
  SpriteBackend,
  SpriteInstance,
} from "./sprites.js";
import {
  type GithubTokenPermissionRequestResult,
  type GithubTokenRefreshResult,
  TaskTokenBroker,
} from "./token-broker.js";

export type {
  GithubTokenPermissionRequestResult,
  GithubTokenRefreshResult,
};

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

export interface ResetThreadSessionInput {
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly issueNumber: number;
  readonly actor: string;
  readonly deliveryId: string;
  readonly installationId?: number;
  readonly reactionTarget?: GitHubReactionTarget;
}

export interface ResetThreadSessionResult {
  readonly hadSessionFile: boolean;
  readonly hadThreadRecord: boolean;
  readonly cancelledJobIds: readonly number[];
  readonly consumedMessages: number;
  readonly clearedSpriteSession: boolean;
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

function threadTurnKey(repoFullName: string, issueNumber: number): string {
  return `${repoFullName.toLowerCase()}#${issueNumber}`;
}

export class JobOrchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly logFn: (msg: string) => void;
  private readonly runtime: SpriteRuntime;
  private readonly tokens: TaskTokenBroker;
  private readonly activeWorkers = new Set<Promise<void>>();
  private readonly activeJobAborters = new Map<number, AbortController>();
  private readonly activeTurns = new Map<string, ActiveTurnHandle>();
  private readonly finalizingJobs = new Map<number, Promise<"done" | "failed">>();
  private readonly resetCancelledJobs = new Set<number>();
  private debounceTimer: NodeJS.Timeout | undefined;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private reconciling = false;
  private stopped = false;

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
    this.logFn = deps.log ?? ((msg) => console.log(msg));
    const logEvent = (event: string, fields: Record<string, unknown>) =>
      this.logEvent(event, fields);

    this.runtime = new SpriteRuntime({
      env: deps.env,
      db: deps.db,
      github: deps.github,
      ...(deps.toolkitInstaller ? { toolkitInstaller: deps.toolkitInstaller } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      prewarmGateway: (url, signal) => this.prewarmGateway(url, signal),
      logEvent,
    });

    this.tokens = new TaskTokenBroker({
      env: deps.env,
      db: deps.db,
      github: deps.github,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      logEvent,
      ...(deps.tokenRefreshMinIntervalMs !== undefined
        ? { tokenRefreshMinIntervalMs: deps.tokenRefreshMinIntervalMs }
        : {}),
      ...(deps.maxTokenRefreshesPerAttempt !== undefined
        ? { maxTokenRefreshesPerAttempt: deps.maxTokenRefreshesPerAttempt }
        : {}),
      ...(deps.evaluatePermissionDecision
        ? { evaluatePermissionDecision: deps.evaluatePermissionDecision }
        : {}),
      ...(deps.permissionRequestMinIntervalMs !== undefined
        ? { permissionRequestMinIntervalMs: deps.permissionRequestMinIntervalMs }
        : {}),
      ...(deps.maxPermissionRequestsPerAttempt !== undefined
        ? { maxPermissionRequestsPerAttempt: deps.maxPermissionRequestsPerAttempt }
        : {}),
    });
  }

  private async prewarmGateway(gatewayUrl: string, signal?: AbortSignal): Promise<void> {
    const result = await warmMagpieGateway(gatewayUrl, {
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
      ...(signal ? { signal } : {}),
    });
    this.logEvent("gateway_prewarm", {
      url: gatewayUrl,
      ok: result.ok,
      attempts: result.attempts,
      durationMs: result.durationMs,
      ...(result.status !== undefined ? { status: result.status } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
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
              const liveness = await this.runtime.isDispatchedJobAlive(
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

  /**
   * Reset a thread's durable session across control-plane DB, host SQLite storage,
   * active/queued jobs, and (when safe) the repository Sprite.
   */
  async resetThreadSession(input: ResetThreadSessionInput): Promise<ResetThreadSessionResult> {
    const runningBeforeReset = this.deps.db.findRunningMentionJobForIssue(
      input.repoFullName,
      input.issueNumber,
    );
    if (runningBeforeReset) {
      const pendingFinalize = this.finalizingJobs.get(runningBeforeReset.id);
      if (pendingFinalize) {
        await pendingFinalize.catch(() => undefined);
      }
    }

    const dbReset = this.deps.db.resetThreadState(
      input.repoFullName,
      input.issueNumber,
      "Session reset by user",
    );
    const cancelledJobIds = dbReset.cancelledJobs.map((j) => j.id);
    const cancelledRunningJobs = dbReset.cancelledJobs.filter((j) => j.status === "running");

    for (const cancelledJob of cancelledRunningJobs) {
      this.resetCancelledJobs.add(cancelledJob.id);
      this.activeJobAborters.get(cancelledJob.id)?.abort(new Error("Session reset by user"));
      await this.tokens.revokeForJob(cancelledJob.id).catch(() => undefined);
    }

    const hostThreadDb = this.deps.db.threadDbPath(input.owner, input.repo, input.issueNumber);
    const hadSessionFile = await this.runtime.clearHostSession(hostThreadDb);

    let clearedSpriteSession = false;
    const hasOtherRunningIssue = this.deps.db.hasRunningJobForOtherIssue(
      input.repoFullName,
      input.issueNumber,
    );
    const hasKnownSprite =
      this.deps.db.getRepoSprite(input.repoFullName) !== undefined ||
      cancelledRunningJobs.length > 0;
    if (!hasOtherRunningIssue && hasKnownSprite) {
      try {
        const { sprite } = await this.deps.sprites.ensureSprite(input.repoFullName);
        for (const cancelledJob of cancelledRunningJobs) {
          if (cancelledJob.remoteSessionId && cancelledJob.remoteSessionId !== "starting") {
            await sprite
              .killSession?.(cancelledJob.remoteSessionId, "SIGTERM", "5s")
              .catch(() => undefined);
          }
        }
        clearedSpriteSession = await this.runtime.clearSpriteSession(sprite, { timeoutMs: 5_000 });
      } catch {
        clearedSpriteSession = false;
      }
    }

    this.logEvent("thread_session_reset", {
      repo: input.repoFullName,
      issue: input.issueNumber,
      actor: input.actor,
      deliveryId: input.deliveryId,
      hadSessionFile,
      hadThreadRecord: dbReset.hadThreadRecord,
      cancelledJobIds,
      consumedMessages: dbReset.consumedMessages,
      clearedSpriteSession,
    });

    if (input.installationId !== undefined) {
      const details =
        cancelledJobIds.length > 0
          ? `Cleared the durable session for this thread and cancelled ${cancelledJobIds.length} active/queued job(s). The next \`${this.deps.env.botTrigger}\` request will start fresh.`
          : `Cleared the durable session for this thread. The next \`${this.deps.env.botTrigger}\` request will start fresh.`;
      const commentBody = [
        "### pi-bot session reset",
        "",
        details,
        "",
        `Run ID: \`${input.deliveryId}\``,
      ].join("\n");
      await this.deps.github
        .createComment(
          input.installationId,
          input.owner,
          input.repo,
          input.issueNumber,
          commentBody,
        )
        .catch(() => undefined);

      if (input.reactionTarget) {
        await this.deps.github
          .addReaction(
            input.installationId,
            input.owner,
            input.repo,
            input.reactionTarget,
            "rocket",
          )
          .catch(() => undefined);
      }
    }

    return {
      hadSessionFile,
      hadThreadRecord: dbReset.hadThreadRecord,
      cancelledJobIds,
      consumedMessages: dbReset.consumedMessages,
      clearedSpriteSession,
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

  private async processRefreshSnapshotJob(
    job: JobRecord,
    p: RefreshSnapshotJobPayload,
    startedAt: number,
    signal: AbortSignal,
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
    const gatewayToken = this.deps.env.magpieGatewayKey;

    const { sprite } = await this.deps.sprites.ensureSprite(p.repoFullName);
    const runnerHash = await this.runtime.computeRunnerHash();

    const record = await this.runtime.rebuildBaseSnapshot({
      job,
      sprite,
      installationId: p.installationId,
      owner: p.owner,
      repo: p.repo,
      defaultBranch: p.defaultBranch,
      gatewayUrl: gatewayConfig.baseUrl,
      gatewayToken,
      runnerHash,
      signal,
      onPhase: (j, phase) => this.setPhase(j, phase),
    });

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
    let spriteForCleanup: SpriteInstance | undefined;
    let hostThreadDbForCleanup: string | undefined;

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
      const gatewayToken = this.deps.env.magpieGatewayKey;
      if (!gatewayToken) {
        throw new Error(
          "Missing gateway token: configure `MAGPIE_GATEWAY_KEY` on pi-bot.",
        );
      }

      const { sprite, created } = await this.deps.sprites.ensureSprite(p.repoFullName);
      spriteForCleanup = sprite;
      if (created) {
        this.deps.db.clearRepoSprite(p.repoFullName);
      }

      const hostThreadDb = this.deps.db.threadDbPath(p.owner, p.repo, p.issueNumber);
      hostThreadDbForCleanup = hostThreadDb;
      if (job.attempt > 1) {
        await this.runtime.salvageSessionBeforeRestore(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
        );
      }

      const snapshot = await this.runtime.prepareBaseSnapshot({
        job,
        sprite,
        installationId: p.installationId,
        owner: p.owner,
        repo: p.repo,
        defaultBranch,
        gatewayUrl: gatewayConfig.baseUrl,
        gatewayToken,
        signal: controller.signal,
        onPhase: (j, phase) => this.setPhase(j, phase),
      });

      const prewarmAbort = new AbortController();
      const prewarmSignal = AbortSignal.any([controller.signal, prewarmAbort.signal]);
      const prewarmPromise = this.prewarmGateway(gatewayConfig.baseUrl, prewarmSignal);
      let prewarmAwaited = false;
      let prompt: string;
      const steerDir = "/var/lib/pi-bot/steer";
      let gitIdentity: GitIdentity;

      try {
        const hostSession = await this.runtime.readHostSessionForPush(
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

        prompt = buildAgentPrompt({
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

        if (inFlightMode === "steer") {
          await sprite.exec(`rm -rf ${steerDir} && mkdir -p ${steerDir}`).catch(() => undefined);
          await sprite.mkdir(steerDir).catch(() => undefined);
        }

        gitIdentity = await this.deps.github.getBotGitIdentity(p.installationId);
        prewarmAwaited = true;
        await prewarmPromise;
      } finally {
        if (!prewarmAwaited) {
          prewarmAbort.abort();
          await prewarmPromise;
        }
      }

      if (this.stopped || controller.signal.aborted) {
        this.deps.db.finalizeThreadMessagesForJob(job.id, "requeue");
        return;
      }

      const useAsyncDispatch = this.shouldUseAsyncDispatch(sprite);
      const callbackCreds = useAsyncDispatch ? this.tokens.issueCallbackToken() : undefined;
      const isReadOnlyTask = isForkPr || allowedPublishBranch === null;
      const initialToken = await this.tokens.mintInitialTaskToken({
        installationId: p.installationId,
        repositoryName: p.repo,
        isReadOnlyTask,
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
        ...(initialToken.expiresAt ? { githubTokenExpiresAt: initialToken.expiresAt } : {}),
        githubTokenPermissions: initialToken.permissions,
        maxTurns: this.deps.env.maxTurns,
        autoPublish: this.deps.env.botAutoPublish,
        gateway: gatewayConfig,
        magpieDir: "/opt/pi-bot/magpie",
        magpieMcpEnabled: true,
        rtkEnabled: this.deps.env.rtkEnabled,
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
          .revokeInstallationToken(initialToken.token)
          .catch(() => undefined);
        throw writeError;
      }

      const activeActors = new Set<string>([
        p.actor.trim().toLowerCase(),
        ...claimedRequests.map((r) => r.actor.trim().toLowerCase()),
      ]);

      if (useAsyncDispatch && callbackCreds) {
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
          grantedPermissions: initialToken.permissions,
        };

        this.deps.db.markJobDispatched(job.id, {
          remoteSessionId: "starting",
          callbackTokenHash: callbackCreds.hash,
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
                GITHUB_TOKEN: initialToken.token,
                SPRITES_GITHUB_GATEWAY_URL: this.deps.env.spritesGithubGatewayUrl,
                PI_BOT_CALLBACK_TOKEN: callbackCreds.raw,
              },
              maxRunAfterDisconnect,
              signal: controller.signal,
            },
          );
          if (this.resetCancelledJobs.has(job.id)) {
            await sprite.killSession?.(sessionId, "SIGTERM", "5s").catch(() => undefined);
            await this.tokens.revokeForJob(job.id).catch(() => undefined);
            this.resetCancelledJobs.delete(job.id);
            return;
          }
          this.deps.db.setJobRemoteSessionId(job.id, sessionId);
          this.tokens.track(job.id, initialToken.token);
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
            .revokeInstallationToken(initialToken.token)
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
              GITHUB_TOKEN: initialToken.token,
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
        await this.deps.github
          .revokeInstallationToken(initialToken.token)
          .catch(() => undefined);
      }

      if (this.resetCancelledJobs.has(job.id)) {
        this.resetCancelledJobs.delete(job.id);
        return;
      }

      if (this.stopped) {
        await this.runtime.pullAndPersistSession(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
          allowedPublishBranch ?? undefined,
        );
        this.deps.db.finalizeThreadMessagesForJob(job.id, "requeue");
        return;
      }

      const outputBuf = await sprite.readFile("/var/lib/pi-bot/output.json");
      const taskResult: RunnerTaskResult =
        this.runtime.parseMatchingOutput(outputBuf, job) ?? {
          success: false,
          response: execResult.stderr || execResult.stdout || "Runner exited without output",
          error: execResult.stderr || execResult.stdout || "Runner exited without output",
        };

      if (taskResult.success) {
        await this.runtime.pullAndPersistSession(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
          allowedPublishBranch ?? undefined,
        );
      } else {
        await this.runtime.quarantineFailedSession(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
          job.id,
          taskResult.error ?? taskResult.response ?? "Task failed",
        );
      }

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
      if (this.resetCancelledJobs.has(job.id)) {
        this.resetCancelledJobs.delete(job.id);
        return;
      }
      if (this.stopped) {
        this.deps.db.finalizeThreadMessagesForJob(job.id, "requeue");
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (spriteForCleanup && hostThreadDbForCleanup) {
        await this.runtime
          .quarantineFailedSession(
            spriteForCleanup,
            hostThreadDbForCleanup,
            p.repoFullName,
            p.issueNumber,
            job.id,
            message,
          )
          .catch(() => undefined);
      }
      if (claimedRequests.length > 0 || claimedCandidates.length > 0) {
        this.deps.db.finalizeThreadMessagesForJob(job.id, "consumed");
      } else {
        this.deps.db.consumeDeliveryId(p.deliveryId, job.id);
      }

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

    if (!this.tokens.verifyCallbackToken(bearerToken, job.callbackTokenHash)) {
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
    return await this.tokens.handleRefresh(payload, bearerToken);
  }

  async handleRequestGithubTokenPermissions(
    payload: RequestGithubTokenPermissionsPayload,
    bearerToken: string | undefined,
  ): Promise<GithubTokenPermissionRequestResult> {
    return await this.tokens.handlePermissionRequest(payload, bearerToken);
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

      const outputBuf = await sprite.readFile("/var/lib/pi-bot/output.json").catch(() => null);
      const parsedOutput = this.runtime.parseMatchingOutput(outputBuf, job, {
        requireIdentity: true,
      });
      let fallbackError =
        options.exitCode !== undefined
          ? `Runner exited with code ${options.exitCode} without matching output`
          : "Runner exited without matching output";
      if (!parsedOutput) {
        const logTail = await this.runtime.readRunnerLogTail(sprite);
        if (logTail) {
          fallbackError = `${fallbackError}: ${logTail}`;
        }
      }
      const taskResult: RunnerTaskResult = parsedOutput ?? {
        success: false,
        response: fallbackError,
        error: fallbackError,
      };

      if (taskResult.success) {
        await this.runtime.pullAndPersistSession(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
          dispatchMeta?.allowedPublishBranch ?? undefined,
        );
      } else {
        await this.runtime.quarantineFailedSession(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
          job.id,
          taskResult.error ?? taskResult.response ?? "Task failed",
        );
      }

      await this.tokens.revokeForJob(job.id);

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

  private async recoverDispatchedJob(input: {
    readonly job: JobRecord;
    readonly p: MentionJobPayload;
    readonly sprite: SpriteInstance;
    readonly reason: "lease_expired" | "session_exited_without_output";
    readonly failurePrefix: string;
  }): Promise<void> {
    const { job, p, sprite, reason, failurePrefix } = input;
    const hostThreadDb = this.deps.db.threadDbPath(p.owner, p.repo, p.issueNumber);
    const logTail = await this.runtime.readRunnerLogTail(sprite);
    if (job.attempt >= this.deps.db.maxAttempts) {
      await this.runtime.quarantineFailedSession(
        sprite,
        hostThreadDb,
        p.repoFullName,
        p.issueNumber,
        job.id,
        `${failurePrefix}${logTail ? `: ${logTail}` : ""}`,
      );
    } else {
      await this.runtime.salvageSessionBeforeRestore(
        sprite,
        hostThreadDb,
        p.repoFullName,
        p.issueNumber,
      );
    }
    await this.tokens.revokeForJob(job.id);

    if (job.attempt >= this.deps.db.maxAttempts) {
      await this.failDispatchedJobWithComment(
        job,
        p,
        `${failurePrefix}${logTail ? `: ${logTail}` : ""}`,
      );
    } else {
      this.deps.db.markJobInterrupted(job.id);
    }
    this.logEvent("dispatched_job_reconciled", {
      jobId: job.id,
      deliveryId: p.deliveryId,
      repo: p.repoFullName,
      reason,
      ...(logTail ? { runnerLogTail: logTail } : {}),
    });
    this.kick();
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
        const initialMatched = this.runtime.parseMatchingOutput(initialOutputBuf, job, {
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

        const liveness = await this.runtime.isDispatchedJobAlive(sprite, job, sessions);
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
          await this.recoverDispatchedJob({
            job,
            p,
            sprite,
            reason: "lease_expired",
            failurePrefix: "Remote Sprite session exceeded lease timeout",
          });
          continue;
        }

        // Session/process is not alive; double-check output.json in case it completed during the liveness probe.
        const outputBuf = await sprite.readFile("/var/lib/pi-bot/output.json").catch(() => null);
        const matched = this.runtime.parseMatchingOutput(outputBuf, job, {
          requireIdentity: true,
        });
        if (matched) {
          await this.finalizeDispatchedJob(job.id, { source: "reconcile" });
          continue;
        }

        await this.recoverDispatchedJob({
          job,
          p,
          sprite,
          reason: "session_exited_without_output",
          failurePrefix: "Remote Sprite session exited without output",
        });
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
          await this.processRefreshSnapshotJob(job, job.payload, startedAt, controller.signal);
        } catch (error) {
          if (this.stopped) {
            return;
          }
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
      this.resetCancelledJobs.delete(job.id);
    }
  }
}
