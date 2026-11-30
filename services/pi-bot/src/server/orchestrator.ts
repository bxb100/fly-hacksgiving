import { createHash } from "node:crypto";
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
import type {
  BootstrapRailpackPayload,
  MaterializePayload,
  MaterializeResult,
  RunnerTaskPayload,
  RunnerTaskResult,
  SteerMessagePayload,
} from "../shared/protocol.js";
import {
  ControlDb,
  type JobPhase,
  type JobRecord,
  type MentionJobPayload,
  type RefreshSnapshotJobPayload,
  type RepoSpriteRecord,
  type ThreadMessageRecord,
} from "./db.js";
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
} from "./sprites.js";

export interface OrchestratorDeps {
  readonly env: BotEnv;
  readonly db: ControlDb;
  readonly github: GitHubAppClient;
  readonly sprites: SpriteBackend;
  readonly toolkitInstaller?: (sprite: SpriteInstance, runnerPath: string) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (msg: string) => void;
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
  private debounceTimer: NodeJS.Timeout | undefined;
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

    const turnKey = threadTurnKey(payload.repoFullName, payload.issueNumber);
    const active = this.activeTurns.get(turnKey);
    const maxSteers =
      active?.steerRules?.maxSteersPerTurn ?? DEFAULT_MAX_STEERS_PER_TURN;

    const canSteer =
      active !== undefined &&
      active.inFlightMode === "steer" &&
      !(active.steerRules?.explicitTriggerOnly && !payload.viaTrigger) &&
      !(
        active.steerRules?.sameActorOnly &&
        !active.actors.has(payload.actor.trim().toLowerCase())
      ) &&
      active.steersInjected < maxSteers;

    if (canSteer && active) {
      active.steersInjected += 1;
      const steerSeq = active.steersInjected;
      const bufferedCandidates = this.deps.db.listThreadMessages(
        payload.repoFullName,
        payload.issueNumber,
        ["buffered"],
      );
      const steerPrompt = buildSteerPrompt({
        actor: payload.actor,
        userPrompt: payload.userPrompt,
        ...(payload.reviewCommentPath
          ? { reviewCommentPath: payload.reviewCommentPath }
          : {}),
        ...(payload.reviewCommentLine !== undefined
          ? { reviewCommentLine: payload.reviewCommentLine }
          : {}),
        ...(payload.reviewCommentDiffHunk
          ? { reviewCommentDiffHunk: payload.reviewCommentDiffHunk }
          : {}),
        ...(bufferedCandidates.length > 0
          ? {
              candidateContext: bufferedCandidates.map((c) => ({
                actor: c.actor,
                body: c.rawBody || c.userPrompt,
                createdAt: c.createdAt,
                ...(c.reviewCommentPath
                  ? { reviewCommentPath: c.reviewCommentPath }
                  : {}),
                ...(c.reviewCommentLine !== null
                  ? { reviewCommentLine: c.reviewCommentLine }
                  : {}),
              })),
            }
          : {}),
      });

      const safeDelivery = payload.deliveryId.replace(/[^a-zA-Z0-9._-]/g, "_");
      const steerFile = `${active.steerDir}/${String(steerSeq).padStart(4, "0")}-${safeDelivery}.json`;
      const steerPayload: SteerMessagePayload = {
        id: inserted.id ?? steerSeq,
        deliveryId: payload.deliveryId,
        actor: payload.actor,
        prompt: steerPrompt,
        createdAt: new Date().toISOString(),
      };

      try {
        await active.sprite.writeFile(
          steerFile,
          JSON.stringify(steerPayload, null, 2),
          0o600,
        );
        active.actors.add(payload.actor.trim().toLowerCase());
        this.logEvent("steer_injected", {
          jobId: active.jobId,
          deliveryId: payload.deliveryId,
          repo: payload.repoFullName,
          issue: payload.issueNumber,
          steerSeq,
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
      const configRef = isForkPr ? defaultBranch : targetBranch;
      const magpieRaw =
        (await this.deps.github.getFileContent(
          p.installationId,
          p.owner,
          p.repo,
          MAGPIE_CONFIG_PATH,
          configRef,
        )) ??
        (configRef !== defaultBranch
          ? await this.deps.github.getFileContent(
              p.installationId,
              p.owner,
              p.repo,
              MAGPIE_CONFIG_PATH,
              defaultBranch,
            )
          : null);

      if (magpieRaw === null) {
        throw new Error(
          `Repository is missing \`${MAGPIE_CONFIG_PATH}\` (merge the Configure Magpie onboarding PR first).`,
        );
      }

      const repoConfig = parseMagpieYaml(magpieRaw);
      const inFlightMode: InFlightMode =
        repoConfig.reply?.inFlightMode ?? this.deps.env.inFlightMode;
      const steerRules = repoConfig.reply?.steerRules;
      const debounceMs = repoConfig.reply?.debounceMs ?? this.deps.env.debounceMs;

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

      const hostThreadDb = this.deps.db.threadDbPath(p.owner, p.repo, p.issueNumber);
      if (job.attempt > 1) {
        await this.salvageSpriteSessionBeforeRestore(
          sprite,
          hostThreadDb,
          p.repoFullName,
          p.issueNumber,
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
      const taskPayload: RunnerTaskPayload = {
        outputPath: "/var/lib/pi-bot/output.json",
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
        timeoutSeconds: this.deps.env.taskTimeoutSeconds,
        maxTurns: this.deps.env.maxTurns,
        autoPublish: this.deps.env.botAutoPublish,
        gateway: gatewayConfig,
        magpieDir: "/opt/pi-bot/magpie",
        magpieMcpEnabled: true,
        gitIdentity,
        ...(inFlightMode === "steer" ? { steerInboxDir: steerDir } : {}),
      };

      await sprite.writeFile(
        "/var/lib/pi-bot/task.json",
        JSON.stringify(taskPayload, null, 2),
        0o644,
      );

      const isReadOnlyTask = isForkPr || allowedPublishBranch === null;
      const scopedTaskToken = await this.deps.github.createScopedInstallationToken({
        installationId: p.installationId,
        repositoryName: p.repo,
        permissions: isReadOnlyTask
          ? { contents: "read", pull_requests: "read", issues: "read", metadata: "read" }
          : { contents: "write", pull_requests: "write", issues: "read", metadata: "read" },
      });

      this.setPhase(job, "running");
      const activeActors = new Set<string>([
        p.actor.trim().toLowerCase(),
        ...claimedRequests.map((r) => r.actor.trim().toLowerCase()),
      ]);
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
            timeoutMs: (this.deps.env.taskTimeoutSeconds + 60) * 1000,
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
      const taskResult: RunnerTaskResult = outputBuf
        ? (JSON.parse(outputBuf.toString("utf8")) as RunnerTaskResult)
        : {
            success: false,
            response: execResult.stderr || execResult.stdout || "Runner exited without output",
            error: execResult.stderr || execResult.stdout || "Runner exited without output",
          };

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

      const durationMs = Date.now() - startedAt;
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
          ...(latest.triggerCommentId !== null
            ? { triggerCommentId: latest.triggerCommentId }
            : {}),
          ...(latest.eyesReactionId !== null ? { eyesReactionId: latest.eyesReactionId } : {}),
          ...(latest.reviewCommentPath
            ? { reviewCommentPath: latest.reviewCommentPath }
            : {}),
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
