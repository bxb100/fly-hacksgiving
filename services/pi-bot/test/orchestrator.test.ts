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
  type ScopedInstallationToken,
  type ScopedInstallationTokenOptions,
} from "../src/server/github-app.js";
import { MagpieSyncManager } from "../src/server/magpie-sync.js";
import { JobOrchestrator } from "../src/server/orchestrator.js";
import type {
  SpriteBackend,
  SpriteCheckpointInfo,
  SpriteExecOptions,
  SpriteExecOutput,
  SpriteInstance,
} from "../src/server/sprites.js";
import { createWebhookServer } from "../src/server/webhook.js";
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
    return { token };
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
    taskTimeoutSeconds: 30,
    railpackRunBuild: false,
    concurrency: 2,
    jobMaxAttempts: 3,
    jobLeaseSeconds: 900,
    queueMaxPerRepo: 10,
    sessionMaxBytes: 64 * 1024 * 1024,
    maxTurns: 200,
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

    // 3. Second /pi comment supersedes first queued job and cleans up its eyes reaction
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
    await new Promise((r) => setTimeout(r, 20));
    expect(db.getJob(json1.jobId)?.phase).toBe("superseded");
    expect(github.reactions).toHaveLength(2);
    expect(github.deletedReactions).toEqual([
      { target: { kind: "issue_comment", commentId: 301 }, reactionId: 1 },
    ]);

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
});
