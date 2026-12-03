import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { redactSensitiveText } from "../shared/http.js";
import { MagpieRemoteClient } from "../shared/magpie-client.js";
import type {
  BootstrapRailpackPayload,
  MaterializePayload,
  MaterializeResult,
  RunnerRunningState,
  RunnerTaskResult,
} from "../shared/protocol.js";
import type {
  ControlDb,
  JobPhase,
  JobRecord,
  RepoSpriteRecord,
} from "./db.js";
import type { BotEnv } from "./env.js";
import type { GitHubAppClient } from "./github-app.js";
import {
  FLY6PN_SETUP_VERSION,
  installSpriteToolkit,
  RTK_SETUP_VERSION,
  waitForFly6pnReady,
  type SpriteExecOutput,
  type SpriteInstance,
  type SpriteSessionInfo,
} from "./sprites.js";

export interface SpriteRuntimeDeps {
  readonly env: BotEnv;
  readonly db: ControlDb;
  readonly github: GitHubAppClient;
  readonly toolkitInstaller?: (sprite: SpriteInstance, runnerPath: string) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly prewarmGateway?: (gatewayUrl: string, signal?: AbortSignal) => Promise<void>;
  readonly logEvent: (event: string, fields: Record<string, unknown>) => void;
}

export interface SpriteJobLiveness {
  readonly alive: boolean;
  readonly sessionPresent: boolean;
  readonly pid?: number;
  readonly lastProgressAtMs?: number;
}

const STALE_RUNTIME_FILES_CMD =
  "rm -f /var/lib/pi-bot/output.json /var/lib/pi-bot/running.json /var/lib/pi-bot/runner.log /var/lib/pi-bot/session.sqlite /var/lib/pi-bot/session.sqlite-wal /var/lib/pi-bot/session.sqlite-shm";
const CLEAR_SPRITE_SESSION_FILES_CMD =
  "rm -f /var/lib/pi-bot/session.sqlite /var/lib/pi-bot/session.sqlite-wal /var/lib/pi-bot/session.sqlite-shm";
const MAX_FAILED_SESSION_ARCHIVES_PER_THREAD = 3;

async function listFailedSessionArchives(hostThreadDb: string): Promise<Array<{ readonly filePath: string; readonly jobId: number }>> {
  const dir = path.dirname(hostThreadDb);
  const prefix = `${path.basename(hostThreadDb)}.failed.job-`;
  const suffix = ".sqlite";
  try {
    const entries = await fs.readdir(dir);
    const archives: Array<{ readonly filePath: string; readonly jobId: number }> = [];
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
      const rawId = name.slice(prefix.length, -suffix.length);
      const jobId = Number.parseInt(rawId, 10);
      if (Number.isInteger(jobId) && String(jobId) === rawId) {
        archives.push({ filePath: path.join(dir, name), jobId });
      }
    }
    archives.sort((a, b) => b.jobId - a.jobId);
    return archives;
  } catch {
    return [];
  }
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

/**
 * Encapsulates Fly Sprite base checkpoint bootstrapping, Magpie library sync,
 * durable SQLite session transfer/salvage, and dispatched session liveness probing.
 */
export class SpriteRuntime {
  private readonly deps: SpriteRuntimeDeps;
  private readonly installToolkit: (sprite: SpriteInstance, runnerPath: string) => Promise<void>;

  constructor(deps: SpriteRuntimeDeps) {
    this.deps = deps;
    this.installToolkit = deps.toolkitInstaller ?? installSpriteToolkit;
  }

  async computeRunnerHash(): Promise<string> {
    const runnerBytes = await fs.readFile(this.deps.env.runnerBundlePath);
    return createHash("sha256")
      .update(runnerBytes)
      .update(`fly6pn:${FLY6PN_SETUP_VERSION}`)
      .update(`rtk:${RTK_SETUP_VERSION}`)
      .digest("hex")
      .slice(0, 24);
  }

