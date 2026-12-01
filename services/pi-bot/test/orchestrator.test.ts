import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { ControlDb } from "../src/server/db.js";
import type { BotEnv } from "../src/server/env.js";
import {
  GitHubAppClient,
  type GitHubReaction,
  type GitHubReactionTarget,
  type IssueCommentSummary,
  type ScopedInstallationToken,
  type ScopedInstallationTokenOptions,
} from "../src/server/github-app.js";
import { MagpieSyncManager } from "../src/server/magpie-sync.js";
import { JobOrchestrator } from "../src/server/orchestrator.js";
import type {
  SpriteBackend,
  SpriteCheckpointInfo,
  SpriteDetachedSessionOptions,
  SpriteExecOptions,
  SpriteExecOutput,
  SpriteInstance,
  SpriteSessionInfo,
} from "../src/server/sprites.js";
import {
  createWebhookServer,
  waitForPendingTriage,
} from "../src/server/webhook.js";
import { MAGPIE_CONFIG_PATH } from "../src/shared/magpie-config.js";
import type {
  GitIdentity,
  MaterializePayload,
  RunnerTaskPayload,
  RunnerTaskResult,
} from "../src/shared/protocol.js";

function buildRealSqliteBuffer(userVersion: number, marker: string, existingBuf?: Buffer): Buffer {
  const tmpFile = path.join(
    os.tmpdir(),
    `pi-bot-fakesess-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
  );
  try {
    if (existingBuf) {
      // Write existing bytes synchronously using DatabaseSync? Use fs sync via require-free import?
      // Better: open in-memory? No, node:sqlite doesn't serialize buffers without file; writeSync works!
    }
    void tmpFile;
    throw new Error("unused");
  } catch {
    return Buffer.alloc(0);
  }
}
void buildRealSqliteBuffer;

async function createOrUpdateSqliteBuf(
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
      db.exec("CREATE TABLE IF NOT EXISTS turns (id INTEGER PRIMARY KEY AUTOINCREMENT, marker TEXT NOT NULL);");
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

class FakeSprite implements SpriteInstance {
  readonly name: string;
  readonly files = new Map<string, Buffer>();
  readonly checkpoints: string[] = [];
  readonly restoredCheckpoints: string[] = [];
  readonly seenMaterializePayloads: MaterializePayload[] = [];
  readonly seenPayloads: RunnerTaskPayload[] = [];
  readonly commands: Array<{ kind: "exec" | "execFile"; cmd: string; env?: Record<string, string> }> = [];
  private checkpointCounter = 0;

  constructor(name: string) {
    this.name = name;
  }

  async mkdir(): Promise<void> {}

  async writeFile(remotePath: string, data: string | Buffer): Promise<void> {
    this.files.set(remotePath, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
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

class FakeGitHubAppClient extends GitHubAppClient {
  readonly comments: Array<{ issueNumber: number; body: string }> = [];
  readonly reactions: Array<{ target: GitHubReactionTarget; reaction: GitHubReaction; id: number }> = [];
  readonly deletedReactions: Array<{ target: GitHubReactionTarget; reactionId: number }> = [];
  readonly fileContents = new Map<string, string>();
  readonly branches = new Map<string, { sha: string; protected: boolean }>();
  readonly mintedScopedTokens: Array<{ token: string; options: ScopedInstallationTokenOptions }> = [];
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

function makeEnv(tmpDir: string, runnerPath: string, pem: string, overrides: Partial<BotEnv> = {}): BotEnv {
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

describe("Webhook + ControlDb + JobOrchestrator", () => {
  it("verifies signatures, syncs Magpie library, refreshes snapshot on PR merge, continues Issue branch, persists atomic SQLite, and protects fork PRs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-orch-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem);

    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(`main:${MAGPIE_CONFIG_PATH}`, "model: claude-sonnet-4-6\n");
    github.fileContents.set(`feature:${MAGPIE_CONFIG_PATH}`, "model: evil-override\n");

    const sprite = new FakeSprite("pi-acme-app-12345678");
    const sprites: SpriteBackend = {
      ensureSprite: async () => ({ sprite, created: false }),
    };
    let toolkitInstallCount = 0;
    let currentEtag = "\"lib-v1\"";
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/v1/magpie/library")) {
        return new Response(
          JSON.stringify({
            instructions: {
              active: "default",
            },
            texts: {
              default: "Synced Magpie AGENTS instructions",
            },
            skills: [
              {
                name: "review-skill",
                files: {
                  "SKILL.md": Buffer.from("# Review Skill\nBe thorough.\n", "utf8").toString("base64"),
                },
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              ETag: currentEtag,
            },
          },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites,
      fetchImpl: mockFetch,
      toolkitInstaller: async () => {
        toolkitInstallCount += 1;
      },
      log: () => {},
    });

    const magpieSync = new MagpieSyncManager({
      env,
      db,
      github,
      orchestrator,
      fetchImpl: mockFetch,
      log: () => {},
    });

    const server = createWebhookServer({ env, db, orchestrator, github, magpieSync, log: () => {} });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const sign = (payloadStr: string) =>
      `sha256=${createHmac("sha256", env.githubWebhookSecret).update(payloadStr).digest("hex")}`;

    const issueCommentEvent = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: { name: "app", full_name: "acme/app", default_branch: "main", owner: { login: "acme" } },
      issue: {
        number: 5,
        title: "Help",
        body: "Issue body",
        user: { login: "alice", type: "User" },
      },
      comment: {
        id: 101,
        body: "/pi please inspect",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });

    const badRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-1",
        "X-Hub-Signature-256": "sha256=deadbeef",
      },
      body: issueCommentEvent,
    });
    expect(badRes.status).toBe(401);

    const okRes1 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-1",
        "X-Hub-Signature-256": sign(issueCommentEvent),
      },
      body: issueCommentEvent,
    });
    expect(okRes1.status).toBe(202);

    const dupRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-1",
        "X-Hub-Signature-256": sign(issueCommentEvent),
      },
      body: issueCommentEvent,
    });
    expect(await dupRes.json()).toMatchObject({ accepted: true, enqueued: false });

    await new Promise((r) => setTimeout(r, 200));

    expect(toolkitInstallCount).toBe(1);
    expect(sprite.checkpoints).toEqual(["v1"]);
    expect(sprite.restoredCheckpoints).toEqual(["v1"]);
    expect(sprite.seenMaterializePayloads[0]?.gitIdentity).toEqual({
      name: "fly-pi-bot[bot]",
      email: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
    });
    expect(sprite.seenPayloads[0]?.gitIdentity).toEqual({
      name: "fly-pi-bot[bot]",
      email: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
    });
    expect(sprite.files.get("/opt/pi-bot/magpie/AGENTS.md")?.toString("utf8")).toBe(
      "Synced Magpie AGENTS instructions",
    );
    expect(db.getRepoSprite("acme/app")).toMatchObject({
      baseCheckpointId: "v1",
      repoRev: "base-sha-1",
      magpieLibraryEtag: "\"lib-v1\"",
    });
    expect(github.comments[0]?.body).toContain("Answered turn 1 using claude-sonnet-4-6");
    expect(github.reactions.map((r) => r.reaction)).toEqual(["eyes", "rocket"]);
    expect(github.deletedReactions).toEqual([
      { target: { kind: "issue_comment", commentId: 101 }, reactionId: 1 },
    ]);

    const runTaskCall = sprite.commands.find((c) => c.kind === "execFile" && c.cmd.includes("run-task"));
    expect(runTaskCall?.env?.MAGPIE_GATEWAY_KEY).toBe("sk-magpie-key-secret");
    expect(runTaskCall?.env?.GITHUB_TOKEN).toBe("ghs_scoped_2");
    const materializeCall = sprite.commands.find((c) => c.kind === "exec" && c.cmd.includes("materialize"));
    expect(materializeCall?.env?.GITHUB_TOKEN).toBe("ghs_scoped_1");
    const railpackCall = sprite.commands.find((c) => c.kind === "exec" && c.cmd.includes("bootstrap-railpack"));
    expect(railpackCall?.env?.GITHUB_TOKEN).toBeUndefined();
    const prepCalls = sprite.commands.filter((c) => c.kind === "exec");
    expect(prepCalls.every((c) => c.env?.MAGPIE_GATEWAY_KEY === undefined)).toBe(true);
    expect(github.mintedScopedTokens[0]?.options.permissions).toEqual({ contents: "read", metadata: "read" });
    expect(github.mintedScopedTokens[1]?.options.permissions).toEqual({
      contents: "write",
      pull_requests: "write",
      issues: "read",
      metadata: "read",
    });
    expect(github.revokedTokens).toContain("ghs_scoped_1");
    expect(github.revokedTokens).toContain("ghs_scoped_2");

    // Simulate that turn 1 created branch `pi-bot/issue-5` at `issue-branch-sha-2`
    github.branches.set("pi-bot/issue-5", { sha: "issue-branch-sha-2", protected: false });

    const issueComment2 = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: { name: "app", full_name: "acme/app", default_branch: "main", owner: { login: "acme" } },
      issue: {
        number: 5,
        title: "Help",
        body: "Issue body",
        user: { login: "alice", type: "User" },
      },
      comment: {
        id: 102,
        body: "/pi follow up",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-2",
        "X-Hub-Signature-256": sign(issueComment2),
      },
      body: issueComment2,
    });

    await new Promise((r) => setTimeout(r, 150));

    // Reused base checkpoint v1 since repo_rev didn't change
    expect(toolkitInstallCount).toBe(1);
    expect(github.comments[1]?.body).toContain(
      "Answered turn 2 using claude-sonnet-4-6 (fork=false, targetSha=issue-branch-sha-2)",
    );
    expect(sprite.seenPayloads[1]?.allowedPublishBranch).toBe("pi-bot/issue-5");

    // Fork PR mention: must read main:.github/magpie.yaml and disallow publishing
    const forkPrComment = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: { name: "app", full_name: "acme/app", default_branch: "main", owner: { login: "acme" } },
      issue: {
        number: 12,
        title: "Fork PR",
        body: "PR body",
        user: { login: "ext", type: "User" },
        pull_request: {},
      },
      comment: {
        id: 103,
        body: "/pi review fork",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-3",
        "X-Hub-Signature-256": sign(forkPrComment),
      },
      body: forkPrComment,
    });

    await new Promise((r) => setTimeout(r, 150));

    expect(github.comments[2]?.body).toContain("Answered turn 1 using claude-sonnet-4-6 (fork=true");
    expect(sprite.seenPayloads[2]?.allowedPublishBranch).toBeNull();
    // Fork PR must receive read-only scoped token and revoke it after task
    expect(github.mintedScopedTokens[3]?.options.permissions).toEqual({
      contents: "read",
      pull_requests: "read",
      issues: "read",
      metadata: "read",
    });
    expect(github.revokedTokens).toContain(github.mintedScopedTokens[3]?.token);

    // Missing checkpoint triggers automatic re-bootstrap instead of failing
    sprite.checkpoints.length = 0;
    const issueComment4 = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: { name: "app", full_name: "acme/app", default_branch: "main", owner: { login: "acme" } },
      issue: {
        number: 5,
        title: "Help",
        body: "Issue body",
        user: { login: "alice", type: "User" },
      },
      comment: {
        id: 104,
        body: "/pi after gc",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-3b",
        "X-Hub-Signature-256": sign(issueComment4),
      },
      body: issueComment4,
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(toolkitInstallCount).toBe(2);
    expect(sprite.checkpoints).toEqual(["v2"]);

    // Merged PR into default branch enqueues refresh_snapshot and rebuilds base checkpoint + synced Magpie library
    currentEtag = "\"lib-v2\"";
    const mergedPrEvent = JSON.stringify({
      action: "closed",
      installation: { id: 1 },
      repository: { name: "app", full_name: "acme/app", default_branch: "main", owner: { login: "acme" } },
      pull_request: {
        number: 21,
        title: "Update Magpie configuration",
        body: "Sync update",
        merged: true,
        merge_commit_sha: "merged-sha-2",
        user: { login: "alice", type: "User" },
        head: { ref: "pi-bot/magpie-sync", sha: "sync-head-1" },
        base: { ref: "main", sha: "merged-sha-2" },
      },
    });
    const mergedRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "pull_request",
        "X-GitHub-Delivery": "del-4",
        "X-Hub-Signature-256": sign(mergedPrEvent),
      },
      body: mergedPrEvent,
    });
    expect(mergedRes.status).toBe(202);
    await new Promise((r) => setTimeout(r, 250));
    expect(sprite.checkpoints).toEqual(["v2", "v3"]);
    expect(db.getRepoSprite("acme/app")).toMatchObject({
      baseCheckpointId: "v3",
      repoRev: "base-sha-1",
      magpieLibraryEtag: "\"lib-v2\"",
    });

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await orchestrator.stop();
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces crash-loop limits, salvages newer Sprite sessions, supersedes stale queued jobs, and redacts errors", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-recovery-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem, { jobMaxAttempts: 2 });

    // Crash loop recovery on ControlDb boot
    const db1 = new ControlDb(tmpDir, { maxAttempts: 2 });
    const jobRes = db1.enqueueJob({
      kind: "mention",
      deliveryId: "del-crash",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 9,
      isPullRequest: false,
      title: "T",
      issueBody: "B",
      actor: "alice",
      userPrompt: "go",
      triggerItemType: "issue_comment",
      triggerCommentId: 1,
    });
    const claimed1 = db1.claimNextJob(60);
    expect(claimed1?.attempt).toBe(1);
    db1.close();

    // Restart 1: attempt 1 < maxAttempts 2 -> requeued as interrupted
    const db2 = new ControlDb(tmpDir, { maxAttempts: 2 });
    expect(db2.getJob(jobRes.id!)?.status).toBe("queued");
    const claimed2 = db2.claimNextJob(60);
    expect(claimed2?.attempt).toBe(2);
    db2.close();

    // Restart 2: attempt 2 >= maxAttempts 2 -> marked failed crash_loop
    const db3 = new ControlDb(tmpDir, { maxAttempts: 2 });
    expect(db3.getJob(jobRes.id!)?.status).toBe("failed");
    expect(db3.getJob(jobRes.id!)?.error).toContain("crash_loop");

    // Supersede older queued job for same Issue
    const q1 = db3.enqueueJob({
      kind: "mention",
      deliveryId: "del-q1",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 10,
      isPullRequest: false,
      title: "T",
      issueBody: "B",
      actor: "alice",
      userPrompt: "first",
      triggerItemType: "issue_comment",
      triggerCommentId: 10,
    });
    const q2 = db3.enqueueJob({
      kind: "mention",
      deliveryId: "del-q2",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 10,
      isPullRequest: false,
      title: "T",
      issueBody: "B",
      actor: "alice",
      userPrompt: "second",
      triggerItemType: "issue_comment",
      triggerCommentId: 11,
    });
    db3.supersedeQueuedForIssue("acme/app", 10, "del-q2");
    expect(db3.getJob(q1.id!)?.phase).toBe("superseded");
    expect(db3.getJob(q2.id!)?.status).toBe("queued");

    // Salvage newer Sprite session on retry + redact sensitive error comments
    const hostThreadDb = db3.threadDbPath("acme", "app", 10);
    const oldSession = await createOrUpdateSqliteBuf(undefined, "old", 1);
    await fs.writeFile(hostThreadDb, oldSession.buf);

    const sprite = new FakeSprite("pi-acme-app-12345678");
    const spriteCheckpoint = await sprite.createCheckpoint("init");
    const newerSession = await createOrUpdateSqliteBuf(oldSession.buf, "salvaged-turn", 5);
    sprite.files.set("/var/lib/pi-bot/session.sqlite", newerSession.buf);
    const expectedRunnerHash = createHash("sha256")
      .update("console.log('runner');")
      .digest("hex")
      .slice(0, 24);
    db3.upsertRepoSprite({
      repoFullName: "acme/app",
      spriteName: sprite.name,
      baseCheckpointId: spriteCheckpoint,
      repoRev: "base-sha-1",
      magpieLibraryEtag: "",
      runnerHash: expectedRunnerHash,
      defaultBranch: "main",
    });

    // Simulate job q2 already at attempt 1 (retry) and ensureSprite error redaction test separately
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(`main:${MAGPIE_CONFIG_PATH}`, "model: claude-sonnet-4-6\n");

    const orchestrator = new JobOrchestrator({
      env,
      db: db3,
      github,
      sprites: {
        ensureSprite: async () => ({ sprite, created: false }),
      },
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    // Force attempt=1 before claim so claim yields attempt=2 (> 1) to trigger salvage before restore
    db3.db.prepare("UPDATE jobs SET attempt = 1 WHERE id = ?").run(q2.id!);
    orchestrator.kick();
    await new Promise((r) => setTimeout(r, 150));

    // Turn count should include old + salvaged + new = 3 turns!
    expect(github.comments[0]?.body).toContain("Answered turn 3");

    // Ensure non-404 sprite error is surfaced & redacted
    db3.enqueueJob({
      kind: "mention",
      deliveryId: "del-err",
      installationId: 1,
      owner: "acme",
      repo: "other",
      repoFullName: "acme/other",
      issueNumber: 1,
      isPullRequest: false,
      title: "T",
      issueBody: "B",
      actor: "alice",
      userPrompt: "fail",
      triggerItemType: "issue_comment",
      triggerCommentId: 99,
    });

    const failingGithub = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    const failingOrch = new JobOrchestrator({
      env,
      db: db3,
      github: failingGithub,
      sprites: {
        ensureSprite: async () => {
          throw new Error("Upstream 401 Bearer sk-magpie-key-secret123 failed");
        },
      },
      log: () => {},
    });
    failingOrch.kick();
    await new Promise((r) => setTimeout(r, 120));

    expect(failingGithub.comments[0]?.body).toContain("Run ID: `del-err`");
    expect(failingGithub.comments[0]?.body).not.toContain("sk-magpie-key-secret123");

    await orchestrator.stop();
    await failingOrch.stop();
    db3.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("logs webhook rejections, ignore reasons, and accepted jobs without leaking secrets or bodies", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-whlog-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem);
    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const logs: string[] = [];
    let kicks = 0;

    const server = createWebhookServer({
      env,
      db,
      orchestrator: {
        kick: () => {
          kicks += 1;
        },
      } as unknown as JobOrchestrator,
      log: (msg) => logs.push(msg),
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const sign = (payloadStr: string) =>
      `sha256=${createHmac("sha256", env.githubWebhookSecret).update(payloadStr).digest("hex")}`;

    const baseRepo = {
      name: "app",
      full_name: "acme/app",
      default_branch: "main",
      owner: { login: "acme" },
    };

    // 1. Invalid signature -> 401
    const res1 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issues",
        "X-GitHub-Delivery": "del-sig",
        "X-Hub-Signature-256": "sha256=bad",
      },
      body: "{}",
    });
    expect(res1.status).toBe(401);

    // 2. Unsupported event/action (issues.edited) -> 200 ignored
    const editedIssueBody = JSON.stringify({
      action: "edited",
      installation: { id: 1 },
      repository: baseRepo,
      issue: {
        number: 7,
        title: "Edited",
        body: "/pi edited secret-body-should-not-log",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    const res2 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issues",
        "X-GitHub-Delivery": "del-edit",
        "X-Hub-Signature-256": sign(editedIssueBody),
      },
      body: editedIssueBody,
    });
    expect(res2.status).toBe(200);

    // 3. Trigger not matched (@pi when expected=/pi) -> 200 ignored
    const wrongTriggerBody = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: baseRepo,
      issue: { number: 7, title: "Issue", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 201,
        body: "@pi please check",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    const res3 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-trig",
        "X-Hub-Signature-256": sign(wrongTriggerBody),
      },
      body: wrongTriggerBody,
    });
    expect(res3.status).toBe(200);

    // 4. Unauthorized author (CONTRIBUTOR) -> 200 ignored
    const unauthBody = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: baseRepo,
      issue: { number: 7, title: "Issue", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 202,
        body: "/pi hello",
        user: { login: "outsider", type: "User" },
        author_association: "CONTRIBUTOR",
      },
    });
    const res4 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-auth",
        "X-Hub-Signature-256": sign(unauthBody),
      },
      body: unauthBody,
    });
    expect(res4.status).toBe(200);

    // 5. Authorized /pi comment -> 202 accepted + enqueued
    const okBody = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: baseRepo,
      issue: { number: 7, title: "Issue", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 203,
        body: "/pi fix it",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    const res5 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-ok",
        "X-Hub-Signature-256": sign(okBody),
      },
      body: okBody,
    });
    expect(res5.status).toBe(202);
    expect(kicks).toBe(1);

    expect(logs[0]).toContain("status=401 reason=invalid_signature event=issues delivery=del-sig");
    expect(logs[1]).toContain(
      "webhook ignored: event=issues.edited delivery=del-edit target=acme/app#7 reason=unsupported_event_or_action (issues.edited)",
    );
    expect(logs[2]).toContain(
      "webhook ignored: event=issue_comment.created delivery=del-trig target=acme/app#7 reason=trigger_not_matched (expected=/pi)",
    );
    expect(logs[3]).toContain(
      "webhook ignored: event=issue_comment.created delivery=del-auth target=acme/app#7 reason=unauthorized_author (user=outsider, type=User, assoc=CONTRIBUTOR)",
    );
    expect(logs[4]).toContain(
      "webhook accepted: event=issue_comment.created delivery=del-ok target=acme/app#7 actor=alice enqueued=true",
    );
    expect(logs.join("\n")).not.toContain("secret-body-should-not-log");
    expect(logs.join("\n")).not.toContain(env.githubWebhookSecret);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("adds eyes reaction immediately on webhook trigger, deduplicates redeliveries, cleans up superseded reactions, and falls back on reaction error", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-whreact-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem);
    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    let kicks = 0;

    const server = createWebhookServer({
      env,
      db,
      github,
      orchestrator: {
        kick: () => {
          kicks += 1;
        },
      } as unknown as JobOrchestrator,
      log: () => {},
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const sign = (payloadStr: string) =>
      `sha256=${createHmac("sha256", env.githubWebhookSecret).update(payloadStr).digest("hex")}`;

    const baseRepo = {
      name: "app",
      full_name: "acme/app",
      default_branch: "main",
      owner: { login: "acme" },
    };

    // 1. Trigger immediately adds eyes before orchestrator runs and persists eyesReactionId
    const body1 = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: baseRepo,
      issue: { number: 8, title: "Issue", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 301,
        body: "/pi first",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    const res1 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-r1",
        "X-Hub-Signature-256": sign(body1),
      },
      body: body1,
    });
    expect(res1.status).toBe(202);
    const json1 = (await res1.json()) as { enqueued: boolean; jobId: number };
    expect(json1.enqueued).toBe(true);
    expect(kicks).toBe(1);
    expect(github.reactions).toEqual([
      { target: { kind: "issue_comment", commentId: 301 }, reaction: "eyes", id: 1 },
    ]);
    const savedJob1 = db.getJob(json1.jobId);
    expect(savedJob1?.payload.kind === "mention" ? savedJob1.payload.eyesReactionId : undefined).toBe(1);

    // 2. Redelivery with same deliveryId does not add duplicate eyes
    const dupRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-r1",
        "X-Hub-Signature-256": sign(body1),
      },
      body: body1,
    });
    expect(dupRes.status).toBe(202);
    expect(await dupRes.json()).toMatchObject({ accepted: true, enqueued: false });
    expect(github.reactions).toHaveLength(1);

    // 3. Second /pi comment merges into the queued debounced job and preserves both eyes reactions
    const body2 = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: baseRepo,
      issue: { number: 8, title: "Issue", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 302,
        body: "/pi second",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    const res2 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-r2",
        "X-Hub-Signature-256": sign(body2),
      },
      body: body2,
    });
    expect(res2.status).toBe(202);
    const json2 = (await res2.json()) as {
      enqueued: boolean;
      merged: boolean;
      jobId: number;
    };
    expect(json2.enqueued).toBe(true);
    expect(json2.merged).toBe(true);
    expect(json2.jobId).toBe(json1.jobId);
    expect(db.getJob(json1.jobId)?.status).toBe("queued");
    expect(db.listThreadMessages("acme/app", 8, ["pending"])).toHaveLength(2);
    expect(github.reactions).toHaveLength(2);
    expect(github.deletedReactions).toEqual([]);

    // 4. Reaction API failure still enqueues job with undefined eyesReactionId
    github.failNextReaction = true;
    const body3 = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: baseRepo,
      issue: { number: 9, title: "Issue 9", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 303,
        body: "/pi fallback",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    const res3 = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "del-r3",
        "X-Hub-Signature-256": sign(body3),
      },
      body: body3,
    });
    expect(res3.status).toBe(202);
    const json3 = (await res3.json()) as { enqueued: boolean; jobId: number };
    expect(json3.enqueued).toBe(true);
    const savedJob3 = db.getJob(json3.jobId);
    expect(savedJob3?.payload.kind === "mention" ? savedJob3.payload.eyesReactionId : undefined).toBeUndefined();

    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("applies programmatic policy, repo allow_users, System One slow-path triage, and 2.5s debounce merge", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-triage-orch-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem);

    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(
      `main:${MAGPIE_CONFIG_PATH}`,
      [
        "model: claude-sonnet-4-6",
        "allow_users:",
        "  - 55501",
        "decision:",
        "  enabled: true",
        "  model: jev/system-one",
        "reply:",
        "  debounce_ms: 120",
      ].join("\n"),
    );

    const sprite = new FakeSprite("pi-acme-app-triage");
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites: { ensureSprite: async () => ({ sprite, created: false }) },
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    const triageCalls: string[] = [];
    const triageStates: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body)) as {
        state: Record<string, unknown> & { message_body: string };
      };
      triageStates.push(reqBody.state);
      const text = reqBody.state.message_body;
      triageCalls.push(text);
      const choice = text.includes("thanks")
        ? "ignore"
        : text.includes("stacktrace")
          ? "candidate"
          : "explicit_request";
      return new Response(
        JSON.stringify({
          model: "jev/system-one",
          answers: {
            is_bot_relevant: {
              type: "noul",
              noul: choice === "ignore" ? 0.05 : 0.95,
            },
            message_level: {
              type: "choice",
              choice,
              probabilities: {
                ignore: choice === "ignore" ? 0.95 : 0.02,
                candidate: choice === "candidate" ? 0.95 : 0.03,
                explicit_request: choice === "explicit_request" ? 0.95 : 0.03,
              },
              confidence: 0.95,
            },
          },
          usage: { input_tokens: 80, output_tokens: 12 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const server = createWebhookServer({
      env,
      db,
      github,
      orchestrator,
      fetchImpl: mockFetch,
      log: () => {},
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const postWebhook = async (deliveryId: string, bodyObj: unknown) => {
      const bodyStr = JSON.stringify(bodyObj);
      const sig = `sha256=${createHmac("sha256", env.githubWebhookSecret).update(bodyStr).digest("hex")}`;
      return await fetch(`${baseUrl}/webhook`, {
        method: "POST",
        headers: {
          "X-GitHub-Event": "issue_comment",
          "X-GitHub-Delivery": deliveryId,
          "X-Hub-Signature-256": sig,
        },
        body: bodyStr,
      });
    };

    const repoObj = {
      name: "app",
      full_name: "acme/app",
      default_branch: "main",
      owner: { login: "acme" },
    };

    // 1. Untriggered issue + no /pi -> ignored immediately without calling slow path
    const rUntriggered = await postWebhook("d-1", {
      action: "created",
      installation: { id: 1 },
      repository: repoObj,
      issue: { number: 20, title: "Bug", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 1,
        body: "Please look at this",
        user: { id: 55501, login: "ext", type: "User" },
        author_association: "NONE",
      },
    });
    expect(rUntriggered.status).toBe(200);
    expect(triageCalls).toHaveLength(0);

    // 2. Allowlisted numeric user ID + /pi triggers fast path and two rapid messages debounce-merge into 1 turn
    const rFast1 = await postWebhook("d-2", {
      action: "created",
      installation: { id: 1 },
      repository: repoObj,
      issue: { number: 20, title: "Bug", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 2,
        body: "/pi check part 1",
        user: { id: 55501, login: "ext", type: "User" },
        author_association: "NONE",
      },
    });
    expect(rFast1.status).toBe(202);

    const rFast2 = await postWebhook("d-3", {
      action: "created",
      installation: { id: 1 },
      repository: repoObj,
      issue: { number: 20, title: "Bug", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 3,
        body: "/pi check part 2",
        user: { id: 55501, login: "ext", type: "User" },
        author_association: "NONE",
      },
    });
    expect(rFast2.status).toBe(202);
    expect((await rFast2.json()).merged).toBe(true);

    // Wait for debounced single turn to complete
    await new Promise((r) => setTimeout(r, 350));
    expect(sprite.seenPayloads).toHaveLength(1);
    expect(sprite.seenPayloads[0]!.prompt).toContain("Requests (Merged Turn)");
    expect(sprite.seenPayloads[0]!.prompt).toContain("check part 1");
    expect(sprite.seenPayloads[0]!.prompt).toContain("check part 2");
    expect(github.reactions.filter((r) => r.reaction === "rocket")).toHaveLength(2);

    // 3. Now thread #20 is /pi-handled: slow path classifies ignore, candidate, then explicit_request
    const rIgnore = await postWebhook("d-4", {
      action: "created",
      installation: { id: 1 },
      repository: repoObj,
      issue: {
        number: 20,
        title: "Bug",
        body: "Original issue description",
        user: { login: "alice", type: "User" },
      },
      comment: {
        id: 4,
        body: "thanks!",
        user: { login: "acme", type: "User" },
        author_association: "NONE",
      },
    });
    expect(rIgnore.status).toBe(202);
    await waitForPendingTriage(server);
    expect(sprite.seenPayloads).toHaveLength(1);
    expect(triageStates[0]?.issue_body).toBe("Original issue description");
    expect(triageStates[0]?.recent_thread_comments).toHaveLength(1);

    const rCandidate = await postWebhook("d-5", {
      action: "created",
      installation: { id: 1 },
      repository: repoObj,
      issue: { number: 20, title: "Bug", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 5,
        body: "Here is the stacktrace: TypeError at line 9",
        user: { login: "acme", type: "User" },
        author_association: "NONE",
      },
    });
    expect(rCandidate.status).toBe(202);
    await waitForPendingTriage(server);
    expect(db.listThreadMessages("acme/app", 20, ["buffered"])).toHaveLength(1);
    expect(sprite.seenPayloads).toHaveLength(1);

    const rExplicit = await postWebhook("d-6", {
      action: "created",
      installation: { id: 1 },
      repository: repoObj,
      issue: { number: 20, title: "Bug", body: "", user: { login: "alice", type: "User" } },
      comment: {
        id: 6,
        body: "Can you fix the TypeError now?",
        user: { login: "acme", type: "User" },
        author_association: "NONE",
      },
    });
    expect(rExplicit.status).toBe(202);
    await waitForPendingTriage(server);

    await new Promise((r) => setTimeout(r, 350));
    expect(sprite.seenPayloads).toHaveLength(2);
    expect(sprite.seenPayloads[1]!.prompt).toContain("Buffered Thread Context (Candidate Messages)");
    expect(sprite.seenPayloads[1]!.prompt).toContain("stacktrace: TypeError at line 9");
    expect(sprite.seenPayloads[1]!.prompt).toContain("Can you fix the TypeError now?");
    expect(triageCalls).toHaveLength(3);

    await orchestrator.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("supports in-flight rerun mode and in-flight steer mode with fallback rerun", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-inflight-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem);
    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });

    // Controlled FakeSprite whose run-task pauses until test resolves releaseTurn
    let releaseTurn: (() => void) | undefined;
    let nextSteeredIds: string[] = [];
    let activeRunSignal: Promise<void> | undefined;
    let notifyRunStarted: (() => void) | undefined;

    class SlowRunSprite extends FakeSprite {
      override async execFile(
        file: string,
        args: readonly string[],
        options?: SpriteExecOptions,
      ): Promise<SpriteExecOutput> {
        if (args.includes("run-task")) {
          notifyRunStarted?.();
          if (activeRunSignal) {
            await activeRunSignal;
          }
        }
        const res = await super.execFile(file, args, options);
        if (args.includes("run-task") && nextSteeredIds.length > 0) {
          const outBuf = this.files.get("/var/lib/pi-bot/output.json");
          if (outBuf) {
            const parsed = JSON.parse(outBuf.toString("utf8")) as RunnerTaskResult;
            this.files.set(
              "/var/lib/pi-bot/output.json",
              Buffer.from(
                JSON.stringify({ ...parsed, steeredDeliveryIds: nextSteeredIds }),
                "utf8",
              ),
            );
          }
          nextSteeredIds = [];
        }
        return res;
      }
    }

    const sprite = new SlowRunSprite("pi-acme-app-inflight");
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites: { ensureSprite: async () => ({ sprite, created: false }) },
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    const baseMsg = (deliveryId: string, userPrompt: string, actor = "alice") => ({
      kind: "mention" as const,
      deliveryId,
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 30,
      isPullRequest: false,
      title: "Inflight test",
      issueBody: "Body",
      actor,
      userPrompt,
      viaTrigger: true,
      triggerItemType: "issue_comment" as const,
      triggerCommentId: 100,
    });

    // 1. Default in_flight_mode=rerun: messages arriving while running merge into a follow-up rerun
    github.fileContents.set(
      `main:${MAGPIE_CONFIG_PATH}`,
      "model: claude-sonnet-4-6\nreply:\n  debounce_ms: 0\n  in_flight_mode: rerun\n",
    );
    const run1Started = new Promise<void>((r) => {
      notifyRunStarted = r;
    });
    activeRunSignal = new Promise<void>((r) => {
      releaseTurn = r;
    });

    const d1 = await orchestrator.handleExplicitRequest(baseMsg("rerun-1", "first task"));
    expect(d1.steered).toBe(false);
    await run1Started;

    const d2 = await orchestrator.handleExplicitRequest(baseMsg("rerun-2", "during run A"));
    const d3 = await orchestrator.handleExplicitRequest(baseMsg("rerun-3", "during run B"));
    expect(d2.steered).toBe(false);
    expect(d3.merged).toBe(true);

    // Release turn 1 -> turn 2 runs with rerun-2 + rerun-3 merged
    activeRunSignal = undefined;
    releaseTurn?.();
    await new Promise((r) => setTimeout(r, 150));

    expect(sprite.seenPayloads).toHaveLength(2);
    expect(sprite.seenPayloads[1]!.prompt).toContain("during run A");
    expect(sprite.seenPayloads[1]!.prompt).toContain("during run B");

    // 2. in_flight_mode=steer with max_steers_per_turn=1:
    //    first in-flight message steers cleanly (no rerun), second exceeds limit -> follow-up rerun!
    github.fileContents.set(
      `main:${MAGPIE_CONFIG_PATH}`,
      [
        "model: claude-sonnet-4-6",
        "reply:",
        "  debounce_ms: 0",
        "  in_flight_mode: steer",
        "  steer_rules:",
        "    max_steers_per_turn: 1",
      ].join("\n"),
    );

    const run3Started = new Promise<void>((r) => {
      notifyRunStarted = r;
    });
    activeRunSignal = new Promise<void>((r) => {
      releaseTurn = r;
    });

    await orchestrator.handleExplicitRequest(baseMsg("steer-base", "base steer turn"));
    await run3Started;

    const steerHit = await orchestrator.handleExplicitRequest(
      baseMsg("steer-hit", "steer this into active turn"),
    );
    expect(steerHit.steered).toBe(true);

    const steerOverflow = await orchestrator.handleExplicitRequest(
      baseMsg("steer-overflow", "exceeds max steers so rerun"),
    );
    expect(steerOverflow.steered).toBe(false);

    const steerFiles = [...sprite.files.keys()].filter((k) => k.startsWith("/var/lib/pi-bot/steer/"));
    expect(steerFiles).toHaveLength(1);
    expect(sprite.files.get(steerFiles[0]!)!.toString("utf8")).toContain(
      "steer this into active turn",
    );

    nextSteeredIds = ["steer-hit"];
    activeRunSignal = undefined;
    releaseTurn?.();
    await new Promise((r) => setTimeout(r, 180));

    // Only steer-overflow triggered a follow-up rerun; steer-hit was marked steered
    expect(sprite.seenPayloads).toHaveLength(4);
    expect(sprite.seenPayloads[3]!.prompt).toContain("exceeds max steers so rerun");
    expect(sprite.seenPayloads[3]!.prompt).not.toContain("steer this into active turn");
    expect(db.listThreadMessages("acme/app", 30, ["steered"]).map((m) => m.deliveryId)).toEqual([
      "steer-hit",
    ]);

    await orchestrator.stop();
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("dispatches async detached Sprite sessions, survives pi-bot restarts, handles callback wakeup + idempotency + cross-restart steer, and reconciles missed/crashed sessions", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-async-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

    class AsyncFakeSprite extends FakeSprite {
      readonly detachedStarts: Array<{
        sessionId: string;
        task: RunnerTaskPayload;
        callbackToken: string | undefined;
        maxRunAfterDisconnect: string | undefined;
      }> = [];
      readonly sessions = new Map<string, SpriteSessionInfo>();
      readonly alivePids = new Set<number>();
      readonly killedSessionIds: string[] = [];
      readonly killedPids: number[] = [];
      private sessionSeq = 58;

      async exec(command: string, options?: SpriteExecOptions): Promise<SpriteExecOutput> {
        const killZeroMatch = command.match(/^kill\s+-0\s+(\d+)$/);
        if (killZeroMatch) {
          const pid = Number.parseInt(killZeroMatch[1]!, 10);
          return { exitCode: this.alivePids.has(pid) ? 0 : 1, stdout: "", stderr: "" };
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
          maxRunAfterDisconnect: options?.maxRunAfterDisconnect,
        });
        // Simulate real Fly Sprites behavior where a detached session can appear with isActive: false
        // while the runner process is alive with running.json + kill -0 <pid>.
        this.sessions.set(sessionId, {
          id: sessionId,
          command: "bash -c ... node /opt/pi-bot/runner.mjs run-task",
          isActive: false,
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

    const sprite = new AsyncFakeSprite("pi-acme-app");
    // Seed a legacy stale output.json in the Sprite before bootstrap/dispatch to verify it is purged and ignored.
    await sprite.writeFile(
      "/var/lib/pi-bot/output.json",
      JSON.stringify({ success: true, response: "STALE LEGACY RESPONSE" }),
    );
    await sprite.writeFile("/var/lib/pi-bot/session.sqlite-wal", "stale-wal");
    await sprite.writeFile("/var/lib/pi-bot/session.sqlite-shm", "stale-shm");
    const orchLogs: string[] = [];
    const sprites: SpriteBackend = {
      async ensureSprite() {
        return { sprite, created: false };
      },
    };
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(
      `main:${MAGPIE_CONFIG_PATH}`,
      [
        "model: claude-sonnet-4-6",
        "reply:",
        "  debounce_ms: 0",
        "  in_flight_mode: steer",
        "  steer_rules:",
        "    max_steers_per_turn: 2",
      ].join("\n"),
    );

    const buildEnv = (callbackBaseUrl: string) =>
      makeEnv(tmpDir, runnerPath, pem, {
        execMode: "async",
        callbackBaseUrl,
        taskTimeoutSeconds: 600,
        idleTimeoutSeconds: 600,
        jobLeaseSeconds: 900,
      });

    // 1. Start instance A, enqueue two jobs on the same repo (job1 + job2)
    let dbA = new ControlDb(tmpDir, { maxAttempts: 3 });
    let orchA = new JobOrchestrator({
      env: buildEnv("http://127.0.0.1:8080"),
      db: dbA,
      github,
      sprites,
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: (m) => orchLogs.push(m),
    });

    const req1 = await orchA.handleExplicitRequest({
      kind: "mention",
      deliveryId: "async-del-1",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 50,
      isPullRequest: false,
      title: "Async issue 1",
      issueBody: "First",
      actor: "alice",
      userPrompt: "Do async work 1",
      viaTrigger: true,
      triggerItemType: "issue_comment",
      triggerCommentId: 500,
      eyesReactionId: 901,
    });
    const req2 = await orchA.handleExplicitRequest({
      kind: "mention",
      deliveryId: "async-del-2",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 51,
      isPullRequest: false,
      title: "Async issue 2",
      issueBody: "Second",
      actor: "alice",
      userPrompt: "Do async work 2",
      viaTrigger: true,
      triggerItemType: "issue_comment",
      triggerCommentId: 501,
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(sprite.detachedStarts).toHaveLength(1);
    const start1 = sprite.detachedStarts[0]!;
    expect(start1.task.callback).toEqual({
      url: "http://127.0.0.1:8080/internal/task-complete",
      tokenRefreshUrl: "http://127.0.0.1:8080/internal/refresh-github-token",
      tokenPermissionRequestUrl:
        "http://127.0.0.1:8080/internal/request-github-token-permissions",
      jobId: req1.jobId,
      attempt: 1,
    });
    expect(start1.task.timeoutSeconds).toBe(600);
    expect(start1.task.idleTimeoutSeconds).toBe(600);
    expect(start1.task.maxRuntimeSeconds).toBe(0);
    expect(start1.task.githubTokenExpiresAt).toBeTruthy();
    expect(start1.callbackToken).toMatch(/^[0-9a-f]{64}$/);
    expect(start1.maxRunAfterDisconnect).toBe(buildEnv("http://127.0.0.1:8080").spriteMaxRunAfterDisconnect);
    expect(sprite.files.has("/var/lib/pi-bot/session.sqlite-wal")).toBe(false);
    expect(sprite.files.has("/var/lib/pi-bot/session.sqlite-shm")).toBe(false);

    const job1BeforeStop = dbA.getJob(req1.jobId!);
    expect(job1BeforeStop?.status).toBe("running");
    expect(job1BeforeStop?.phase).toBe("dispatched");
    expect(job1BeforeStop?.remoteSessionId).toBe(start1.sessionId);

    // 2. Simulate Fly Machine autostop: stop orchA and close DB
    await orchA.stop();
    dbA.close();

    // 3. Simulate Fly Machine cold wake on new instance B
    const dbB = new ControlDb(tmpDir, { maxAttempts: 3 });
    const job1AfterRestart = dbB.getJob(req1.jobId!);
    expect(job1AfterRestart?.status).toBe("running");
    expect(job1AfterRestart?.phase).toBe("dispatched");
    expect(job1AfterRestart?.remoteSessionId).toBe(start1.sessionId);

    const orchB = new JobOrchestrator({
      env: buildEnv("http://127.0.0.1:8080"),
      db: dbB,
      github,
      sprites,
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: (m) => orchLogs.push(m),
    });
    const webhookServerB = createWebhookServer({
      env: buildEnv("http://127.0.0.1:8080"),
      db: dbB,
      github,
      orchestrator: orchB,
      log: () => {},
    });
    await new Promise<void>((resolve) => webhookServerB.listen(0, "127.0.0.1", resolve));
    const addr = webhookServerB.address() as { port: number };
    const baseUrlB = `http://127.0.0.1:${addr.port}`;

    // Calling kick() on startup must NOT schedule job2 while job1 is remotely dispatched!
    orchB.kick();
    await new Promise((r) => setTimeout(r, 60));
    expect(sprite.detachedStarts).toHaveLength(1);
    expect(dbB.getJob(req2.jobId!)?.status).toBe("queued");
    // Stale legacy output.json must have been deleted on dispatch, and even if restored from a dirty checkpoint
    // with missing identity fields, reconcileDispatchedJobs() must NOT treat it as job1's result while job1 is alive!
    expect(sprite.files.has("/var/lib/pi-bot/output.json")).toBe(false);
    await sprite.writeFile(
      "/var/lib/pi-bot/output.json",
      JSON.stringify({ success: true, response: "STALE LEGACY RESPONSE" }),
    );
    await orchB.reconcileDispatchedJobs();
    expect(dbB.getJob(req1.jobId!)?.status).toBe("running");
    expect(dbB.getJob(req1.jobId!)?.phase).toBe("dispatched");
    expect(github.comments).toHaveLength(0);
    sprite.files.delete("/var/lib/pi-bot/output.json");

    // 3b. On-demand GitHub token refresh across a control-plane restart.
    const refreshUrl = `${baseUrlB}/internal/refresh-github-token`;
    const badRefresh = await fetch(refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({
        jobId: req1.jobId,
        attempt: 1,
        deliveryId: "async-del-1",
      }),
    });
    expect(badRefresh.status).toBe(401);

    const leaseBeforeRefresh = dbB.getJob(req1.jobId!)!.leaseExpiresAt!;
    await new Promise((r) => setTimeout(r, 5));
    const okRefresh = await fetch(refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: req1.jobId,
        attempt: 1,
        deliveryId: "async-del-1",
      }),
    });
    expect(okRefresh.status).toBe(200);
    const refreshed = (await okRefresh.json()) as { ok: boolean; token: string; expiresAt?: string };
    expect(refreshed.ok).toBe(true);
    expect(refreshed.token).toMatch(/^ghs_scoped_\d+$/);
    expect(refreshed.expiresAt).toBeTruthy();
    expect(github.mintedScopedTokens.at(-1)?.options.permissions.contents).toBe("write");
    const leaseAfterRefresh = dbB.getJob(req1.jobId!)!.leaseExpiresAt!;
    expect(Date.parse(leaseAfterRefresh)).toBeGreaterThan(Date.parse(leaseBeforeRefresh));

    // Rapid repeat refresh within the cooldown window must be rate-limited (429).
    const throttledRefresh = await fetch(refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: req1.jobId,
        attempt: 1,
        deliveryId: "async-del-1",
      }),
    });
    expect(throttledRefresh.status).toBe(429);

    // 4. Cross-restart in-flight steer while job1 is running on the Sprite
    const steerBody = JSON.stringify({
      action: "created",
      installation: { id: 1 },
      repository: { name: "app", full_name: "acme/app", owner: { login: "acme" } },
      issue: { number: 50, title: "Async issue 1", body: "First", user: { login: "alice" } },
      comment: {
        id: 502,
        body: "/pi also check unit tests",
        user: { login: "alice" },
        author_association: "OWNER",
      },
    });
    const steerSig = `sha256=${createHmac("sha256", buildEnv(baseUrlB).githubWebhookSecret).update(steerBody).digest("hex")}`;
    const steerResp = await fetch(`${baseUrlB}/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "issue_comment",
        "X-GitHub-Delivery": "async-steer-1",
        "X-Hub-Signature-256": steerSig,
      },
      body: steerBody,
    });
    expect(steerResp.status).toBe(202);
    const steerJson = (await steerResp.json()) as { steered?: boolean; jobId?: number };
    expect(steerJson.steered).toBe(true);
    expect(steerJson.jobId).toBe(req1.jobId);
    expect(sprite.files.has("/var/lib/pi-bot/steer/0001-async-steer-1.json")).toBe(true);

    // 5. Simulate Sprite completion: unauthorized callback -> 401; valid callback -> 200 + advances job2
    const sessUpdated = await createOrUpdateSqliteBuf(undefined, "async-turn-1", 3);
    await sprite.writeFile("/var/lib/pi-bot/session.sqlite", sessUpdated.buf);
    await sprite.writeFile(
      "/var/lib/pi-bot/output.json",
      JSON.stringify({
        success: true,
        response: "Completed remotely across pi-bot restart",
        jobId: req1.jobId,
        attempt: 1,
        deliveryId: "async-del-1",
        steeredDeliveryIds: ["async-steer-1"],
      }),
    );
    sprite.sessions.set(start1.sessionId, {
      ...sprite.sessions.get(start1.sessionId)!,
      isActive: false,
    });

    const threadDb1 = dbB.threadDbPath("acme", "app", 50);
    await fs.writeFile(`${threadDb1}-wal`, "stale-wal");
    await fs.writeFile(`${threadDb1}-shm`, "stale-shm");

    const badCb = await fetch(`${baseUrlB}/internal/task-complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({
        jobId: req1.jobId,
        attempt: 1,
        deliveryId: "async-del-1",
        exitCode: 0,
      }),
    });
    expect(badCb.status).toBe(401);

    const okCb = await fetch(`${baseUrlB}/internal/task-complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: req1.jobId,
        attempt: 1,
        deliveryId: "async-del-1",
        exitCode: 0,
      }),
    });
    expect(okCb.status).toBe(200);
    expect(await okCb.json()).toEqual({ ok: true, status: "finalized", outcome: "done" });
    await expect(fs.stat(`${threadDb1}-wal`)).rejects.toThrow();
    await expect(fs.stat(`${threadDb1}-shm`)).rejects.toThrow();

    // Duplicate callback retry must be idempotent without posting a second GitHub comment
    const dupCb = await fetch(`${baseUrlB}/internal/task-complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: req1.jobId,
        attempt: 1,
        deliveryId: "async-del-1",
        exitCode: 0,
      }),
    });
    expect(dupCb.status).toBe(200);
    expect(await dupCb.json()).toEqual({ ok: true, status: "already_finalized", outcome: "done" });

    expect(github.revokedTokens).toContain(refreshed.token);
    const lateRefresh = await fetch(refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: req1.jobId,
        attempt: 1,
        deliveryId: "async-del-1",
      }),
    });
    expect(lateRefresh.status).toBe(409);

    expect(github.comments).toEqual([
      { issueNumber: 50, body: "Completed remotely across pi-bot restart" },
    ]);
    expect(github.deletedReactions).toContainEqual({
      target: { kind: "issue_comment", commentId: 500 },
      reactionId: 901,
    });
    expect(github.reactions.some((r) => r.reaction === "rocket")).toBe(true);
    expect(dbB.getJob(req1.jobId!)?.status).toBe("done");
    expect(dbB.getThread("acme/app", 50)?.sessionRevision).toBe(3);

    // Queued job2 should now have been automatically dispatched!
    await new Promise((r) => setTimeout(r, 100));
    expect(sprite.detachedStarts).toHaveLength(2);
    const start2 = sprite.detachedStarts[1]!;
    expect(dbB.getJob(req2.jobId!)?.phase).toBe("dispatched");

    // 6. Test reconciler: missed callback when session/process exited with matching output.json
    const sess2 = await createOrUpdateSqliteBuf(undefined, "async-turn-2", 4);
    await sprite.writeFile("/var/lib/pi-bot/session.sqlite", sess2.buf);
    await sprite.writeFile(
      "/var/lib/pi-bot/output.json",
      JSON.stringify({
        success: true,
        response: "Reconciled missed callback",
        jobId: req2.jobId,
        attempt: 1,
        deliveryId: "async-del-2",
      }),
    );
    sprite.alivePids.clear();
    sprite.files.delete("/var/lib/pi-bot/running.json");
    sprite.sessions.set(start2.sessionId, {
      ...sprite.sessions.get(start2.sessionId)!,
      isActive: false,
    });

    await orchB.reconcileDispatchedJobs();
    expect(dbB.getJob(req2.jobId!)?.status).toBe("done");
    expect(github.comments.some((c) => c.issueNumber === 51 && c.body === "Reconciled missed callback")).toBe(
      true,
    );

    // 7. Test reconciler: fresh progress renews an expired lease; stale progress is killed and retried.
    const req3 = await orchB.handleExplicitRequest({
      kind: "mention",
      deliveryId: "async-del-3",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 52,
      isPullRequest: false,
      title: "Runaway issue",
      issueBody: "Third",
      actor: "alice",
      userPrompt: "Timeout me",
      viaTrigger: true,
      triggerItemType: "issue_comment",
      triggerCommentId: 503,
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(sprite.detachedStarts).toHaveLength(3);
    const start3 = sprite.detachedStarts[2]!;
    // Force lease expiration in SQLite while remote process is still alive
    dbB.db
      .prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), req3.jobId!);

    await orchB.reconcileDispatchedJobs();
    expect(sprite.killedSessionIds).not.toContain(start3.sessionId);
    const renewedJob = dbB.getJob(req3.jobId!)!;
    expect(Date.parse(renewedJob.leaseExpiresAt!)).toBeGreaterThan(Date.now());

    // Now make the runner heartbeat stale beyond the idle timeout + reconciliation grace
    // while the Sprites session still reports isActive: true, verifying both killSession and kill -TERM <pid>.
    sprite.sessions.set(start3.sessionId, {
      ...sprite.sessions.get(start3.sessionId)!,
      isActive: true,
    });
    const staleProgressAt = new Date(
      Date.now() - (buildEnv(baseUrlB).idleTimeoutSeconds + 180 + 60) * 1000,
    ).toISOString();
    await sprite.writeFile(
      "/var/lib/pi-bot/running.json",
      JSON.stringify({
        jobId: req3.jobId,
        attempt: 1,
        deliveryId: "async-del-3",
        pid: 10_000 + Number(start3.sessionId),
        startedAt: staleProgressAt,
        lastProgressAt: staleProgressAt,
      }),
    );
    dbB.db
      .prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), req3.jobId!);

    await orchB.reconcileDispatchedJobs();
    expect(sprite.killedSessionIds).toContain(start3.sessionId);
    expect(sprite.killedPids).toContain(10_000 + Number(start3.sessionId));
    // It should have been retried (attempt 2 dispatched)
    await new Promise((r) => setTimeout(r, 80));
    expect(dbB.getJob(req3.jobId!)?.attempt).toBe(2);

    // 8. Test reconciler: dead PID past startup grace window without matching output.json -> logs redacted runner.log tail & requeues
    const req3Job2 = dbB.getJob(req3.jobId!)!;
    dbB.updateJobDispatchMeta(req3.jobId!, {
      ...req3Job2.dispatchMeta!,
      startedAtMs: Date.now() - 40_000,
    });
    sprite.alivePids.clear();
    sprite.files.delete("/var/lib/pi-bot/running.json");
    await sprite.writeFile(
      "/var/lib/pi-bot/runner.log",
      "Fatal crash Bearer sk-magpie-key-leakcheck exit",
    );
    await orchB.reconcileDispatchedJobs();
    const crashReconcileLog = orchLogs.find((l) => l.includes("session_exited_without_output"));
    expect(crashReconcileLog).toBeDefined();
    expect(crashReconcileLog).toContain("[REDACTED]");
    expect(crashReconcileLog).not.toContain("leakcheck");
    await new Promise((r) => setTimeout(r, 80));
    expect(dbB.getJob(req3.jobId!)?.attempt).toBe(3);

    await orchB.stop();
    await new Promise<void>((resolve) => webhookServerB.close(() => resolve()));
    dbB.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("prefers defaultBranch reply policy over stale non-fork PR branch magpie.yaml while preserving PR model", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-orch-default-reply-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('stub runner');\n", "utf8");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

    class SteerAsyncSprite extends FakeSprite {
      private sessionSeq = 0;

      async exec(command: string, options?: SpriteExecOptions): Promise<SpriteExecOutput> {
        if (/^kill\s+-0\s+\d+$/.test(command)) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return await super.exec(command, options);
      }

      async startDetachedSession(): Promise<{ readonly sessionId: string }> {
        this.sessionSeq += 1;
        const sessionId = String(this.sessionSeq);
        const taskRaw = this.files.get("/var/lib/pi-bot/task.json")?.toString("utf8");
        const task = JSON.parse(taskRaw ?? "{}") as RunnerTaskPayload;
        this.seenPayloads.push(task);
        if (task.callback && task.runningStatePath) {
          this.files.set(
            task.runningStatePath,
            Buffer.from(
              JSON.stringify({
                jobId: task.callback.jobId,
                attempt: task.callback.attempt,
                deliveryId: task.deliveryId,
                pid: 20_000 + this.sessionSeq,
                startedAt: new Date().toISOString(),
              }),
              "utf8",
            ),
          );
        }
        return { sessionId };
      }

      async listSessions(): Promise<readonly SpriteSessionInfo[]> {
        return [{ id: "1", command: "node /opt/pi-bot/runner.mjs", isActive: true }];
      }
    }

    const sprite = new SteerAsyncSprite("pi-acme-app");
    const sprites: SpriteBackend = {
      async ensureSprite() {
        return { sprite, created: false };
      },
    };
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.prMetadata = {
      number: 13,
      title: "Feature PR",
      body: "Work on PR",
      baseRef: "main",
      baseSha: "base-sha-1",
      headRef: "pi-bot/issue-12",
      headSha: "head-sha-13",
      isFork: false,
    };
    github.fileContents.set(
      `main:${MAGPIE_CONFIG_PATH}`,
      [
        "model: main-model",
        "reply:",
        "  debounce_ms: 0",
        "  in_flight_mode: steer",
        "  steer_rules:",
        "    explicit_trigger_only: false",
        "    max_steers_per_turn: 3",
      ].join("\n"),
    );
    github.fileContents.set(
      `pi-bot/issue-12:${MAGPIE_CONFIG_PATH}`,
      [
        "model: custom-pr-model",
        "reply:",
        "  in_flight_mode: rerun",
      ].join("\n"),
    );

    const env = makeEnv(tmpDir, runnerPath, pem, {
      execMode: "async",
      callbackBaseUrl: "http://127.0.0.1:8080",
      inFlightMode: "rerun",
    });
    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites,
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    const first = await orchestrator.handleExplicitRequest({
      kind: "mention",
      deliveryId: "pr-reply-del-1",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 13,
      isPullRequest: true,
      title: "Feature PR",
      issueBody: "Work on PR",
      actor: "alice",
      userPrompt: "Start stage 1",
      viaTrigger: true,
      triggerItemType: "issue_comment",
      triggerCommentId: 700,
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(sprite.seenPayloads).toHaveLength(1);
    expect(sprite.seenPayloads[0]?.gateway.modelId).toBe("custom-pr-model");
    expect(sprite.seenPayloads[0]?.steerInboxDir).toBe("/var/lib/pi-bot/steer");
    expect(db.getJob(first.jobId!)?.dispatchMeta?.inFlightMode).toBe("steer");

    const followup = await orchestrator.handleExplicitRequest({
      kind: "mention",
      deliveryId: "pr-reply-del-2",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 13,
      isPullRequest: true,
      title: "Feature PR",
      issueBody: "Work on PR",
      actor: "alice",
      userPrompt: "Follow up without /pi",
      viaTrigger: false,
      triggerItemType: "issue_comment",
      triggerCommentId: 701,
    });

    expect(followup).toEqual({
      enqueued: true,
      merged: false,
      steered: true,
      jobId: first.jobId,
    });

    await orchestrator.stop();
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("mints read-only scoped tokens for refresh requests on read-only dispatched jobs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-refresh-readonly-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem, {
      execMode: "async",
      callbackBaseUrl: "http://127.0.0.1:8080",
    });
    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    const sprite = new FakeSprite("pi-acme-app");
    const sprites: SpriteBackend = {
      async ensureSprite() {
        return { sprite, created: false };
      },
    };
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites,
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    const queued = db.upsertOrMergeMentionJob(
      {
        kind: "mention",
        deliveryId: "readonly-refresh-del-1",
        installationId: 1,
        owner: "acme",
        repo: "app",
        repoFullName: "acme/app",
        issueNumber: 77,
        isPullRequest: true,
        title: "Fork PR",
        issueBody: "Read only",
        actor: "alice",
        userPrompt: "Inspect only",
        viaTrigger: true,
        triggerItemType: "issue_comment",
        triggerCommentId: 900,
      },
      { debounceMs: 0 },
    );
    const claimed = db.claimNextJob(env.jobLeaseSeconds);
    expect(claimed?.id).toBe(queued.id);
    const callbackToken = "callback-readonly-token";
    db.markJobDispatched(claimed!.id, {
      remoteSessionId: "session-readonly-1",
      callbackTokenHash: createHash("sha256").update(callbackToken).digest("hex"),
      dispatchMeta: {
        spriteName: sprite.name,
        allowedPublishBranch: null,
        inFlightMode: "rerun",
        debounceMs: 0,
        actors: ["alice"],
        steersInjected: 0,
        startedAtMs: Date.now(),
        isReadOnlyTask: true,
      },
      leaseSeconds: 900,
    });

    const refreshed = await orchestrator.handleRefreshGithubToken(
      {
        jobId: claimed!.id,
        attempt: claimed!.attempt,
        deliveryId: "readonly-refresh-del-1",
      },
      callbackToken,
    );
    expect(refreshed.ok).toBe(true);
    expect(github.mintedScopedTokens.at(-1)?.options.permissions.contents).toBe("read");
    expect(github.mintedScopedTokens.at(-1)?.options.permissions.pull_requests).toBe("read");

    await orchestrator.stop();
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("handles GitHub token permission escalation via programmatic approval, decision model fallback, refresh preservation, and task-scoped revocation", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-perm-esc-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

    class AsyncPermSprite extends FakeSprite {
      private sessionSeq = 0;
      readonly detachedStarts: Array<{
        sessionId: string;
        task: RunnerTaskPayload;
        callbackToken: string;
        githubToken: string;
        maxRunAfterDisconnect?: string;
      }> = [];

      async exec(command: string, options?: SpriteExecOptions): Promise<SpriteExecOutput> {
        if (/^kill\s+-0\s+\d+$/.test(command)) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return await super.exec(command, options);
      }

      async startDetachedSession(
        _command: string,
        _args: readonly string[],
        options?: SpriteStartDetachedOptions,
      ): Promise<{ readonly sessionId: string }> {
        this.sessionSeq += 1;
        const sessionId = String(this.sessionSeq);
        const taskRaw = this.files.get("/var/lib/pi-bot/task.json")?.toString("utf8");
        const task = JSON.parse(taskRaw ?? "{}") as RunnerTaskPayload;
        this.seenPayloads.push(task);
        this.detachedStarts.push({
          sessionId,
          task,
          callbackToken: options?.env?.PI_BOT_CALLBACK_TOKEN ?? "",
          githubToken: options?.env?.GITHUB_TOKEN ?? "",
          maxRunAfterDisconnect: options?.maxRunAfterDisconnect,
        });
        if (task.callback && task.runningStatePath) {
          this.files.set(
            task.runningStatePath,
            Buffer.from(
              JSON.stringify({
                jobId: task.callback.jobId,
                attempt: task.callback.attempt,
                deliveryId: task.deliveryId,
                pid: 30_000 + this.sessionSeq,
                startedAt: new Date().toISOString(),
              }),
              "utf8",
            ),
          );
        }
        return { sessionId };
      }

      async listSessions(): Promise<readonly SpriteSessionInfo[]> {
        return this.detachedStarts.map((s) => ({
          id: s.sessionId,
          command: "node /opt/pi-bot/runner.mjs",
          isActive: true,
        }));
      }
    }

    const sprite = new AsyncPermSprite("pi-acme-app-perm");
    const sprites: SpriteBackend = {
      async ensureSprite() {
        return { sprite, created: false };
      },
    };
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(
      `main:${MAGPIE_CONFIG_PATH}`,
      [
        "model: claude-sonnet-4-6",
        "decision:",
        "  enabled: true",
        "  api: system-one",
        "  model: jev/system-one",
        "reply:",
        "  debounce_ms: 0",
        "  in_flight_mode: steer",
      ].join("\n"),
    );

    const decisionCalls: Array<Record<string, unknown>> = [];
    let nextDecisionChoice: "allow" | "deny" = "deny";
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/systemone")) {
        const body = JSON.parse(String(init?.body)) as {
          state: Record<string, unknown>;
          questions: Record<string, unknown>;
        };
        decisionCalls.push(body);
        if ("has_clear_user_authorization" in body.questions) {
          return new Response(
            JSON.stringify({
              model: "jev/system-one",
              answers: {
                has_clear_user_authorization: {
                  type: "noul",
                  noul: nextDecisionChoice === "allow" ? 0.94 : 0.2,
                },
                permission_decision: {
                  type: "choice",
                  choice: nextDecisionChoice,
                  probabilities: {
                    allow: nextDecisionChoice === "allow" ? 0.92 : 0.1,
                    deny: nextDecisionChoice === "allow" ? 0.08 : 0.9,
                  },
                  confidence: 0.9,
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      return new Response("Not Found", { status: 404 });
    };

    const env = makeEnv(tmpDir, runnerPath, pem, {
      execMode: "async",
      callbackBaseUrl: "http://127.0.0.1:8080",
      inFlightMode: "steer",
    });
    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites,
      fetchImpl: mockFetch,
      toolkitInstaller: async () => {},
      tokenRefreshMinIntervalMs: 0,
      permissionRequestMinIntervalMs: 0,
      log: () => {},
    });
    const server = createWebhookServer({
      env,
      db,
      github,
      orchestrator,
      fetchImpl: mockFetch,
      log: () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const postWebhook = async (deliveryId: string, bodyObj: unknown) => {
      const bodyStr = JSON.stringify(bodyObj);
      const sig = `sha256=${createHmac("sha256", env.githubWebhookSecret).update(bodyStr).digest("hex")}`;
      return await fetch(`${baseUrl}/webhook`, {
        method: "POST",
        headers: {
          "X-GitHub-Event": "issue_comment",
          "X-GitHub-Delivery": deliveryId,
          "X-Hub-Signature-256": sig,
        },
        body: bodyStr,
      });
    };

    // 1. Start job #1 without explicit authorization -> baseline permissions have issues: read
    const rStart = await postWebhook("perm-del-1", {
      action: "created",
      installation: { id: 1 },
      repository: {
        name: "app",
        full_name: "acme/app",
        default_branch: "main",
        owner: { login: "acme" },
      },
      issue: { number: 88, title: "Issue #88", body: "Need triage", user: { login: "alice" } },
      comment: {
        id: 8801,
        body: "/pi check this issue",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    expect(rStart.status).toBe(202);
    await new Promise((r) => setTimeout(r, 80));
    expect(sprite.detachedStarts).toHaveLength(1);
    const start1 = sprite.detachedStarts[0]!;
    expect(start1.task.githubTokenPermissions).toEqual({
      contents: "write",
      pull_requests: "write",
      issues: "read",
      metadata: "read",
    });

    const permUrl = `${baseUrl}/internal/request-github-token-permissions`;
    // Unauthorized bearer token -> 401
    const unauthResp = await fetch(permUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({
        jobId: start1.task.callback!.jobId,
        attempt: 1,
        deliveryId: "perm-del-1",
        permissions: { issues: "write" },
        reason: "Add bug label",
      }),
    });
    expect(unauthResp.status).toBe(401);

    // 2. No programmatic approval + decision model says deny -> denied fail-closed
    nextDecisionChoice = "deny";
    const denyResp = await fetch(permUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: start1.task.callback!.jobId,
        attempt: 1,
        deliveryId: "perm-del-1",
        permissions: { issues: "write" },
        reason: "Add bug label",
      }),
    });
    expect(denyResp.status).toBe(200);
    const denyJson = (await denyResp.json()) as { approved: boolean; hint?: string };
    expect(denyJson.approved).toBe(false);
    expect(denyJson.hint).toContain("agree to appeal");
    expect(decisionCalls).toHaveLength(1);

    // 3. Decision model says allow -> approved via decision_model
    nextDecisionChoice = "allow";
    const allowModelResp = await fetch(permUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: start1.task.callback!.jobId,
        attempt: 1,
        deliveryId: "perm-del-1",
        permissions: { issues: "write" },
        reason: "Add bug label requested by user",
      }),
    });
    expect(allowModelResp.status).toBe(200);
    const allowModelJson = (await allowModelResp.json()) as {
      approved: boolean;
      via?: string;
      token?: string;
      permissions?: Record<string, string>;
    };
    expect(allowModelJson.approved).toBe(true);
    expect(allowModelJson.via).toBe("decision_model");
    expect(allowModelJson.token).toMatch(/^ghs_scoped_/);
    expect(allowModelJson.permissions).toEqual({
      contents: "write",
      pull_requests: "write",
      issues: "write",
      metadata: "read",
    });
    expect(decisionCalls).toHaveLength(2);

    // 4. Subsequent request for already-granted issues: write returns already_granted without calling decision model
    const alreadyResp = await fetch(permUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: start1.task.callback!.jobId,
        attempt: 1,
        deliveryId: "perm-del-1",
        permissions: { issues: "write" },
        reason: "Add another label",
      }),
    });
    const alreadyJson = (await alreadyResp.json()) as { approved: boolean; via?: string };
    expect(alreadyJson.approved).toBe(true);
    expect(alreadyJson.via).toBe("already_granted");
    expect(decisionCalls).toHaveLength(2);

    // 5. Mid-task refresh preserves elevated issues: write
    const refreshResp = await fetch(`${baseUrl}/internal/refresh-github-token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: start1.task.callback!.jobId,
        attempt: 1,
        deliveryId: "perm-del-1",
      }),
    });
    expect(refreshResp.status).toBe(200);
    expect(github.mintedScopedTokens.at(-1)?.options.permissions.issues).toBe("write");

    // 6. User posts "授权" (without /pi) on this handled thread -> fast-path steers in-flight and programmatic approval skips decision model
    const rChineseApproval = await postWebhook("perm-del-2", {
      action: "created",
      installation: { id: 1 },
      repository: {
        name: "app",
        full_name: "acme/app",
        default_branch: "main",
        owner: { login: "acme" },
      },
      issue: { number: 88, title: "Issue #88", body: "Need triage", user: { login: "alice" } },
      comment: {
        id: 8802,
        body: "授权：允许更新 actions 和 issues",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    expect(rChineseApproval.status).toBe(202);
    const chineseJson = (await rChineseApproval.json()) as {
      steered?: boolean;
      permissionApprovalFastPath?: boolean;
    };
    expect(chineseJson.permissionApprovalFastPath).toBe(true);
    expect(chineseJson.steered).toBe(true);

    const progResp = await fetch(permUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: start1.task.callback!.jobId,
        attempt: 1,
        deliveryId: "perm-del-1",
        permissions: { actions: "write" },
        reason: "Rerun workflow",
      }),
    });
    const progJson = (await progResp.json()) as {
      approved: boolean;
      via?: string;
      permissions?: Record<string, string>;
    };
    expect(progJson.approved).toBe(true);
    expect(progJson.via).toBe("programmatic");
    expect(progJson.permissions?.actions).toBe("write");
    expect(progJson.permissions?.issues).toBe("write");
    // Decision model was NOT called for programmatic approval
    expect(decisionCalls).toHaveLength(2);

    // 7. Complete job #1 -> all minted tokens revoked; next job starts back at baseline issues: read
    await sprite.writeFile(
      "/var/lib/pi-bot/output.json",
      JSON.stringify({
        success: true,
        response: "Done with job 1",
        jobId: start1.task.callback!.jobId,
        attempt: 1,
        deliveryId: "perm-del-1",
      }),
    );
    const completeResp = await fetch(`${baseUrl}/internal/task-complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${start1.callbackToken}`,
      },
      body: JSON.stringify({
        jobId: start1.task.callback!.jobId,
        attempt: 1,
        deliveryId: "perm-del-1",
        exitCode: 0,
      }),
    });
    expect(completeResp.status).toBe(200);
    expect(github.revokedTokens.length).toBeGreaterThanOrEqual(4);

    // Start job #2 with programmatic `agree to appeal` in initial prompt -> starts at baseline until requested, then programmatic approves
    const rJob2 = await postWebhook("perm-del-3", {
      action: "created",
      installation: { id: 1 },
      repository: {
        name: "app",
        full_name: "acme/app",
        default_branch: "main",
        owner: { login: "acme" },
      },
      issue: { number: 88, title: "Issue #88", body: "Need triage", user: { login: "alice" } },
      comment: {
        id: 8803,
        body: "/pi please close issue, agree to appeal",
        user: { login: "alice", type: "User" },
        author_association: "OWNER",
      },
    });
    expect(rJob2.status).toBe(202);
    await new Promise((r) => setTimeout(r, 80));
    expect(sprite.detachedStarts).toHaveLength(2);
    const start2 = sprite.detachedStarts[1]!;
    expect(start2.task.githubTokenPermissions).toEqual({
      contents: "write",
      pull_requests: "write",
      issues: "read",
      metadata: "read",
    });

    await orchestrator.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
