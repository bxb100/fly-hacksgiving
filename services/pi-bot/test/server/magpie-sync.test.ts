import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ControlDb } from "../../src/server/db.js";
import type { BotEnv } from "../../src/server/env.js";
import { warmMagpieGateway } from "../../src/server/gateway-warm.js";
import { GitHubAppClient } from "../../src/server/github-app.js";
import {
  MAGPIE_SYNC_BRANCH,
  MagpieSyncManager,
  ONBOARDING_BRANCH,
  RECHECK_BOX_UNCHECKED,
  RECHECK_MARKER,
} from "../../src/server/magpie-sync.js";
import type { JobOrchestrator } from "../../src/server/orchestrator.js";
import { MAGPIE_CONFIG_PATH, parseMagpieYaml } from "../../src/server/magpie-config.js";

class MockGitHubForSync extends GitHubAppClient {
  readonly files = new Map<string, string>();
  readonly openedPrs: Array<{ head: string; base: string; title: string; body: string; number: number }> = [];
  readonly comments: Array<{ issueNumber: number; body: string; id: number }> = [];
  private nextPrNumber = 1;
  private nextCommentId = 500;

  override async getCommitSha(): Promise<string> {
    return "sha-main-1";
  }

  override async getFileContent(
    _installationId: number,
    _owner: string,
    _repo: string,
    filePath: string,
    ref?: string,
  ): Promise<string | null> {
    return this.files.get(`${ref ?? "main"}:${filePath}`) ?? null;
  }

  override async upsertBranchFile(
    _installationId: number,
    _owner: string,
    _repo: string,
    options: {
      readonly branchName: string;
      readonly filePath: string;
      readonly content: string;
    },
  ): Promise<void> {
    this.files.set(`${options.branchName}:${options.filePath}`, options.content);
  }

  override async openOrUpdatePullRequest(
    _installationId: number,
    _owner: string,
    _repo: string,
    options: {
      readonly head: string;
      readonly base: string;
      readonly title: string;
      readonly body: string;
    },
  ): Promise<{ number: number; url: string; created: boolean }> {
    const existing = this.openedPrs.find((p) => p.head === options.head);
    if (existing) {
      existing.title = options.title;
      existing.body = options.body;
      return {
        number: existing.number,
        url: `https://github.com/acme/app/pull/${existing.number}`,
        created: false,
      };
    }
    const number = this.nextPrNumber++;
    this.openedPrs.push({ ...options, number });
    return {
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      created: true,
    };
  }

  override async createComment(
    _installationId: number,
    _owner: string,
    _repo: string,
    issueNumber: number,
    body: string,
  ): Promise<number> {
    const id = this.nextCommentId++;
    this.comments.push({ issueNumber, body, id });
    return id;
  }

  override async updateComment(
    _installationId: number,
    _owner: string,
    _repo: string,
    commentId: number,
    body: string,
  ): Promise<void> {
    const found = this.comments.find((c) => c.id === commentId);
    if (found) found.body = body;
  }
}

