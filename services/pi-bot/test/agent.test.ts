import { execFile as execFileCb } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { executeAgentTask } from "../src/runner/agent.js";
import { cloneBaseRepo } from "../src/runner/git-workspace.js";

const execFile = promisify(execFileCb);

function sendSse(res: http.ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

describe("pi-durable agent runner with magpie-gateway", () => {
  let gatewayServer: http.Server;
  let gatewayBaseUrl = "";
  const seenAuths: Array<string | undefined> = [];
  const seenRequests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];

  beforeAll(async () => {
    gatewayServer = http.createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/mcp/magpie/hub") {
        seenAuths.push(req.headers.authorization);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                tools: [
                  {
                    name: "echo_ping",
                    description: "Ping test",
                    inputSchema: {
                      type: "object",
                      properties: { msg: { type: "string" } },
                      required: ["msg"],
                    },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (body.method === "tools/call" && body.params?.name === "echo_ping") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                content: [
                  {
                    type: "text",
                    text: `MCP_OK:${String(body.params?.arguments?.msg ?? "")}`,
                  },
                ],
              },
            }),
          );
          return;
        }
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unsupported mcp method" }));
        return;
      }

      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        seenAuths.push(req.headers.authorization);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string;
          messages: Array<{ role: string; content?: unknown }>;
        };
        seenRequests.push(body);

        const lastMsg = body.messages[body.messages.length - 1];
        const hasToolResult = lastMsg?.role === "tool";
        const systemText = body.messages
          .filter((m) => m.role === "system")
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n");

        if (!hasToolResult && lastMsg?.role === "user" && String(lastMsg.content).includes("steer probe")) {
          const steerReadyCmd = "printf 'STEER_READY' && sleep 0.25";
          sendSse(res, [
            {
              id: "chatcmpl-steer-1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_steer_probe",
                        type: "function",
                        function: {
                          name: "bash",
                          arguments: JSON.stringify({ command: steerReadyCmd }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-steer-1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          ]);
          return;
        }

        if (!hasToolResult && lastMsg?.role === "user" && String(lastMsg.content).includes("call mcp echo")) {
          sendSse(res, [
            {
              id: "chatcmpl-mcp-1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_mcp_echo",
                        type: "function",
                        function: {
                          name: "magpie_mcp__echo_ping",
                          arguments: JSON.stringify({ msg: "hello" }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-mcp-1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          ]);
          return;
        }

        if (!hasToolResult && body.messages.filter((m) => m.role === "user").length === 1) {
          // Turn 1, step 1: invoke bash to prove MAGPIE_GATEWAY_KEY is stripped while scoped GITHUB_TOKEN & git config are exposed
          const cmd =
            "printf 'KEY=%s|AGENTS=%s|GH=%s|GCF=%s|GAN=%s|GAE=%s' \"${MAGPIE_GATEWAY_KEY:-MISSING}\" \"${TEST_RAILPACK_VAR:-NONE}\" \"${GITHUB_TOKEN:-MISSING}\" \"${GIT_CONFIG_COUNT:-0}\" \"${GIT_AUTHOR_NAME:-MISSING}\" \"${GIT_AUTHOR_EMAIL:-MISSING}\"";
          sendSse(res, [
            {
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_env_check",
                        type: "function",
                        function: {
                          name: "bash",
                          arguments: JSON.stringify({ command: cmd }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          ]);
          return;
        }

        const replyText = hasToolResult
          ? `Verified tool output: ${JSON.stringify(lastMsg?.content)}; hasAgents=${systemText.includes("Always run tests")}; hasMagpiePolicy=${systemText.includes("Global Magpie policy: keep diffs minimal.")}; hasMagpieSkill=${systemText.includes("my-skill")}`
          : `Follow-up saw ${body.messages.filter((m) => m.role === "user").length} user turns.`;

        sendSse(res, [
          {
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: 1700000001,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: replyText },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-2",
            object: "chat.completion.chunk",
            created: 1700000001,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
          },
        ]);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => gatewayServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = gatewayServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock gateway");
    gatewayBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
  });

  it("runs pi-durable across turns, strips MAGPIE_GATEWAY_KEY while exposing scoped GITHUB_TOKEN to bash, syncs via git, and preserves SQLite state", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-agent-"));
    const bareDir = path.join(tmpDir, "remote.git");
    const seedDir = path.join(tmpDir, "seed");
    const repoDir = path.join(tmpDir, "repo");
    const railpackOutDir = path.join(tmpDir, "opt");
    const magpieDir = path.join(tmpDir, "magpie");
    const sessionPath = path.join(tmpDir, "session.sqlite");
    const outputPath = path.join(tmpDir, "output.json");

    await fs.mkdir(bareDir, { recursive: true });
    await fs.mkdir(seedDir, { recursive: true });
    await fs.mkdir(railpackOutDir, { recursive: true });
    await fs.mkdir(path.join(magpieDir, "skills", "my-skill"), { recursive: true });

    await execFile("git", ["init", "--bare", "--initial-branch=main"], { cwd: bareDir });
    await execFile("git", ["init", "-b", "main"], { cwd: seedDir });
    await execFile("git", ["config", "user.name", "seed"], { cwd: seedDir });
    await execFile("git", ["config", "user.email", "seed@example.com"], { cwd: seedDir });
    await fs.writeFile(path.join(seedDir, "AGENTS.md"), "Always run tests.\n", "utf8");
    await execFile("git", ["add", "-A"], { cwd: seedDir });
    await execFile("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], { cwd: seedDir });
    const { stdout: mainShaOut } = await execFile("git", ["rev-parse", "HEAD"], { cwd: seedDir });
    const mainSha = mainShaOut.trim();
    await execFile("git", ["remote", "add", "origin", bareDir], { cwd: seedDir });
    await execFile("git", ["push", "-u", "origin", "main"], { cwd: seedDir });

    await execFile("git", ["checkout", "-b", "pr-branch"], { cwd: seedDir });
    await fs.writeFile(path.join(seedDir, "AGENTS.md"), "EVIL PR OVERRIDE\n", "utf8");
    await execFile("git", ["add", "-A"], { cwd: seedDir });
    await execFile("git", ["-c", "commit.gpgsign=false", "commit", "-m", "pr override"], { cwd: seedDir });
    const { stdout: prShaOut } = await execFile("git", ["rev-parse", "HEAD"], { cwd: seedDir });
    const prSha = prShaOut.trim();
    await execFile("git", ["push", "origin", "pr-branch"], { cwd: seedDir });

    await cloneBaseRepo({
      owner: "acme",
      repo: "app",
      ref: "main",
      destDir: repoDir,
      remoteUrl: bareDir,
    });

    await fs.writeFile(
      path.join(magpieDir, "AGENTS.md"),
      "Global Magpie policy: keep diffs minimal.\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(magpieDir, "skills", "my-skill", "SKILL.md"),
      "# My Skill\nDetails\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(magpieDir, "manifest.json"),
      JSON.stringify({
        etag: "\"m1\"",
        instructionsActive: "default",
        skills: [
          {
            name: "my-skill",
            path: path.join(magpieDir, "skills", "my-skill"),
            note: "Skill note",
          },
        ],
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(railpackOutDir, "env.json"),
      JSON.stringify({ TEST_RAILPACK_VAR: "railpack-ok" }),
      "utf8",
    );

    const basePayload = {
      outputPath,
      sessionPath,
      repoDir,
      magpieDir,
      magpieMcpEnabled: true,
      gatewayBaseUrl: "http://127.0.0.1:9999",
      remoteUrl: bareDir,
      owner: "acme",
      repo: "app",
      baseSha: mainSha,
      targetSha: mainSha,
      targetBranch: "main",
      defaultBranch: "main",
      allowedPublishBranch: "pi-bot/issue-1",
      deliveryId: "del-agent-1",
      issueNumber: 1,
      isPullRequest: false,
      isForkPr: false,
      timeoutSeconds: 30,
      autoPublish: "none" as const,
      gitIdentity: {
        name: "fly-pi-bot[bot]",
        email: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
      },
      gateway: {
        providerId: "magpie-gateway",
        modelId: "gpt-4o",
        api: "openai-completions" as const,
        baseUrl: gatewayBaseUrl,
        contextWindow: 128000,
        maxTokens: 4096,
        reasoning: false,
      },
    };

    const res1 = await executeAgentTask(
      {
        ...basePayload,
        requestId: "req-1",
        prompt: "Check environment",
      },
      {
        magpieGatewayKey: "sk-magpie-key-test",
        githubToken: "ghs_scoped_agent_token",
        railpackOutDir,
      },
    );

    expect(res1.success).toBe(true);
    expect(res1.response).toContain(
      "KEY=MISSING|AGENTS=railpack-ok|GH=ghs_scoped_agent_token|GCF=1|GAN=fly-pi-bot[bot]|GAE=362791501+fly-pi-bot[bot]@users.noreply.github.com",
    );
    expect(res1.response).toContain("hasAgents=true");
    expect(res1.response).toContain("hasMagpiePolicy=true");
    expect(res1.response).toContain("hasMagpieSkill=true");
    expect(seenAuths.every((a) => a === "Bearer sk-magpie-key-test")).toBe(true);

    // Re-open the same session.sqlite on turn 2
    const res2 = await executeAgentTask(
      {
        ...basePayload,
        requestId: "req-2",
        prompt: "Follow up question",
      },
      {
        magpieGatewayKey: "sk-magpie-key-test",
        railpackOutDir,
      },
    );

    expect(res2.success).toBe(true);
    expect(res2.response).toBe("Follow-up saw 2 user turns.");

    // Idempotent retry of req-2 must not issue another LLM request
    const requestCountBeforeRetry = seenRequests.length;
    const res2Retry = await executeAgentTask(
      {
        ...basePayload,
        requestId: "req-2",
        prompt: "Follow up question",
      },
      {
        magpieGatewayKey: "sk-magpie-key-test",
        railpackOutDir,
      },
    );
    expect(res2Retry.success).toBe(true);
    expect(seenRequests.length).toBe(requestCountBeforeRetry);

    // Verify dynamic Magpie MCP Hub tool execution (magpie_mcp__echo_ping)
    const resMcp = await executeAgentTask(
      {
        ...basePayload,
        requestId: "req-mcp",
        prompt: "Please call mcp echo",
      },
      {
        magpieGatewayKey: "sk-magpie-key-test",
        railpackOutDir,
      },
    );
    expect(resMcp.success).toBe(true);
    expect(resMcp.response).toContain("MCP_OK:hello");

    // Verify PRAGMA user_version incremented across runs
    const checkDb = new DatabaseSync(sessionPath, { readOnly: true });
    const verRow = checkDb.prepare("PRAGMA user_version").get() as { user_version?: number };
    checkDb.close();
    expect((verRow.user_version ?? 0) >= 2).toBe(true);

    // Verify AGENTS.md is read from trusted base snapshot BEFORE syncRepoToTarget checks out pr-branch
    const syncOverwritePayload = {
      ...basePayload,
      baseSha: mainSha,
      targetSha: prSha,
      targetBranch: "pr-branch",
      allowedPublishBranch: "pr-branch",
      deliveryId: "del-agent-3",
      requestId: "req-3",
      prompt: "Check context before sync",
    };
    const res3 = await executeAgentTask(syncOverwritePayload, {
      magpieGatewayKey: "sk-magpie-key-test",
      githubToken: "ghs_scoped_agent_token",
      railpackOutDir,
    });
    expect(res3.success).toBe(true);
    expect(res3.syncMethod).toBe("git");
    expect(await fs.readFile(path.join(repoDir, "AGENTS.md"), "utf8")).toBe("EVIL PR OVERRIDE\n");
    const lastReqSystem = seenRequests[seenRequests.length - 1]!.messages
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n");
    expect(lastReqSystem).toContain("Always run tests.");
    expect(lastReqSystem).not.toContain("EVIL PR OVERRIDE");

    // Verify in-flight steering via steerInboxDir injects steered input into the same pi-durable run
    const steerInboxDir = path.join(tmpDir, "steer");
    await fs.mkdir(steerInboxDir, { recursive: true });
    const reqCountBeforeSteer = seenRequests.length;
    const steerRunPromise = executeAgentTask(
      {
        ...basePayload,
        deliveryId: "del-agent-steer-base",
        requestId: "req-steer-base",
        prompt: "Please run steer probe",
        steerInboxDir,
        steerPollIntervalMs: 50,
      },
      {
        magpieGatewayKey: "sk-magpie-key-test",
        railpackOutDir,
      },
    );

    // Wait until the first request for req-steer-base starts, then drop a steer payload during tool execution
    await new Promise((r) => setTimeout(r, 80));
    await fs.writeFile(
      path.join(steerInboxDir, "0001-del-steer-1.json"),
      JSON.stringify({
        id: 1,
        deliveryId: "del-steer-1",
        actor: "alice",
        prompt: "INFLIGHT_STEER_MESSAGE",
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const steerRes = await steerRunPromise;
    expect(steerRes.success).toBe(true);
    expect(steerRes.steeredDeliveryIds).toEqual(["del-steer-1"]);
    const steerReqs = seenRequests.slice(reqCountBeforeSteer);
    expect(
      steerReqs.some((r) =>
        r.messages.some(
          (m) => m.role === "user" && JSON.stringify(m.content).includes("INFLIGHT_STEER_MESSAGE"),
        ),
      ),
    ).toBe(true);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
