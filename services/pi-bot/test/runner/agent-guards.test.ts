import { execFile as execFileCb } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  applyContextBudgetNotice,
  CONTEXT_BUDGET_TAG,
  detectRunawayToolCalls,
  executeAgentTask,
} from "../../src/runner/agent.js";
import type { RunnerTaskPayload } from "../../src/shared/protocol.js";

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

async function createRepoFixture(prefix: string): Promise<{
  tmpDir: string;
  remoteRepo: string;
  repoDir: string;
  railpackOutDir: string;
  sessionPath: string;
  headSha: string;
}> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const remoteRepo = path.join(tmpDir, "remote.git");
  const repoDir = path.join(tmpDir, "repo");
  const railpackOutDir = path.join(tmpDir, "railpack");
  const sessionPath = path.join(tmpDir, "session.sqlite");
  await fs.mkdir(railpackOutDir, { recursive: true });
  await fs.writeFile(path.join(railpackOutDir, "env.json"), "{}", "utf8");
  await execFile("git", ["init", "--bare", "--initial-branch=main", remoteRepo]);
  await execFile("git", ["clone", remoteRepo, repoDir]);
  await execFile("git", ["checkout", "-B", "main"], { cwd: repoDir });
  await execFile("git", ["config", "user.name", "Test"], { cwd: repoDir });
  await execFile("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, "README.md"), "# Test\n", "utf8");
  await execFile("git", ["add", "."], { cwd: repoDir });
  await execFile("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], { cwd: repoDir });
  await execFile("git", ["push", "-u", "origin", "main"], { cwd: repoDir });
  const headSha = (await execFile("git", ["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();
  return { tmpDir, remoteRepo, repoDir, railpackOutDir, sessionPath, headSha };
}

function makeTaskPayload(
  fixture: Awaited<ReturnType<typeof createRepoFixture>>,
  gatewayBaseUrl: string,
  modelId: string,
  requestId: string,
  prompt: string,
): RunnerTaskPayload {
  return {
    outputPath: path.join(fixture.tmpDir, "out.json"),
    sessionPath: fixture.sessionPath,
    repoDir: fixture.repoDir,
    gatewayBaseUrl: "http://127.0.0.1:0",
    remoteUrl: fixture.remoteRepo,
    owner: "acme",
    repo: "app",
    baseSha: fixture.headSha,
    targetSha: fixture.headSha,
    targetBranch: "main",
    defaultBranch: "main",
    allowedPublishBranch: "pi-bot/issue-1",
    deliveryId: `del-${requestId}`,
    issueNumber: 1,
    isPullRequest: false,
    isForkPr: false,
    requestId,
    prompt,
    timeoutSeconds: 30,
    idleTimeoutSeconds: 30,
    maxRuntimeSeconds: 0,
    autoPublish: "none",
    gateway: {
      baseUrl: gatewayBaseUrl,
      api: "openai-completions",
      providerId: "magpie-gateway",
      modelId,
      contextWindow: 200_000,
      maxTokens: 16_384,
      reasoning: true,
    },
    magpieDir: path.join(fixture.tmpDir, "missing-magpie"),
    magpieMcpEnabled: false,
  };
}

describe("pi-bot runner loop guards, context handoff, and soft budget", () => {
  let gatewayServer: http.Server;
  let gatewayBaseUrl = "";
  const seenRequests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];

  beforeAll(async () => {
    gatewayServer = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404);
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model: string;
        messages: Array<{ role: string; content?: unknown }>;
      };
      seenRequests.push(body);

      if (body.model === "runaway-single-batch-model") {
        const toolCalls = Array.from({ length: 10 }, (_, idx) => ({
          index: idx,
          id: `call_dup_${idx}`,
          type: "function",
          function: {
            name: "bash",
            arguments: JSON.stringify({ command: "sed -n '84,84p' README.md" }),
          },
        }));
        sendSse(res, [
          {
            id: "chatcmpl-runaway-batch",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", tool_calls: toolCalls },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-runaway-batch",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110 },
          },
        ]);
        return;
      }

      if (body.model === "runaway-slow-stream-model") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        let idx = 0;
        let closed = false;
        res.on("close", () => {
          closed = true;
        });
        const emitNext = () => {
          if (closed || res.writableEnded) return;
          if (idx >= 25) {
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-runaway-slow",
                object: "chat.completion.chunk",
                created: 1700000000,
                model: body.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: { prompt_tokens: 10, completion_tokens: 200, total_tokens: 210 },
              })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          const chunk = {
            id: "chatcmpl-runaway-slow",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: {
                  ...(idx === 0 ? { role: "assistant" } : {}),
                  tool_calls: [
                    {
                      index: idx,
                      id: `call_slow_dup_${idx}`,
                      type: "function",
                      function: {
                        name: "bash",
                        arguments: JSON.stringify({ command: "sed -n '84,84p' README.md" }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          idx += 1;
          setTimeout(emitNext, 25);
        };
        emitNext();
        return;
      }

      if (body.model === "runaway-consecutive-turns-model") {
        const turnIdx = body.messages.filter((m) => m.role === "tool").length;
        sendSse(res, [
          {
            id: `chatcmpl-consec-${turnIdx}`,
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
                      id: `call_consec_${turnIdx}`,
                      type: "function",
                      function: {
                        name: "bash",
                        arguments: JSON.stringify({ command: "pwd" }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: `chatcmpl-consec-${turnIdx}`,
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          },
        ]);
        return;
      }

      if (body.model === "context-handoff-budget-model") {
        const nonSystemMessages = body.messages.slice(1);
        const toolCount = nonSystemMessages.filter((m) => m.role === "tool").length;
        const sawBudgetNotice = nonSystemMessages.some((m) =>
          JSON.stringify(m.content ?? "").includes(CONTEXT_BUDGET_TAG),
        );
        if (
          toolCount === 0 &&
          !sawBudgetNotice &&
          nonSystemMessages.filter((m) => m.role === "user").length === 1 &&
          !nonSystemMessages.some((m) => JSON.stringify(m.content ?? "").includes("Continuity Summary"))
        ) {
          sendSse(res, [
            {
              id: "chatcmpl-hb-1",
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
                        id: "call_bulky_bash",
                        type: "function",
                        function: {
                          name: "bash",
                          arguments: JSON.stringify({
                            command:
                              "node -e \"for (let i=1;i<=200;i++) console.log('BULKY_LINE_' + String(i).padStart(3,'0') + '_' + 'X'.repeat(30))\"",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-hb-1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
            },
          ]);
          return;
        }

        if (sawBudgetNotice) {
          sendSse(res, [
            {
              id: "chatcmpl-hb-2",
              object: "chat.completion.chunk",
              created: 1700000001,
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_handoff_1",
                        type: "function",
                        function: {
                          name: "context_handoff",
                          arguments: JSON.stringify({
                            goal: "Inspect bulky output",
                            summary: "Ran bash and observed 80 bulky lines.",
                            openItems: "Return final answer",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-hb-2",
              object: "chat.completion.chunk",
              created: 1700000001,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 300, completion_tokens: 30, total_tokens: 330 },
            },
          ]);
          return;
        }

        sendSse(res, [
          {
            id: "chatcmpl-hb-3",
            object: "chat.completion.chunk",
            created: 1700000002,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Handoff completed cleanly." },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-hb-3",
            object: "chat.completion.chunk",
            created: 1700000002,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
          },
        ]);
        return;
      }

      if (body.model === "context-handoff-cap-model") {
        const allText = JSON.stringify(body.messages);
        if (allText.includes("Handoff limit (1) reached")) {
          sendSse(res, [
            {
              id: "chatcmpl-hc-3",
              object: "chat.completion.chunk",
              created: 1700000002,
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Cap respected." },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-hc-3",
              object: "chat.completion.chunk",
              created: 1700000002,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
            },
          ]);
          return;
        }
        const isSecond = allText.includes("First handoff");
        sendSse(res, [
          {
            id: "chatcmpl-hc-call",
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
                      id: isSecond ? "call_hc_2" : "call_hc_1",
                      type: "function",
                      function: {
                        name: "context_handoff",
                        arguments: JSON.stringify({
                          summary: isSecond ? "Second handoff" : "First handoff",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-hc-call",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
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

  it("detectRunawayToolCalls flags duplicate calls with key-order normalization and total caps", () => {
    expect(
      detectRunawayToolCalls(
        [
          { type: "toolCall", name: "bash", arguments: { command: "ls", timeout: 10 } },
          { type: "toolCall", name: "bash", arguments: { timeout: 10, command: "ls" } },
          { type: "toolCall", name: "bash", arguments: { command: "ls", timeout: 10 } },
        ],
        { limits: { maxDuplicateToolCallsPerMessage: 3 } },
      ),
    ).toContain('identical tool call "bash" repeated 3 times');

    // In partial mode, the trailing in-flight toolCall is excluded so partial {} args do not trip prematurely.
    expect(
      detectRunawayToolCalls(
        [
          { type: "toolCall", name: "bash", arguments: {} },
          { type: "toolCall", name: "bash", arguments: {} },
        ],
        { isPartial: true, limits: { maxDuplicateToolCallsPerMessage: 2 } },
      ),
    ).toBeNull();

    expect(
      detectRunawayToolCalls(
        [
          { type: "toolCall", name: "bash", arguments: { command: "a" } },
          { type: "toolCall", name: "bash", arguments: { command: "b" } },
          { type: "toolCall", name: "bash", arguments: { command: "c" } },
        ],
        { limits: { maxToolCallsPerMessage: 2 } },
      ),
    ).toContain("emitted 3 tool calls");
  });

  it("aborts single-message repeated tool calls via afterResponse before executing or persisting them", async () => {
    const fixture = await createRepoFixture("pi-bot-runaway-batch-");
    const requestsBefore = seenRequests.length;
    try {
      const result = await executeAgentTask(
        makeTaskPayload(
          fixture,
          gatewayBaseUrl,
          "runaway-single-batch-model",
          "req-runaway-batch",
          "Inspect line 84",
        ),
        {
          magpieGatewayKey: "sk-magpie-key-test",
          railpackOutDir: fixture.railpackOutDir,
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toMatch(
        /Runaway tool call loop detected: identical tool call "bash" repeated 8 times/,
      );
      expect(seenRequests.length - requestsBefore).toBe(1);

      const db = new DatabaseSync(fixture.sessionPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT record FROM entries").all() as Array<{ record: string }>;
        expect(rows.some((r) => r.record.includes("call_dup_"))).toBe(false);
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts slow-streaming repeated tool calls mid-stream via readLiveProgress", async () => {
    const fixture = await createRepoFixture("pi-bot-runaway-stream-");
    try {
      const started = Date.now();
      const result = await executeAgentTask(
        makeTaskPayload(
          fixture,
          gatewayBaseUrl,
          "runaway-slow-stream-model",
          "req-runaway-stream",
          "Stream test",
        ),
        {
          magpieGatewayKey: "sk-magpie-key-test",
          progressPollIntervalMs: 40,
          runawayToolCallLimits: { maxDuplicateToolCallsPerMessage: 4 },
          railpackOutDir: fixture.railpackOutDir,
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toMatch(
        /Runaway tool call loop detected: identical tool call "bash" repeated 4 times/,
      );
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts identical tool calls repeated across consecutive turns", async () => {
    const fixture = await createRepoFixture("pi-bot-runaway-consec-");
    const requestsBefore = seenRequests.length;
    try {
      const result = await executeAgentTask(
        makeTaskPayload(
          fixture,
          gatewayBaseUrl,
          "runaway-consecutive-turns-model",
          "req-runaway-consec",
          "Loop across turns",
        ),
        {
          magpieGatewayKey: "sk-magpie-key-test",
          runawayToolCallLimits: { maxConsecutiveIdenticalToolTurns: 3 },
          railpackOutDir: fixture.railpackOutDir,
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toMatch(
        /identical tool call "bash" repeated across 3 consecutive turns/,
      );
      expect(seenRequests.length - requestsBefore).toBe(3);
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
  });

  it("applyContextBudgetNotice is immutable, idempotent, and leaves system messages untouched", () => {
    const sysMsg = Object.freeze({
      role: "system" as const,
      content: "System preamble",
      timestamp: 1,
    });
    const smallUser = Object.freeze({
      role: "user" as const,
      content: "short prompt",
      timestamp: 2,
    });
    expect(
      applyContextBudgetNotice([sysMsg, smallUser], {
        softMaxTokens: 1000,
        softMaxBytes: 100_000,
        nowMs: 10,
      }),
    ).toBeUndefined();

    const bulkyUser = Object.freeze({
      role: "user" as const,
      content: "x".repeat(2000),
      timestamp: 3,
    });
    const updatedUser = applyContextBudgetNotice([sysMsg, bulkyUser], {
      softMaxTokens: 200,
      softMaxBytes: 100_000,
      nowMs: 10,
    });
    expect(updatedUser).toBeDefined();
    expect(updatedUser!.messages).toHaveLength(2);
    expect(updatedUser!.messages[0]).toBe(sysMsg);
    expect(String(updatedUser!.messages[1]!.content)).toContain(CONTEXT_BUDGET_TAG);
    // Idempotent when tail user message already carries the tag.
    expect(
      applyContextBudgetNotice(updatedUser!.messages, {
        softMaxTokens: 200,
        softMaxBytes: 100_000,
        nowMs: 11,
      }),
    ).toBeUndefined();

    const toolResultMsg = Object.freeze({
      role: "toolResult" as const,
      toolCallId: "call_1",
      toolName: "bash",
      content: [{ type: "text" as const, text: "y".repeat(2000) }],
      isError: false,
      timestamp: 4,
    });
    const appendedUser = applyContextBudgetNotice([sysMsg, smallUser, toolResultMsg], {
      softMaxTokens: 200,
      softMaxBytes: 100_000,
      nowMs: 20,
    });
    expect(appendedUser).toBeDefined();
    expect(appendedUser!.messages).toHaveLength(4);
    expect(appendedUser!.messages[0]).toBe(sysMsg);
    expect(appendedUser!.messages[3]!.role).toBe("user");
    expect(String(appendedUser!.messages[3]!.content)).toContain(CONTEXT_BUDGET_TAG);
  });

  it("injects proactive context budget notice, executes context_handoff to ResetEntry, and shrinks next prompt", async () => {
    const fixture = await createRepoFixture("pi-bot-context-handoff-");
    const reqStart = seenRequests.length;
    try {
      const result = await executeAgentTask(
        makeTaskPayload(
          fixture,
          gatewayBaseUrl,
          "context-handoff-budget-model",
          "req-handoff-1",
          "Inspect output and handoff",
        ),
        {
          magpieGatewayKey: "sk-magpie-key-test",
          contextBudget: { softMaxTokens: 2200, softMaxBytes: 512 * 1024, maxHandoffsPerRun: 3 },
          railpackOutDir: fixture.railpackOutDir,
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.success).toBe(true);
      expect(result.response).toContain("Handoff completed cleanly.");
      const runReqs = seenRequests.slice(reqStart);
      expect(runReqs).toHaveLength(3);

      // Turn 2 received <context_budget_exceeded> at the tail while keeping system message unchanged.
      expect(JSON.stringify(runReqs[1]!.messages[0])).toBe(JSON.stringify(runReqs[0]!.messages[0]));
      expect(JSON.stringify(runReqs[1]!.messages.at(-1))).toContain(CONTEXT_BUDGET_TAG);

      // Turn 3 started from the ResetEntry handoff anchor without the bulky bash output or budget warning.
      const turn3NonSystemText = JSON.stringify(runReqs[2]!.messages.slice(1));
      expect(turn3NonSystemText).toContain("Ran bash and observed 80 bulky lines.");
      expect(turn3NonSystemText).not.toContain("BULKY_LINE_001");
      expect(turn3NonSystemText).not.toContain(CONTEXT_BUDGET_TAG);

      // Full history including ResetEntry is preserved in durable SQLite.
      const db = new DatabaseSync(fixture.sessionPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT record FROM entries ORDER BY id").all() as Array<{
          record: string;
        }>;
        const kinds = rows.map((r) => (JSON.parse(r.record) as { kind: string }).kind);
        expect(kinds).toContain("pi.reset");
        expect(rows.some((r) => r.record.includes("BULKY_LINE_001"))).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces maxHandoffsPerRun cap on context_handoff calls", async () => {
    const fixture = await createRepoFixture("pi-bot-handoff-cap-");
    try {
      const result = await executeAgentTask(
        makeTaskPayload(
          fixture,
          gatewayBaseUrl,
          "context-handoff-cap-model",
          "req-handoff-cap",
          "Try two handoffs",
        ),
        {
          magpieGatewayKey: "sk-magpie-key-test",
          contextBudget: { maxHandoffsPerRun: 1 },
          railpackOutDir: fixture.railpackOutDir,
        },
      );

      expect(result.success).toBe(true);
      expect(result.response).toContain("Cap respected.");
      const db = new DatabaseSync(fixture.sessionPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT record FROM entries ORDER BY id").all() as Array<{
          record: string;
        }>;
        const resetCount = rows.filter(
          (r) => (JSON.parse(r.record) as { kind: string }).kind === "pi.reset",
        ).length;
        expect(resetCount).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
  });
});