describe("MagpieSyncManager (Renovate-style onboarding & drift PRs)", () => {
  let magpieServer: http.Server;
  let magpieUrl = "";
  let currentEtag = '"lib-v1"';
  let currentSkills = [{ name: "alpha", files: { "SKILL.md": Buffer.from("# Alpha").toString("base64") } }];
  let currentMcpTools = [{ name: "search", description: "Search docs" }];

  beforeAll(async () => {
    magpieServer = http.createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer sk-magpie-key-sync") {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }

      if (req.method === "GET" && req.url === "/v1/magpie/agent-models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ agents: { pi: { model: "group/smart" } } }));
        return;
      }

      if (req.method === "GET" && req.url === "/v1/magpie/library") {
        if (req.headers["if-none-match"] === currentEtag) {
          res.writeHead(304, { ETag: currentEtag });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json", ETag: currentEtag });
        res.end(
          JSON.stringify({
            instructions: { active: "set-1" },
            texts: { "set-1": "Follow repo conventions." },
            skills: currentSkills,
          }),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/mcp/magpie/hub") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: currentMcpTools } }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => magpieServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = magpieServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock magpie");
    magpieUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => magpieServer.close(() => resolve()));
  });

  it("handles onboarding PR -> close opt-out -> checkbox recheck -> merge -> drift Sync PR -> merge refresh", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-sync-"));
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

    const env: BotEnv = {
      port: 0,
      dataDir: tmpDir,
      runnerBundlePath: path.join(tmpDir, "runner.mjs"),
      githubAppId: "999",
      githubAppPrivateKey: pem,
      githubWebhookSecret: "secret",
      spritesToken: "sprites",
      spritesBaseUrl: undefined,
      spritesGithubGatewayUrl: "https://api.sprites.dev/v1/gateway/github",
      magpieGatewayUrl: magpieUrl,
      magpieGatewayKey: "sk-magpie-key-sync",
      magpieGatewayApi: undefined,
      magpieDefaultModel: undefined,
      magpieAgentId: "pi",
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
      rtkEnabled: true,
      concurrency: 1,
      jobMaxAttempts: 3,
      jobLeaseSeconds: 900,
      queueMaxPerRepo: 10,
      sessionMaxBytes: 64 * 1024 * 1024,
      maxTurns: 200,
      callbackBaseUrl: undefined,
      execMode: "sync",
      reconcileIntervalSeconds: 60,
    };

    const db = new ControlDb(tmpDir);
    const github = new MockGitHubForSync({ appId: "999", privateKeyPem: pem });
    let kicks = 0;
    const orchestrator = {
      kick: () => {
        kicks += 1;
      },
    } as unknown as JobOrchestrator;

    const syncMgr = new MagpieSyncManager({ env, db, github, orchestrator, log: () => {} });

    // 1. Push to new repo without .github/magpie.yaml opens Configure Magpie PR
    const push1 = await syncMgr.handleDefaultBranchPush({
      installationId: 1,
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
    });
    expect(push1.action).toBe("onboarded");
    expect(push1.prNumber).toBe(1);
    const onboardedYaml = github.files.get(`${ONBOARDING_BRANCH}:${MAGPIE_CONFIG_PATH}`)!;
    expect(onboardedYaml).not.toContain("gateway:");
    expect(onboardedYaml).not.toContain("sk-magpie-key-sync");
    const onboardedCfg = parseMagpieYaml(onboardedYaml);
    expect(onboardedCfg.model).toBe("group/smart");
    expect(onboardedCfg.api).toBe("openai-completions");
    expect(onboardedCfg.sync.intervalMinutes).toBe(3);
    expect(onboardedCfg.sync.libraryEtag).toBe('"lib-v1"');
    expect(onboardedCfg.sync.skills).toEqual(["alpha"]);
    expect(github.openedPrs[0]?.body).toContain("override via `api`");
    expect(github.openedPrs[0]?.body).not.toContain("gateway.api");
    expect(github.openedPrs[0]?.body).not.toContain("Gateway URL");

    // 2. Closing onboarding PR without merge marks ignored + posts checkbox comment
    const closeRes = await syncMgr.handlePullRequestClosed({
      installationId: 1,
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
      prNumber: 1,
      headRef: ONBOARDING_BRANCH,
      baseRef: "main",
      merged: false,
      mergeCommitSha: "",
    });
    expect(closeRes.action).toBe("ignored");
    expect(db.getRepoOnboarding("acme/app")?.status).toBe("ignored");
    expect(github.comments[0]?.body).toContain(RECHECK_MARKER);
    expect(github.comments[0]?.body).toContain(RECHECK_BOX_UNCHECKED);

    // Subsequent pushes do NOT reopen while ignored
    const pushIgnored = await syncMgr.handleDefaultBranchPush({
      installationId: 1,
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
    });
    expect(pushIgnored.action).toBe("ignored");

    // 3. Ticking checkbox re-enables onboarding and opens PR
    const checkedBody = github.comments[0]!.body.replace("- [ ]", "- [x]");
    const recheckRes = await syncMgr.handleRecheckCommentEdited({
      installationId: 1,
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
      commentId: github.comments[0]!.id,
      commentBody: checkedBody,
      actor: "alice",
      actorType: "User",
      actorAssociation: "OWNER",
    });
    expect(recheckRes.action).toBe("rechecked");
    expect(db.getRepoOnboarding("acme/app")?.status).toBe("open");
    expect(github.comments[0]!.body).toContain("- [ ] <!-- pi-bot:recheck -->");

    // 4. Merging onboarding PR activates repo & enqueues refresh_snapshot
    const customOnboardedYaml = onboardedYaml + [
      "allow_users:",
      "  - 778899",
      "decision:",
      "  enabled: true",
      "  api: system-one",
      "  model: jev/system-one",
      "reply:",
      "  debounce_ms: 2500",
      "  in_flight_mode: steer",
      "",
    ].join("\n");
    github.files.set(`main:${MAGPIE_CONFIG_PATH}`, customOnboardedYaml);
    const mergeRes = await syncMgr.handlePullRequestClosed({
      installationId: 1,
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
      prNumber: 1,
      headRef: ONBOARDING_BRANCH,
      baseRef: "main",
      merged: true,
      mergeCommitSha: "merge-sha-111",
    });
    expect(mergeRes.action).toBe("refresh_enqueued");
    expect(db.getRepoOnboarding("acme/app")?.status).toBe("active");
    expect(kicks).toBe(1);

    // 5. Periodic check when ETag unchanged -> 304 no drift
    const noDrift = await syncMgr.checkRepoDrift(db.getRepoOnboarding("acme/app")!);
    expect(noDrift.drifted).toBe(false);

    // 6. Magpie Library & MCP Hub change -> opens Sync PR on pi-bot/magpie-sync
    currentEtag = '"lib-v2"';
    currentSkills = [
      { name: "alpha", files: { "SKILL.md": Buffer.from("# Alpha").toString("base64") } },
      { name: "beta", files: { "SKILL.md": Buffer.from("# Beta").toString("base64") } },
    ];
    currentMcpTools = [
      { name: "search", description: "Search docs" },
      { name: "fetch_issue", description: "Fetch issue" },
    ];

    const drift = await syncMgr.checkRepoDrift(db.getRepoOnboarding("acme/app")!);
    expect(drift.drifted).toBe(true);
    expect(drift.prNumber).toBe(2);
    const syncYaml = github.files.get(`${MAGPIE_SYNC_BRANCH}:${MAGPIE_CONFIG_PATH}`)!;
    expect(syncYaml).not.toContain("gateway:");
    expect(syncYaml).not.toContain("sk-magpie-key-sync");
    const syncCfg = parseMagpieYaml(syncYaml);
    expect(syncCfg.api).toBe("openai-completions");
    expect(syncCfg.sync.libraryEtag).toBe('"lib-v2"');
    expect(syncCfg.sync.skills).toEqual(["alpha", "beta"]);
    expect(syncCfg.allowUsers).toEqual(["778899"]);
    expect(syncCfg.decision).toEqual({
      enabled: true,
      api: "system-one",
      model: "jev/system-one",
    });
    expect(syncCfg.reply).toEqual({ debounceMs: 2500, inFlightMode: "steer" });

    // 7. Merging Sync PR enqueues another refresh_snapshot to update Fly Sprite base checkpoint
    github.files.set(`main:${MAGPIE_CONFIG_PATH}`, syncYaml);
    const syncMerge = await syncMgr.handlePullRequestClosed({
      installationId: 1,
      owner: "acme",
      repo: "app",
      defaultBranch: "main",
      prNumber: 2,
      headRef: MAGPIE_SYNC_BRANCH,
      baseRef: "main",
      merged: true,
      mergeCommitSha: "merge-sha-222",
    });
    expect(syncMerge.action).toBe("refresh_enqueued");
    expect(kicks).toBe(2);
    expect(db.getRepoOnboarding("acme/app")?.syncPrNumber).toBeNull();

    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});

describe("magpie gateway warm-up", () => {
  it("probes /v1/models, cancels response bodies without buffering, and treats HTTP < 500 as ready", async () => {
    const urls: string[] = [];
    let bodyCanceled = false;
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("Unauthorized"));
        },
        cancel() {
          bodyCanceled = true;
        },
      });
      return new Response(stream, { status: 401 });
    };

    const r1 = await warmMagpieGateway("http://magpie-gateway.flycast/v1", {
      fetchImpl,
      timeoutMs: 500,
    });
    const r2 = await warmMagpieGateway("http://magpie-gateway.flycast", {
      fetchImpl,
      timeoutMs: 500,
    });
    const r3 = await warmMagpieGateway("https://proxy.example.com/llm/v1/", {
      fetchImpl,
      timeoutMs: 500,
    });
    const r4 = await warmMagpieGateway("http://magpie-gateway.flycast/v1beta", {
      fetchImpl,
      timeoutMs: 500,
    });

    expect(r1).toMatchObject({ ok: true, attempts: 1, status: 401 });
    expect(r2).toMatchObject({ ok: true, attempts: 1, status: 401 });
    expect(r3).toMatchObject({ ok: true, attempts: 1, status: 401 });
    expect(r4).toMatchObject({ ok: true, attempts: 1, status: 401 });
    expect(urls).toEqual([
      "http://magpie-gateway.flycast/v1/models",
      "http://magpie-gateway.flycast/v1/models",
      "https://proxy.example.com/llm/v1/models",
      "http://magpie-gateway.flycast/v1/models",
    ]);
    expect(bodyCanceled).toBe(true);
  });

  it("retries proxy startup responses until the gateway responds", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return calls === 1
        ? new Response("starting", { status: 503 })
        : new Response("ok", { status: 200 });
    };

    const result = await warmMagpieGateway("http://magpie-gateway.flycast", {
      fetchImpl,
      retryDelayMs: 1,
      attemptTimeoutMs: 50,
      timeoutMs: 1_000,
    });

    expect(result).toMatchObject({ ok: true, attempts: 2, status: 200 });
  });

  it("returns a failure after the warm-up deadline", async () => {
    const fetchImpl: typeof fetch = async () => new Response("starting", { status: 503 });

    const result = await warmMagpieGateway("http://magpie-gateway.flycast", {
      fetchImpl,
      retryDelayMs: 5,
      attemptTimeoutMs: 10,
      timeoutMs: 80,
    });

    expect(result.ok).toBe(false);
    expect(result.attempts).toBeGreaterThan(0);
    expect(result.status).toBe(503);
    expect(result.error).toBe("HTTP 503");
  });

  it("rejects invalid or non-HTTP gateway URLs without making a request", async () => {
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      return new Response("ok", { status: 200 });
    };

    const invalid = await warmMagpieGateway("not a url", { fetchImpl });
    expect(invalid.ok).toBe(false);
    expect(invalid.attempts).toBe(0);
    expect(invalid.error).toContain("invalid gateway URL");

    const ftp = await warmMagpieGateway("ftp://magpie-gateway.flycast", { fetchImpl });
    expect(ftp.ok).toBe(false);
    expect(ftp.attempts).toBe(0);
    expect(ftp.error).toContain("unsupported protocol");

    expect(called).toBe(false);
  });

  it("stops promptly when the caller AbortSignal aborts during retry sleep", async () => {
    const controller = new AbortController();
    const fetchImpl: typeof fetch = async () => {
      setTimeout(() => controller.abort(), 10);
      return new Response("starting", { status: 503 });
    };

    const startedAt = Date.now();
    const result = await warmMagpieGateway("http://magpie-gateway.flycast", {
      fetchImpl,
      retryDelayMs: 5_000,
      timeoutMs: 10_000,
      signal: controller.signal,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("aborted");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});
