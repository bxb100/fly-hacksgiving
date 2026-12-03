import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { ControlDb } from "../../src/server/db.js";
import { MAGPIE_CONFIG_PATH } from "../../src/server/magpie-config.js";
import { JobOrchestrator } from "../../src/server/orchestrator.js";
import type { SpriteBackend, SpriteExecOptions, SpriteExecOutput } from "../../src/server/sprites.js";
import { createWebhookServer, waitForPendingTriage } from "../../src/server/webhook.js";
import type { RunnerTaskResult } from "../../src/shared/protocol.js";
import {
  AsyncFakeSprite,
  createOrUpdateSqliteBuf,
  FakeGitHubAppClient,
  FakeSprite,
  makeEnv,
  postSignedWebhook,
} from "../helpers/orchestrator-harness.js";

describe("JobOrchestrator routing, debounce, and in-flight steering", () => {
  it("applies programmatic policy, repo allow_users, System One slow-path triage, and 2.5s debounce merge", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-triage-orch-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem);

    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(`main:${MAGPIE_CONFIG_PATH}`, "model: claude-sonnet-4-6\n");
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

    const repoObj = {
      name: "app",
      full_name: "acme/app",
      default_branch: "main",
      owner: { login: "acme" },
    };

    const postComment = (deliveryId: string, body: unknown) =>
      postSignedWebhook({
        baseUrl,
        secret: env.githubWebhookSecret,
        event: "issue_comment",
        deliveryId,
        body,
      });

    // 1. Untriggered issue + no /pi -> ignored immediately without calling slow path
    const rUntriggered = await postComment("d-1", {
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
    const rFast1 = await postComment("d-2", {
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

    const rFast2 = await postComment("d-3", {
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

    await new Promise((r) => setTimeout(r, 350));
    expect(sprite.seenPayloads).toHaveLength(1);
    expect(sprite.seenPayloads[0]!.prompt).toContain("Requests (Merged Turn)");
    expect(sprite.seenPayloads[0]!.prompt).toContain("check part 1");
    expect(sprite.seenPayloads[0]!.prompt).toContain("check part 2");
    expect(github.reactions.filter((r) => r.reaction === "rocket")).toHaveLength(2);

    // 3. Now thread #20 is /pi-handled: slow path classifies ignore, candidate, then explicit_request
    const rIgnore = await postComment("d-4", {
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

    const rCandidate = await postComment("d-5", {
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

    const rExplicit = await postComment("d-6", {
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
    expect(sprite.seenPayloads[1]!.prompt).toContain(
      "Buffered Thread Context (Candidate Messages)",
    );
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
    github.fileContents.set(`main:${MAGPIE_CONFIG_PATH}`, "model: claude-sonnet-4-6\n");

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

    activeRunSignal = undefined;
    releaseTurn?.();
    await new Promise((r) => setTimeout(r, 150));

    expect(sprite.seenPayloads).toHaveLength(2);
    expect(sprite.seenPayloads[1]!.prompt).toContain("during run A");
    expect(sprite.seenPayloads[1]!.prompt).toContain("during run B");

    // 2. in_flight_mode=steer with max_steers_per_turn=1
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

    const steerFiles = [...sprite.files.keys()].filter((k) =>
      k.startsWith("/var/lib/pi-bot/steer/"),
    );
    expect(steerFiles).toHaveLength(1);
    expect(sprite.files.get(steerFiles[0]!)!.toString("utf8")).toContain(
      "steer this into active turn",
    );

    nextSteeredIds = ["steer-hit"];
    activeRunSignal = undefined;
    releaseTurn?.();
    await new Promise((r) => setTimeout(r, 180));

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

  it("prefers defaultBranch reply policy over stale non-fork PR branch magpie.yaml while preserving PR model", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-orch-default-reply-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('stub runner');\n", "utf8");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

    const sprite = new AsyncFakeSprite("pi-acme-app", {
      initialIsActive: true,
      killZeroAlwaysOk: true,
    });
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
      ["model: custom-pr-model", "reply:", "  in_flight_mode: rerun"].join("\n"),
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
});

describe("JobOrchestrator session reset (/pi reset)", () => {
  it("resets host and sprite sessions for authorized users and ignores unauthorized reset requests", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-reset-idle-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem);

    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(`main:${MAGPIE_CONFIG_PATH}`, "model: claude-sonnet-4-6\n");
    const sprite = new FakeSprite("pi-acme-app-reset");
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites: { ensureSprite: async () => ({ sprite, created: false }) },
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    const hostDbPath = db.threadDbPath("acme", "app", 22);
    const { buf } = await createOrUpdateSqliteBuf(undefined, "poisoned-turn", 5);
    await fs.writeFile(hostDbPath, buf);
    await fs.writeFile(`${hostDbPath}-wal`, Buffer.from("wal"));
    await fs.writeFile(`${hostDbPath}-shm`, Buffer.from("shm"));
    db.upsertThread({ repoFullName: "acme/app", issueNumber: 22, sessionRevision: 5, sessionBytes: buf.byteLength });
    db.upsertRepoSprite({
      repoFullName: "acme/app",
      spriteName: sprite.name,
      baseCheckpointId: "v1",
      repoRev: "base-sha-1",
      magpieLibraryEtag: "etag-1",
      runnerHash: "hash",
      defaultBranch: "main",
    });
    db.insertThreadMessage({
      payload: {
        kind: "mention",
        deliveryId: "cand-22-1",
        installationId: 1,
        owner: "acme",
        repo: "app",
        repoFullName: "acme/app",
        issueNumber: 22,
        isPullRequest: false,
        title: "Issue 22",
        issueBody: "body",
        actor: "alice",
        userPrompt: "buffered note",
        viaTrigger: false,
        triggerItemType: "issue_comment",
        triggerCommentId: 100,
      },
      rawBody: "buffered note",
      level: "candidate",
      status: "buffered",
    });
    await sprite.writeFile("/var/lib/pi-bot/session.sqlite", buf);
    await sprite.writeFile("/var/lib/pi-bot/session.sqlite-wal", Buffer.from("wal"));

    const server = createWebhookServer({ env, db, github, orchestrator, log: () => {} });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const makeCommentBody = (
        commentId: number,
        login: string,
        assoc: string,
        text: string,
      ) => ({
        action: "created",
        installation: { id: 1 },
        repository: {
          name: "app",
          full_name: "acme/app",
          default_branch: "main",
          owner: { login: "acme" },
        },
        issue: { number: 22, title: "Issue 22", body: "body", user: { login: "alice" } },
        comment: {
          id: commentId,
          body: text,
          user: { login, type: "User" },
          author_association: assoc,
        },
      });

      const unauthResp = await postSignedWebhook({
        baseUrl,
        secret: env.githubWebhookSecret,
        event: "issue_comment",
        deliveryId: "del-reset-unauth",
        body: makeCommentBody(101, "outsider", "CONTRIBUTOR", "/pi reset"),
      });
      expect(unauthResp.status).toBe(200);
      expect(await unauthResp.json()).toEqual({ ignored: true });
      expect(db.getThread("acme/app", 22)).toBeDefined();
      await expect(fs.access(hostDbPath)).resolves.toBeUndefined();

      const resetResp = await postSignedWebhook({
        baseUrl,
        secret: env.githubWebhookSecret,
        event: "issue_comment",
        deliveryId: "del-reset-auth",
        body: makeCommentBody(102, "alice", "OWNER", "/pi reset"),
      });
      expect(resetResp.status).toBe(200);
      const resetJson = (await resetResp.json()) as Record<string, unknown>;
      expect(resetJson).toMatchObject({
        accepted: true,
        reset: true,
        hadSessionFile: true,
        hadThreadRecord: true,
        cancelledJobIds: [],
        consumedMessages: 1,
        clearedSpriteSession: true,
      });

      expect(db.getThread("acme/app", 22)).toBeUndefined();
      expect(db.listThreadMessages("acme/app", 22, ["buffered"])).toHaveLength(0);
      await expect(fs.access(hostDbPath)).rejects.toThrow();
      await expect(fs.access(`${hostDbPath}-wal`)).rejects.toThrow();
      await expect(fs.access(`${hostDbPath}-shm`)).rejects.toThrow();
      expect(await sprite.readFile("/var/lib/pi-bot/session.sqlite")).toBeNull();
      expect(await sprite.readFile("/var/lib/pi-bot/session.sqlite-wal")).toBeNull();

      expect(github.comments).toHaveLength(1);
      expect(github.comments[0]?.body).toContain("### pi-bot session reset");
      expect(github.reactions.some((r) => r.reaction === "rocket")).toBe(true);

      // Redelivery with the same deliveryId is deduplicated.
      const redeliveryResp = await postSignedWebhook({
        baseUrl,
        secret: env.githubWebhookSecret,
        event: "issue_comment",
        deliveryId: "del-reset-auth",
        body: makeCommentBody(102, "alice", "OWNER", "/pi reset"),
      });
      expect(redeliveryResp.status).toBe(202);
      expect(await redeliveryResp.json()).toEqual({ accepted: true, enqueued: false });
      expect(github.comments).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await orchestrator.stop();
      db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("cancels an in-flight job on the same issue without resurrecting its session, and preserves shared sprite when another issue runs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-reset-inflight-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem, { concurrency: 2 });

    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(`main:${MAGPIE_CONFIG_PATH}`, "model: claude-sonnet-4-6\n");

    let releaseIssue22Exec!: () => void;
    const issue22Started = new Promise<void>((resolve) => {
      releaseIssue22Exec = resolve;
    });
    let resolveExec22!: () => void;

    class SlowResetFakeSprite extends FakeSprite {
      override async execFile(
        file: string,
        args: readonly string[],
        options?: SpriteExecOptions,
      ): Promise<SpriteExecOutput> {
        if (args.includes("run-task")) {
          const taskRaw = this.files.get("/var/lib/pi-bot/task.json")?.toString("utf8");
          const task = taskRaw ? (JSON.parse(taskRaw) as { issueNumber?: number }) : undefined;
          if (task?.issueNumber === 22) {
            const { buf } = await createOrUpdateSqliteBuf(undefined, "stale-in-flight", 9);
            this.files.set("/var/lib/pi-bot/session.sqlite", buf);
            releaseIssue22Exec();
            await new Promise<void>((resolve) => {
              resolveExec22 = resolve;
              options?.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            throw new Error("Aborted by reset");
          }
        }
        return await super.execFile(file, args, options);
      }
    }

    const sprite = new SlowResetFakeSprite("pi-acme-app-slow");
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites: { ensureSprite: async () => ({ sprite, created: false }) },
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    const dispatched22 = await orchestrator.handleExplicitRequest({
      kind: "mention",
      deliveryId: "del-22-slow",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 22,
      isPullRequest: false,
      title: "Issue 22",
      issueBody: "body",
      actor: "alice",
      userPrompt: "work on 22",
      viaTrigger: true,
      triggerItemType: "issue_comment",
      triggerCommentId: 200,
    });

    await issue22Started;

    const resetResult = await orchestrator.resetThreadSession({
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 22,
      actor: "alice",
      deliveryId: "del-reset-22-live",
      installationId: 1,
      reactionTarget: { kind: "issue_comment", commentId: 201 },
    });
    resolveExec22?.();
    await new Promise((r) => setTimeout(r, 80));

    expect(resetResult.cancelledJobIds).toEqual([dispatched22.jobId!]);
    expect(resetResult.clearedSpriteSession).toBe(true);
    expect(db.getJob(dispatched22.jobId!)?.status).toBe("failed");
    expect(db.getThread("acme/app", 22)).toBeUndefined();
    const hostDb22 = db.threadDbPath("acme", "app", 22);
    await expect(fs.access(hostDb22)).rejects.toThrow();
    expect(await sprite.readFile("/var/lib/pi-bot/session.sqlite")).toBeNull();
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]?.body).toContain("### pi-bot session reset");

    // Verify resetting issue 23 while issue 24 is running leaves the shared Sprite session intact.
    const { buf: buf23 } = await createOrUpdateSqliteBuf(undefined, "issue-23", 2);
    const hostDb23 = db.threadDbPath("acme", "app", 23);
    await fs.writeFile(hostDb23, buf23);
    db.upsertThread({ repoFullName: "acme/app", issueNumber: 23, sessionRevision: 2, sessionBytes: buf23.byteLength });

    const { buf: buf24 } = await createOrUpdateSqliteBuf(undefined, "issue-24-active", 3);
    await sprite.writeFile("/var/lib/pi-bot/session.sqlite", buf24);
    const running24 = db.enqueueJob({
      kind: "mention",
      deliveryId: "del-24-running",
      installationId: 1,
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 24,
      isPullRequest: false,
      title: "Issue 24",
      issueBody: "body",
      actor: "alice",
      userPrompt: "work on 24",
      viaTrigger: true,
      triggerItemType: "issue_comment",
      triggerCommentId: 202,
    });
    const claimed24 = db.claimNextJob(900);
    expect(claimed24?.id).toBe(running24.id);
    db.markJobDispatched(running24.id, {
      remoteSessionId: "sess-24",
      callbackTokenHash: "hash-24",
      leaseSeconds: 900,
      dispatchMeta: {
        startedAtMs: Date.now(),
        inFlightMode: "steer",
        actors: ["alice"],
        steersInjected: 0,
        allowedPublishBranch: null,
        debounceMs: 0,
      },
    });

    const reset23 = await orchestrator.resetThreadSession({
      owner: "acme",
      repo: "app",
      repoFullName: "acme/app",
      issueNumber: 23,
      actor: "alice",
      deliveryId: "del-reset-23",
    });

    expect(reset23.hadSessionFile).toBe(true);
    expect(reset23.hadThreadRecord).toBe(true);
    expect(reset23.clearedSpriteSession).toBe(false);
    await expect(fs.access(hostDb23)).rejects.toThrow();
    expect(await sprite.readFile("/var/lib/pi-bot/session.sqlite")).not.toBeNull();

    await orchestrator.stop();
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});

describe("JobOrchestrator failed-run session quarantine", () => {
  it("preserves healthy host session on sync failure/throw, prunes archives to 3, and clears sprite session", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-quarantine-sync-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = makeEnv(tmpDir, runnerPath, pem, { concurrency: 1 });

    const db = new ControlDb(tmpDir, { maxAttempts: env.jobMaxAttempts });
    const github = new FakeGitHubAppClient({ appId: "999", privateKeyPem: pem });
    github.fileContents.set(`main:${MAGPIE_CONFIG_PATH}`, "model: claude-sonnet-4-6\n");

    let nextMode: "fail_output" | "throw_exec" | "succeed" = "fail_output";
    let failCount = 0;

    class QuarantineFakeSprite extends FakeSprite {
      override async execFile(
        file: string,
        args: readonly string[],
        options?: SpriteExecOptions,
      ): Promise<SpriteExecOutput> {
        if (!args.includes("run-task")) {
          return await super.execFile(file, args, options);
        }
        const taskRaw = this.files.get("/var/lib/pi-bot/task.json")?.toString("utf8");
        const task = JSON.parse(taskRaw ?? "{}") as {
          requestId?: string;
          deliveryId?: string;
          callback?: { jobId?: number; attempt?: number };
        };
        this.seenPayloads.push(task as never);

        const prior = this.files.get("/var/lib/pi-bot/session.sqlite");
        if (nextMode === "succeed") {
          const updated = await createOrUpdateSqliteBuf(prior, `ok-${task.requestId}`);
          this.files.set("/var/lib/pi-bot/session.sqlite", updated.buf);
          const out: RunnerTaskResult = {
            success: true,
            response: `Recovered turn ${updated.turnCount}`,
            syncMethod: "none",
          };
          this.files.set("/var/lib/pi-bot/output.json", Buffer.from(JSON.stringify(out), "utf8"));
          return { exitCode: 0, stdout: "", stderr: "" };
        }

        failCount += 1;
        const poisoned = await createOrUpdateSqliteBuf(prior, `poison-${failCount}`, 10 + failCount);
        this.files.set("/var/lib/pi-bot/session.sqlite", poisoned.buf);

        if (nextMode === "throw_exec") {
          throw new Error(`Simulated exec throw ${failCount}`);
        }

        const failOut: RunnerTaskResult = {
          success: false,
          response: `Simulated model loop ${failCount}`,
          error: `Runaway tool call loop ${failCount}`,
          syncMethod: "none",
        };
        this.files.set("/var/lib/pi-bot/output.json", Buffer.from(JSON.stringify(failOut), "utf8"));
        return { exitCode: 0, stdout: "", stderr: "" };
      }
    }

    const sprite = new QuarantineFakeSprite("pi-acme-app-quarantine");
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites: { ensureSprite: async () => ({ sprite, created: false }) },
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    const hostDbPath = db.threadDbPath("acme", "app", 30);
    const healthy = await createOrUpdateSqliteBuf(undefined, "healthy-base", 2);
    await fs.writeFile(hostDbPath, healthy.buf);
    db.upsertThread({
      repoFullName: "acme/app",
      issueNumber: 30,
      sessionRevision: 2,
      sessionBytes: healthy.buf.byteLength,
    });

    const runIssue30 = async (deliveryId: string, prompt: string): Promise<number> => {
      const res = await orchestrator.handleExplicitRequest({
        kind: "mention",
        deliveryId,
        installationId: 1,
        owner: "acme",
        repo: "app",
        repoFullName: "acme/app",
        issueNumber: 30,
        isPullRequest: false,
        title: "Issue 30",
        issueBody: "body",
        actor: "alice",
        userPrompt: prompt,
        viaTrigger: true,
        triggerItemType: "issue_comment",
        triggerCommentId: 300,
      });
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const job = db.getJob(res.jobId!);
        if (job && (job.status === "done" || job.status === "failed")) {
          return res.jobId!;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for job ${res.jobId}`);
    };

    try {
      // 4 failed runs (mix of failure output and thrown execFile) -> main host DB must stay at rev 2, max 3 archives kept.
      nextMode = "fail_output";
      const j1 = await runIssue30("del-q-1", "attempt 1");
      const j2 = await runIssue30("del-q-2", "attempt 2");
      nextMode = "throw_exec";
      const j3 = await runIssue30("del-q-3", "attempt 3");
      const j4 = await runIssue30("del-q-4", "attempt 4");

      expect(db.getThread("acme/app", 30)?.sessionRevision).toBe(2);
      const currentHostBuf = await fs.readFile(hostDbPath);
      expect(currentHostBuf.equals(healthy.buf)).toBe(true);
      expect(await sprite.readFile("/var/lib/pi-bot/session.sqlite")).toBeNull();

      const files = await fs.readdir(path.dirname(hostDbPath));
      const archives = files.filter((f) => f.startsWith(`${path.basename(hostDbPath)}.failed.job-`));
      expect(archives).toHaveLength(3);
      expect(archives).not.toContain(`${path.basename(hostDbPath)}.failed.job-${j1}.sqlite`);
      expect(archives).toContain(`${path.basename(hostDbPath)}.failed.job-${j2}.sqlite`);
      expect(archives).toContain(`${path.basename(hostDbPath)}.failed.job-${j3}.sqlite`);
      expect(archives).toContain(`${path.basename(hostDbPath)}.failed.job-${j4}.sqlite`);

      // Next successful turn resumes cleanly from healthy rev 2 -> rev 3 (2 turns total, not poisoned rev 10+).
      nextMode = "succeed";
      await runIssue30("del-q-5", "succeed now");
      expect(db.getThread("acme/app", 30)?.sessionRevision).toBe(3);
      expect(github.comments.at(-1)?.body).toContain("Recovered turn 2");
    } finally {
      await orchestrator.stop();
      db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("quarantines failed async dispatched runs during callback finalization without overwriting host session", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-quarantine-async-"));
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
    github.fileContents.set(`main:${MAGPIE_CONFIG_PATH}`, "model: claude-sonnet-4-6\n");
    const sprite = new AsyncFakeSprite("pi-acme-app-q-async");
    const orchestrator = new JobOrchestrator({
      env,
      db,
      github,
      sprites: { ensureSprite: async () => ({ sprite, created: false }) },
      fetchImpl: async () => new Response("Not Found", { status: 404 }),
      toolkitInstaller: async () => {},
      log: () => {},
    });

    const hostDbPath = db.threadDbPath("acme", "app", 31);
    const healthy = await createOrUpdateSqliteBuf(undefined, "healthy-async", 2);
    await fs.writeFile(hostDbPath, healthy.buf);
    db.upsertThread({
      repoFullName: "acme/app",
      issueNumber: 31,
      sessionRevision: 2,
      sessionBytes: healthy.buf.byteLength,
    });

    try {
      const req = await orchestrator.handleExplicitRequest({
        kind: "mention",
        deliveryId: "del-qa-1",
        installationId: 1,
        owner: "acme",
        repo: "app",
        repoFullName: "acme/app",
        issueNumber: 31,
        isPullRequest: false,
        title: "Issue 31",
        issueBody: "body",
        actor: "alice",
        userPrompt: "fail async",
        viaTrigger: true,
        triggerItemType: "issue_comment",
        triggerCommentId: 310,
      });

      await new Promise((r) => setTimeout(r, 80));
      const poisoned = await createOrUpdateSqliteBuf(healthy.buf, "poisoned-async", 9);
      await sprite.writeFile("/var/lib/pi-bot/session.sqlite", poisoned.buf);
      const failResult: RunnerTaskResult = {
        success: false,
        response: "Async failure",
        error: "Runaway tool call loop",
        jobId: req.jobId!,
        attempt: 1,
        deliveryId: "del-qa-1",
      };
      await sprite.writeFile("/var/lib/pi-bot/output.json", JSON.stringify(failResult));

      const outcome = await orchestrator.finalizeDispatchedJob(req.jobId!, {
        exitCode: 1,
        source: "reconcile",
      });
      expect(outcome).toBe("failed");
      expect(db.getThread("acme/app", 31)?.sessionRevision).toBe(2);
      expect((await fs.readFile(hostDbPath)).equals(healthy.buf)).toBe(true);
      await expect(fs.access(`${hostDbPath}.failed.job-${req.jobId!}.sqlite`)).resolves.toBeUndefined();
      expect(await sprite.readFile("/var/lib/pi-bot/session.sqlite")).toBeNull();
    } finally {
      await orchestrator.stop();
      db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
