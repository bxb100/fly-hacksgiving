import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { ControlDb } from "../../src/server/db.js";
import { MAGPIE_CONFIG_PATH } from "../../src/server/magpie-config.js";
import { JobOrchestrator } from "../../src/server/orchestrator.js";
import type { SpriteBackend } from "../../src/server/sprites.js";
import { createWebhookServer } from "../../src/server/webhook.js";
import {
  AsyncFakeSprite,
  createOrUpdateSqliteBuf,
  FakeGitHubAppClient,
  FakeSprite,
  makeEnv,
  postSignedWebhook,
} from "../helpers/orchestrator-harness.js";

describe("JobOrchestrator async dispatch, token refresh, and permission escalation", () => {
  it("dispatches async detached Sprite sessions, survives pi-bot restarts, handles callback wakeup + idempotency + cross-restart steer, and reconciles missed/crashed sessions", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-async-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('runner');", "utf8");

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

    const sprite = new AsyncFakeSprite("pi-acme-app", {
      initialSessionSeq: 58,
      // Simulate real Fly Sprites behavior where a detached session can appear with isActive: false
      // while the runner process is alive with running.json + kill -0 <pid>.
      initialIsActive: false,
    });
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
    const dbA = new ControlDb(tmpDir, { maxAttempts: 3 });
    const orchA = new JobOrchestrator({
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
    expect(start1.maxRunAfterDisconnect).toBe(
      buildEnv("http://127.0.0.1:8080").spriteMaxRunAfterDisconnect,
    );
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
    const refreshed = (await okRefresh.json()) as {
      ok: boolean;
      token: string;
      expiresAt?: string;
    };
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
    const steerResp = await postSignedWebhook({
      baseUrl: baseUrlB,
      secret: buildEnv(baseUrlB).githubWebhookSecret,
      event: "issue_comment",
      deliveryId: "async-steer-1",
      body: {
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
      },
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
    expect(
      github.comments.some((c) => c.issueNumber === 51 && c.body === "Reconciled missed callback"),
    ).toBe(true);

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
    dbB.db
      .prepare("UPDATE jobs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), req3.jobId!);

    await orchB.reconcileDispatchedJobs();
    expect(sprite.killedSessionIds).not.toContain(start3.sessionId);
    const renewedJob = dbB.getJob(req3.jobId!)!;
    expect(Date.parse(renewedJob.leaseExpiresAt!)).toBeGreaterThan(Date.now());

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

    const sprite = new AsyncFakeSprite("pi-acme-app-perm", { initialIsActive: true });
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

    const postComment = (deliveryId: string, body: unknown) =>
      postSignedWebhook({
        baseUrl,
        secret: env.githubWebhookSecret,
        event: "issue_comment",
        deliveryId,
        body,
      });

    // 1. Start job #1 without explicit authorization -> baseline permissions have issues: read
    const rStart = await postComment("perm-del-1", {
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
    const rChineseApproval = await postComment("perm-del-2", {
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

    const rJob2 = await postComment("perm-del-3", {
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
