import { createHmac } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { BotEnv } from "../../src/server/env.js";
import {
  GitHubAppClient,
  type GitHubReaction,
  type GitHubReactionTarget,
  type IssueCommentSummary,
  type ScopedInstallationToken,
  type ScopedInstallationTokenOptions,
} from "../../src/server/github-app.js";
import { MAGPIE_CONFIG_PATH } from "../../src/server/magpie-config.js";
import type {
  SpriteCheckpointInfo,
  SpriteDetachedSessionOptions,
  SpriteExecOptions,
  SpriteExecOutput,
  SpriteInstance,
  SpriteSessionInfo,
} from "../../src/server/sprites.js";
import type {
  GitIdentity,
  MaterializePayload,
  RunnerTaskPayload,
  RunnerTaskResult,
} from "../../src/shared/protocol.js";

export async function createOrUpdateSqliteBuf(
  existingBuf: Buffer | undefined,
  marker: string,
  bumpVersion?: number,
): Promise<{ buf: Buffer; turnCount: number; userVersion: number }> {
  const tmpFile = path.join(
    os.tmpdir(),
    `pi-bot-fakesess-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
  );
  try {
    if (existingBuf && existingBuf.byteLength > 0) {
      await fs.writeFile(tmpFile, existingBuf);
    }
    const db = new DatabaseSync(tmpFile);
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS turns (id INTEGER PRIMARY KEY AUTOINCREMENT, marker TEXT NOT NULL);",
      );
      db.prepare("INSERT INTO turns (marker) VALUES (?)").run(marker);
      const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM turns").get() as { cnt: number };
      const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number };
      const nextVer = bumpVersion ?? (verRow?.user_version ?? 0) + 1;
      db.exec(`PRAGMA user_version = ${nextVer};`);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      return {
        buf: await fs.readFile(tmpFile),
        turnCount: countRow.cnt,
        userVersion: nextVer,
      };
    } finally {
      db.close();
    }
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => undefined);
  }
}

export class FakeSprite implements SpriteInstance {
  readonly name: string;
  readonly files = new Map<string, Buffer>();
  readonly checkpoints: string[] = [];
  readonly restoredCheckpoints: string[] = [];
  readonly seenMaterializePayloads: MaterializePayload[] = [];
  readonly seenPayloads: RunnerTaskPayload[] = [];
  readonly commands: Array<{
    kind: "exec" | "execFile";
    cmd: string;
    env?: Record<string, string>;
  }> = [];
  private checkpointCounter = 0;

  constructor(name: string) {
    this.name = name;
  }

  async mkdir(): Promise<void> {}

  async writeFile(remotePath: string, data: string | Buffer): Promise<void> {
    this.files.set(
      remotePath,
      typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data),
    );
  }

  async readFile(remotePath: string): Promise<Buffer | null> {
    return this.files.get(remotePath) ?? null;
  }

  async listCheckpoints(): Promise<readonly SpriteCheckpointInfo[]> {
    return this.checkpoints.map((id) => ({
      id,
      createTime: new Date(),
      comment: `cp-${id}`,
    }));
  }

  async createCheckpoint(): Promise<string> {
    this.checkpointCounter += 1;
    const id = `v${this.checkpointCounter}`;
    this.checkpoints.push(id);
    return id;
  }

  async restoreCheckpoint(checkpointId: string): Promise<void> {
    if (!this.checkpoints.includes(checkpointId)) {
      throw new Error(`Missing checkpoint ${checkpointId}`);
    }
    this.restoredCheckpoints.push(checkpointId);
    this.files.delete("/var/lib/pi-bot/session.sqlite");
    this.files.delete("/var/lib/pi-bot/task.json");
    this.files.delete("/var/lib/pi-bot/output.json");
  }

  async exec(command: string, options?: SpriteExecOptions): Promise<SpriteExecOutput> {
    this.commands.push({
      kind: "exec",
      cmd: command,
      ...(options?.env ? { env: options.env } : {}),
    });

    if (command.startsWith("rm ")) {
      for (const token of command.split(/\s+/)) {
        if (!token.startsWith("/var/lib/pi-bot/")) continue;
        this.files.delete(token);
        for (const existingKey of [...this.files.keys()]) {
          if (existingKey.startsWith(`${token}/`)) {
            this.files.delete(existingKey);
          }
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    if (command.includes("materialize")) {
      const matRaw = this.files.get("/var/lib/pi-bot/materialize.json")?.toString("utf8");
      if (matRaw) {
        this.seenMaterializePayloads.push(JSON.parse(matRaw) as MaterializePayload);
      }
      this.files.set(
        "/var/lib/pi-bot/materialize-out.json",
        Buffer.from(JSON.stringify({ sha: "base-sha-1", method: "git", fileCount: 3 }), "utf8"),
      );
    }
    return { exitCode: 0, stdout: "ok", stderr: "" };
  }

  async execFile(
    file: string,
    args: readonly string[],
    options?: SpriteExecOptions,
  ): Promise<SpriteExecOutput> {
    this.commands.push({
      kind: "execFile",
      cmd: `${file} ${args.join(" ")}`,
      ...(options?.env ? { env: options.env } : {}),
    });

    if (!args.includes("run-task")) {
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    const taskRaw = this.files.get("/var/lib/pi-bot/task.json")?.toString("utf8");
    const task = taskRaw ? (JSON.parse(taskRaw) as RunnerTaskPayload) : undefined;
    if (task) this.seenPayloads.push(task);

    const prior = this.files.get("/var/lib/pi-bot/session.sqlite");
    const updated = await createOrUpdateSqliteBuf(prior, task?.requestId ?? "req");
    this.files.set("/var/lib/pi-bot/session.sqlite", updated.buf);

    const output: RunnerTaskResult = {
      success: true,
      response: `Answered turn ${updated.turnCount} using ${task?.gateway.modelId} (fork=${task?.isForkPr}, targetSha=${task?.targetSha})`,
      syncMethod: "none",
    };
    this.files.set("/var/lib/pi-bot/output.json", Buffer.from(JSON.stringify(output), "utf8"));
    return { exitCode: 0, stdout: "", stderr: "" };
  }
}

export class AsyncFakeSprite extends FakeSprite {
  readonly detachedStarts: Array<{
    sessionId: string;
    task: RunnerTaskPayload;
    callbackToken: string | undefined;
    githubToken: string | undefined;
    maxRunAfterDisconnect: string | undefined;
  }> = [];
  readonly sessions = new Map<string, SpriteSessionInfo>();
  readonly alivePids = new Set<number>();
  readonly killedSessionIds: string[] = [];
  readonly killedPids: number[] = [];
  private sessionSeq: number;
  private readonly initialIsActive: boolean;
  private readonly killZeroAlwaysOk: boolean;

  constructor(
    name: string,
    options?: {
      readonly initialSessionSeq?: number;
      readonly initialIsActive?: boolean;
      readonly killZeroAlwaysOk?: boolean;
    },
  ) {
    super(name);
    this.sessionSeq = options?.initialSessionSeq ?? 0;
    this.initialIsActive = options?.initialIsActive ?? true;
    this.killZeroAlwaysOk = options?.killZeroAlwaysOk ?? false;
  }

  override async exec(command: string, options?: SpriteExecOptions): Promise<SpriteExecOutput> {
    const killZeroMatch = command.match(/^kill\s+-0\s+(\d+)$/);
    if (killZeroMatch) {
      const pid = Number.parseInt(killZeroMatch[1]!, 10);
      const alive = this.killZeroAlwaysOk || this.alivePids.has(pid);
      return { exitCode: alive ? 0 : 1, stdout: "", stderr: "" };
    }
    const killTermMatch = command.match(/^kill\s+-TERM\s+(\d+)$/);
    if (killTermMatch) {
      const pid = Number.parseInt(killTermMatch[1]!, 10);
      this.killedPids.push(pid);
      this.alivePids.delete(pid);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return await super.exec(command, options);
  }

  async startDetachedSession(
    _file: string,
    _args: readonly string[],
    options?: SpriteDetachedSessionOptions,
  ): Promise<{ readonly sessionId: string }> {
    this.sessionSeq += 1;
    const sessionId = String(this.sessionSeq);
    const taskRaw = this.files.get("/var/lib/pi-bot/task.json")?.toString("utf8");
    const task = JSON.parse(taskRaw ?? "{}") as RunnerTaskPayload;
    this.seenPayloads.push(task);
    this.detachedStarts.push({
      sessionId,
      task,
      callbackToken: options?.env?.PI_BOT_CALLBACK_TOKEN,
      githubToken: options?.env?.GITHUB_TOKEN,
      maxRunAfterDisconnect: options?.maxRunAfterDisconnect,
    });
    this.sessions.set(sessionId, {
      id: sessionId,
      command: "bash -c ... node /opt/pi-bot/runner.mjs run-task",
      isActive: this.initialIsActive,
    });
    const pid = 10_000 + this.sessionSeq;
    this.alivePids.add(pid);
    if (task.callback && task.runningStatePath) {
      this.files.set(
        task.runningStatePath,
        Buffer.from(
          JSON.stringify({
            jobId: task.callback.jobId,
            attempt: task.callback.attempt,
            deliveryId: task.deliveryId,
            pid,
            startedAt: new Date().toISOString(),
          }),
          "utf8",
        ),
      );
    }
    return { sessionId };
  }

  async listSessions(): Promise<readonly SpriteSessionInfo[]> {
    return [...this.sessions.values()];
  }

  async killSession(sessionId: string): Promise<void> {
    this.killedSessionIds.push(sessionId);
    const existing = this.sessions.get(sessionId);
    if (existing) {
      this.sessions.set(sessionId, { ...existing, isActive: false });
    }
  }
}

export class FakeGitHubAppClient extends GitHubAppClient {
  readonly comments: Array<{ issueNumber: number; body: string }> = [];
  readonly reactions: Array<{
    target: GitHubReactionTarget;
    reaction: GitHubReaction;
    id: number;
  }> = [];
  readonly deletedReactions: Array<{ target: GitHubReactionTarget; reactionId: number }> = [];
  readonly fileContents = new Map<string, string>();
  readonly branches = new Map<string, { sha: string; protected: boolean }>();
  readonly mintedScopedTokens: Array<{
    token: string;
    options: ScopedInstallationTokenOptions;
  }> = [];
  readonly revokedTokens: string[] = [];
  manifestFetchCount = 0;
  failNextReaction = false;
  prMetadata = {
    number: 12,
    title: "Fork PR",
    body: "Please review",
    baseRef: "main",
    baseSha: "base-sha-1",
    headRef: "feature",
    headSha: "fork-sha-9",
    isFork: true,
  };

  override async getRepositoryDefaultBranch(): Promise<string> {
    return "main";
  }

  override async getBotGitIdentity(): Promise<GitIdentity> {
    return {
      name: "fly-pi-bot[bot]",
      email: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
    };
  }

  override async createScopedInstallationToken(
    options: ScopedInstallationTokenOptions,
  ): Promise<ScopedInstallationToken> {
    const token = `ghs_scoped_${this.mintedScopedTokens.length + 1}`;
    this.mintedScopedTokens.push({ token, options });
    return { token, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  }

  override async revokeInstallationToken(token: string): Promise<void> {
    this.revokedTokens.push(token);
  }

  override async getCommitSha(): Promise<string> {
    return "base-sha-1";
  }

  override async getBranchHead(
    _installationId: number,
    _owner: string,
    _repo: string,
    branch: string,
  ): Promise<{ sha: string; protected: boolean } | null> {
    return this.branches.get(branch) ?? null;
  }

  override async getFileContent(
    _installationId: number,
    _owner: string,
    _repo: string,
    filePath: string,
    ref?: string,
  ): Promise<string | null> {
    if (filePath !== MAGPIE_CONFIG_PATH) {
      this.manifestFetchCount += 1;
    }
    return this.fileContents.get(`${ref ?? "main"}:${filePath}`) ?? null;
  }

  override async getPullRequest() {
    return this.prMetadata;
  }

  override async getPullRequestDiff(): Promise<string> {
    return "diff --git a/a.ts b/a.ts\n+console.log(1)\n";
  }

  override async createComment(
    _installationId: number,
    _owner: string,
    _repo: string,
    issueNumber: number,
    body: string,
  ): Promise<number | undefined> {
    this.comments.push({ issueNumber, body });
    return this.comments.length;
  }

  override async listRecentIssueComments(
    _installationId: number,
    _owner: string,
    _repo: string,
    issueNumber: number,
    options?: { readonly limit?: number; readonly excludeCommentId?: number },
  ): Promise<IssueCommentSummary[]> {
    const limit = Math.max(1, options?.limit ?? 8);
    return this.comments
      .filter((c) => c.issueNumber === issueNumber)
      .slice(-limit)
      .map((c, idx) => ({
        id: 8000 + idx,
        author: "fly-pi-bot[bot]",
        isBot: true,
        body: c.body,
        createdAt: "2026-11-30T10:00:00Z",
      }));
  }

  override async addReaction(
    _installationId: number,
    _owner: string,
    _repo: string,
    target: GitHubReactionTarget,
    reaction: GitHubReaction,
  ): Promise<number> {
    if (this.failNextReaction) {
      this.failNextReaction = false;
      throw new Error("Simulated reaction API failure");
    }
    const id = this.reactions.length + 1;
    this.reactions.push({ target, reaction, id });
    return id;
  }

  override async deleteReaction(
    _installationId: number,
    _owner: string,
    _repo: string,
    target: GitHubReactionTarget,
    reactionId: number,
  ): Promise<void> {
    this.deletedReactions.push({ target, reactionId });
  }
}

export function makeEnv(
  tmpDir: string,
  runnerPath: string,
  pem: string,
  overrides: Partial<BotEnv> = {},
): BotEnv {
  return {
    port: 0,
    dataDir: tmpDir,
    runnerBundlePath: runnerPath,
    githubAppId: "999",
    githubAppPrivateKey: pem,
    githubWebhookSecret: "test-webhook-secret",
    spritesToken: "test-sprites-token",
    spritesBaseUrl: undefined,
    spritesGithubGatewayUrl: "https://api.sprites.dev/v1/gateway/github",
    magpieGatewayUrl: "http://magpie-gateway.flycast",
    magpieGatewayKey: "sk-magpie-key-secret",
    magpieGatewayApi: undefined,
    magpieDefaultModel: undefined,
    magpieAgentId: "pi",
    onboardingIncludeToken: true,
    syncPollTickSeconds: 30,
    botTrigger: "/pi",
    botAutoPublish: "pr",
    botAllowBots: false,
    botAllowedAssociations: ["OWNER", "MEMBER", "COLLABORATOR"],
    botAllowedUsers: [],
    debounceMs: 0,
    inFlightMode: "rerun",
    decisionEnabled: true,
    decisionModel: undefined,
    decisionApi: undefined,
    decisionTimeoutMs: 15_000,
    taskTimeoutSeconds: 30,
    idleTimeoutSeconds: 30,
    maxRuntimeSeconds: 0,
    spriteMaxRunAfterDisconnect: "24h",
    railpackRunBuild: false,
    concurrency: 2,
    jobMaxAttempts: 3,
    jobLeaseSeconds: 900,
    queueMaxPerRepo: 10,
    sessionMaxBytes: 64 * 1024 * 1024,
    maxTurns: 200,
    callbackBaseUrl: undefined,
    execMode: "sync",
    reconcileIntervalSeconds: 60,
    ...overrides,
  };
}

export async function postSignedWebhook(params: {
  readonly baseUrl: string;
  readonly secret: string;
  readonly event: string;
  readonly deliveryId: string;
  readonly body: unknown;
}): Promise<Response> {
  const bodyStr = typeof params.body === "string" ? params.body : JSON.stringify(params.body);
  const sig = `sha256=${createHmac("sha256", params.secret).update(bodyStr).digest("hex")}`;
  return await fetch(`${params.baseUrl}/webhook`, {
    method: "POST",
    headers: {
      "X-GitHub-Event": params.event,
      "X-GitHub-Delivery": params.deliveryId,
      "X-Hub-Signature-256": sig,
    },
    body: bodyStr,
  });
}