  private async syncMagpieLibraryToSprite(
    sprite: SpriteInstance,
    gatewayUrl: string,
    gatewayToken: string | undefined,
    signal?: AbortSignal,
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

    if (this.deps.prewarmGateway) {
      await this.deps.prewarmGateway(gatewayUrl, signal);
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Gateway sync aborted");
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

  async rebuildBaseSnapshot(input: {
    readonly job: JobRecord;
    readonly sprite: SpriteInstance;
    readonly installationId: number;
    readonly owner: string;
    readonly repo: string;
    readonly defaultBranch: string;
    readonly gatewayUrl: string;
    readonly gatewayToken: string | undefined;
    readonly runnerHash: string;
    readonly signal?: AbortSignal;
    readonly onPhase: (job: JobRecord, phase: JobPhase) => void;
  }): Promise<RepoSpriteRecord> {
    const {
      job,
      sprite,
      installationId,
      owner,
      repo,
      defaultBranch,
      gatewayUrl,
      gatewayToken,
      runnerHash,
      signal,
      onPhase,
    } = input;
    const repoFullName = `${owner}/${repo}`;
    onPhase(job, "bootstrap");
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
          ...(signal ? { signal } : {}),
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
      {
        timeoutMs: 15 * 60_000,
        ...(signal ? { signal } : {}),
      },
    );
    if (rpExec.exitCode !== 0) {
      throw new Error(
        `Railpack bootstrap failed for ${repoFullName} (${rpExec.exitCode}): ${rpExec.stderr || rpExec.stdout}`,
      );
    }

    const magpieEtag = await this.syncMagpieLibraryToSprite(sprite, gatewayUrl, gatewayToken, signal);
    const etagShort = magpieEtag.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "none";
    await sprite
      .exec(`${STALE_RUNTIME_FILES_CMD} /var/lib/pi-bot/task.json /var/lib/pi-bot/steer`)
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

  /**
   * Ensure the Sprite has an up-to-date base checkpoint, restore it cleanly,
   * wait for Fly 6PN readiness, and purge any leaked runtime artifacts.
   */
  async prepareBaseSnapshot(input: {
    readonly job: JobRecord;
    readonly sprite: SpriteInstance;
    readonly installationId: number;
    readonly owner: string;
    readonly repo: string;
    readonly defaultBranch: string;
    readonly gatewayUrl: string;
    readonly gatewayToken: string | undefined;
    readonly signal?: AbortSignal;
    readonly onPhase: (job: JobRecord, phase: JobPhase) => void;
  }): Promise<RepoSpriteRecord> {
    const repoFullName = `${input.owner}/${input.repo}`;
    const runnerHash = await this.computeRunnerHash();
    const rebuild = () =>
      this.rebuildBaseSnapshot({
        job: input.job,
        sprite: input.sprite,
        installationId: input.installationId,
        owner: input.owner,
        repo: input.repo,
        defaultBranch: input.defaultBranch,
        gatewayUrl: input.gatewayUrl,
        gatewayToken: input.gatewayToken,
        runnerHash,
        ...(input.signal ? { signal: input.signal } : {}),
        onPhase: input.onPhase,
      });

    let snapshot = this.deps.db.getRepoSprite(repoFullName);
    if (
      !snapshot ||
      !snapshot.baseCheckpointId ||
      snapshot.runnerHash !== runnerHash ||
      snapshot.defaultBranch !== input.defaultBranch
    ) {
      snapshot = await rebuild();
    }

    input.onPhase(input.job, "sync");
    const checkpoints = await input.sprite.listCheckpoints().catch(() => []);
    const hasCheckpoint = checkpoints.some((cp) => cp.id === snapshot!.baseCheckpointId);
    if (!hasCheckpoint) {
      snapshot = await rebuild();
    }

    try {
      await input.sprite.restoreCheckpoint(snapshot.baseCheckpointId);
    } catch {
      snapshot = await rebuild();
      await input.sprite.restoreCheckpoint(snapshot.baseCheckpointId);
    }

    await waitForFly6pnReady(input.sprite, input.gatewayUrl, {
      ...(input.signal ? { signal: input.signal } : {}),
    });

    // Clear any stale runtime artifacts that may have leaked into an older base checkpoint.
    await input.sprite.exec(STALE_RUNTIME_FILES_CMD).catch(() => undefined);
    return snapshot;
  }

  async salvageSessionBeforeRestore(
    sprite: SpriteInstance,
    hostThreadDb: string,
    repoFullName: string,
    issueNumber: number,
  ): Promise<void> {
    const spriteBuf = await sprite.readFile("/var/lib/pi-bot/session.sqlite").catch(() => null);
    if (!spriteBuf || spriteBuf.byteLength === 0) return;
    if (spriteBuf.byteLength > this.deps.env.sessionMaxBytes) {
      this.deps.logEvent("session_salvage_skipped", {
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
        this.deps.logEvent("session_salvaged", {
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

  /**
   * Remove the control-plane durable thread SQLite database, any WAL/SHM sidecars,
   * and any archived failed-session snapshots for this thread.
   */
  async clearHostSession(hostThreadDb: string): Promise<boolean> {
    const existed = await fs
      .access(hostThreadDb)
      .then(() => true)
      .catch(() => false);
    await fs.rm(hostThreadDb, { force: true }).catch(() => undefined);
    await removeSqliteSidecars(hostThreadDb);
    const archives = await listFailedSessionArchives(hostThreadDb);
    for (const archive of archives) {
      await fs.rm(archive.filePath, { force: true }).catch(() => undefined);
    }
    return existed;
  }

  /**
   * Archive a failed run's Sprite session without overwriting the healthy host thread DB,
   * then clear `/var/lib/pi-bot/session.sqlite*` inside the Sprite so retries start clean.
   */
  async quarantineFailedSession(
    sprite: SpriteInstance,
    hostThreadDb: string,
    repoFullName: string,
    issueNumber: number,
    jobId: number,
    reason: string,
  ): Promise<{ readonly quarantinedPath?: string; readonly clearedSpriteSession: boolean }> {
    let quarantinedPath: string | undefined;
    const failedSession = await sprite
      .readFile("/var/lib/pi-bot/session.sqlite")
      .catch(() => null);
    if (
      failedSession &&
      failedSession.byteLength > 0 &&
      failedSession.byteLength <= this.deps.env.sessionMaxBytes
    ) {
      const archivePath = `${hostThreadDb}.failed.job-${jobId}.sqlite`;
      try {
        await writeFileAtomic(archivePath, failedSession);
        quarantinedPath = archivePath;
        const archives = await listFailedSessionArchives(hostThreadDb);
        for (const stale of archives.slice(MAX_FAILED_SESSION_ARCHIVES_PER_THREAD)) {
          await fs.rm(stale.filePath, { force: true }).catch(() => undefined);
        }
        this.deps.logEvent("session_failed_quarantined", {
          repo: repoFullName,
          issue: issueNumber,
          jobId,
          bytes: failedSession.byteLength,
          quarantinedPath: archivePath,
          reason: redactSensitiveText(reason),
        });
      } catch {
        quarantinedPath = undefined;
      }
    }

    let clearedSpriteSession = false;
    try {
      await sprite.exec(CLEAR_SPRITE_SESSION_FILES_CMD, { timeoutMs: 5_000 });
      clearedSpriteSession = true;
    } catch {
      clearedSpriteSession = false;
    }
    return {
      ...(quarantinedPath ? { quarantinedPath } : {}),
      clearedSpriteSession,
    };
  }

  /**
   * Best-effort cleanup of per-turn runtime and session files inside the Sprite.
   */
  async clearSpriteSession(
    sprite: SpriteInstance,
    options?: { readonly timeoutMs?: number },
  ): Promise<boolean> {
    try {
      await sprite.exec(STALE_RUNTIME_FILES_CMD, {
        timeoutMs: options?.timeoutMs ?? 5_000,
      });
      return true;
    } catch {
      return false;
    }
  }

  async readHostSessionForPush(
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
      this.deps.logEvent("session_quarantined", {
        repo: repoFullName,
        issue: issueNumber,
        quarantinedPath: quarantined,
      });
      return null;
    }
    return { bytes: buf, userVersion: check.userVersion };
  }

  async pullAndPersistSession(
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
      this.deps.logEvent("session_pull_rejected", {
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
        this.deps.logEvent("session_pull_corrupt", {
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

  parseMatchingOutput(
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

  async isDispatchedJobAlive(
    sprite: SpriteInstance,
    job: JobRecord,
    sessions: readonly SpriteSessionInfo[] | null,
  ): Promise<SpriteJobLiveness> {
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

  async readRunnerLogTail(sprite: SpriteInstance, maxBytes = 2048): Promise<string> {
    const buf = await sprite.readFile("/var/lib/pi-bot/runner.log").catch(() => null);
    if (!buf || buf.byteLength === 0) return "";
    const sliced = buf.byteLength > maxBytes ? buf.subarray(buf.byteLength - maxBytes) : buf;
    return redactSensitiveText(sliced.toString("utf8").trim());
  }
}
