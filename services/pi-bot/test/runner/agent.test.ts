import { execFile as execFileCb } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, LiveDoc } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";

import {
  detectRunawayToolCalls,
  executeAgentTask,
  GithubTokenManager,
} from "../../src/runner/agent.js";
import { requestGithubTokenRefresh, runTaskCommand } from "../../src/runner/cli.js";
import { cloneBaseRepo } from "../../src/runner/git-workspace.js";
import { createMagpieProvider } from "../../src/runner/provider.js";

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

        if (body.model === "retry-fail-model") {
          sendSse(res, [
            {
              error: {
                message: "Upstream ECONNRESET simulated failure",
                type: "server_error",
              },
            },
          ]);
          return;
        }

        if (body.model === "stall-hang-model") {
          // Keep open briefly so the run remains in-flight when closed.
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(": waiting\n\n");
          const keepOpen = setTimeout(() => {
            if (!res.writableEnded) res.end();
          }, 10_000);
          keepOpen.unref();
          res.on("close", () => clearTimeout(keepOpen));
          return;
        }

        if (body.model === "steady-progress-model") {
          const toolCount = body.messages.filter((m) => m.role === "tool").length;
          if (toolCount < 6) {
            sendSse(res, [
              {
                id: `chatcmpl-steady-${toolCount}`,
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
                          id: `call_steady_${toolCount}`,
                          type: "function",
                          function: {
                            name: "bash",
                            arguments: JSON.stringify({
                              command: `sleep 0.4; printf 'progress-${toolCount}'`,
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
                id: `chatcmpl-steady-${toolCount}`,
                object: "chat.completion.chunk",
                created: 1700000000,
                model: body.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
              },
            ]);
            return;
          }
          sendSse(res, [
            {
              id: "chatcmpl-steady-final",
              object: "chat.completion.chunk",
              created: 1700000001,
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Steady progress completed." },
                  finish_reason: null,
                },
              ],
            },
            {
              id: "chatcmpl-steady-final",
              object: "chat.completion.chunk",
              created: 1700000001,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          ]);
          return;
        }

        if (body.model === "token-refresh-model") {
          const toolCount = body.messages.filter((m) => m.role === "tool").length;
          let toolName = "bash";
          let toolArgs: Record<string, unknown> = {};
          if (toolCount === 0) {
            toolArgs = { command: 'printf "TOKEN=%s|%s" "$GITHUB_TOKEN" "$GH_TOKEN"' };
          } else if (toolCount === 1) {
            toolArgs = { command: 'printf "changed" > agent-change.txt' };
          } else if (toolCount === 2) {
            toolName = "github_publish_changes";
            toolArgs = {
              branchName: "pi-bot/issue-1",
              commitMessage: "test token refresh publish",
              createPr: false,
            };
          } else {
            const toolText = body.messages
              .filter((m) => m.role === "tool")
              .map((m) => JSON.stringify(m.content))
              .join("|");
            sendSse(res, [
              {
                id: "chatcmpl-token-final",
                object: "chat.completion.chunk",
                created: 1700000001,
                model: body.model,
                choices: [
                  {
                    index: 0,
                  delta: {
                    role: "assistant",
                    content: `Token refresh publish complete. ${toolText}`,
                  },
                    finish_reason: null,
                  },
                ],
              },
              {
                id: "chatcmpl-token-final",
                object: "chat.completion.chunk",
                created: 1700000001,
                model: body.model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
              },
            ]);
            return;
          }
          sendSse(res, [
            {
              id: `chatcmpl-token-${toolCount}`,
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
                        id: `call_token_${toolCount}`,
                        type: "function",
                        function: {
                          name: toolName,
                          arguments: JSON.stringify(toolArgs),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: `chatcmpl-token-${toolCount}`,
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          ]);
          return;
        }

        if (body.model === "perm-escalation-model") {
          const toolCount = body.messages.filter((m) => m.role === "tool").length;
          let toolName = "bash";
          let toolArgs: Record<string, unknown> = {};
          if (toolCount === 0) {
            toolName = "github_request_token_permissions";
            toolArgs = {
              permissions: { actions: "write" },
              reason: "Attempt unapproved workflow write",
            };
          } else if (toolCount === 1) {
            toolName = "github_request_token_permissions";
            toolArgs = {
              permissions: { issues: "write" },
              reason: "Add bug label as requested by user",
            };
          } else if (toolCount === 2) {
            toolArgs = { command: 'printf "ESCALATED=%s|%s" "$GITHUB_TOKEN" "$GH_TOKEN"' };
          } else {
            const toolText = body.messages
              .filter((m) => m.role === "tool")
              .map((m) => JSON.stringify(m.content))
              .join("|");
            sendSse(res, [
              {
                id: "chatcmpl-perm-final",
                object: "chat.completion.chunk",
                created: 1700000001,
                model: body.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      content: `Escalation test complete. ${toolText}`,
                    },
                    finish_reason: null,
                  },
                ],
              },
              {
                id: "chatcmpl-perm-final",
                object: "chat.completion.chunk",
                created: 1700000001,
                model: body.model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
              },
            ]);
            return;
          }
          sendSse(res, [
            {
              id: `chatcmpl-perm-${toolCount}`,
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
                        id: `call_perm_${toolCount}`,
                        type: "function",
                        function: {
                          name: toolName,
                          arguments: JSON.stringify(toolArgs),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: `chatcmpl-perm-${toolCount}`,
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          ]);
          return;
        }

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

  it("runTaskCommand scrubs callback token, enriches output.json, self-revokes GITHUB_TOKEN, and retries completion callback", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-runner-cli-"));
    const payloadPath = path.join(tmpDir, "task.json");
    const outputPath = path.join(tmpDir, "output.json");

    const payload: RunnerTaskPayload = {
      outputPath,
      sessionPath: path.join(tmpDir, "session.sqlite"),
      repoDir: tmpDir,
      gatewayBaseUrl: "http://127.0.0.1:0",
      owner: "acme",
      repo: "app",
      baseSha: "1111111",
      targetSha: "1111111",
      targetBranch: "main",
      defaultBranch: "main",
      allowedPublishBranch: "pi-bot/issue-1",
      deliveryId: "del-cli-cb-1",
      issueNumber: 1,
      isPullRequest: false,
      isForkPr: false,
      requestId: "req-cli-cb-1",
      prompt: "Say ok",
      timeoutSeconds: 30,
      autoPublish: "pr",
      gateway: {
        baseUrl: "http://magpie-gateway.flycast",
        api: "anthropic-messages",
        model: "claude-sonnet-4-6",
      },
      callback: {
        url: "http://127.0.0.1:9999/internal/task-complete",
        jobId: 42,
        attempt: 2,
      },
    };
    await fs.writeFile(payloadPath, JSON.stringify(payload), "utf8");

    const prevGatewayKey = process.env.MAGPIE_GATEWAY_KEY;
    const prevGithubToken = process.env.GITHUB_TOKEN;
    const prevCallbackToken = process.env.PI_BOT_CALLBACK_TOKEN;
    process.env.MAGPIE_GATEWAY_KEY = "sk-magpie-key-cli";
    process.env.GITHUB_TOKEN = "ghs_ephemeral_runner_token";
    process.env.PI_BOT_CALLBACK_TOKEN = "cb-one-time-secret";

    let tokenVisibleDuringExecute: string | undefined = "sentinel";
    let revokeCount = 0;
    let callbackAttempts = 0;
    let receivedAuth = "";
    let receivedBody: unknown;
    let keepaliveStartedFor: { readonly jobId: number; readonly attempt: number } | undefined;
    let keepaliveStopped = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://api.github.com/installation/token" && init?.method === "DELETE") {
        revokeCount += 1;
        return new Response(null, { status: 204 });
      }
      if (url === "http://127.0.0.1:9999/internal/task-complete") {
        callbackAttempts += 1;
        receivedAuth = new Headers(init?.headers).get("authorization") ?? "";
        receivedBody = JSON.parse(String(init?.body ?? "{}"));
        if (callbackAttempts === 1) {
          return new Response("cold booting", { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const runningStatePath = path.join(tmpDir, "running.json");
    let runningStateDuringExec: Record<string, unknown> | undefined;

    try {
      const exitCode = await runTaskCommand(payloadPath, {
        fetchImpl: fakeFetch,
        callbackRetryOptions: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 10 },
        startSpriteTaskKeepalive: async ({ jobId, attempt }) => {
          keepaliveStartedFor = { jobId, attempt };
          return {
            taskName: `pi-bot-job-${jobId}-${attempt}`,
            async stop() {
              keepaliveStopped += 1;
            },
          };
        },
        executeTask: async () => {
          tokenVisibleDuringExecute = process.env.PI_BOT_CALLBACK_TOKEN;
          runningStateDuringExec = JSON.parse(
            await fs.readFile(runningStatePath, "utf8"),
          ) as Record<string, unknown>;
          return {
            success: true,
            response: "Done from detached runner",
          };
        },
      });

      expect(exitCode).toBe(0);
      expect(runningStateDuringExec).toMatchObject({
        jobId: 42,
        attempt: 2,
        deliveryId: "del-cli-cb-1",
        pid: process.pid,
      });
      await expect(fs.stat(runningStatePath)).rejects.toThrow();
      expect(tokenVisibleDuringExecute).toBeUndefined();
      expect(revokeCount).toBe(1);
      expect(callbackAttempts).toBe(2);
      expect(keepaliveStartedFor).toEqual({ jobId: 42, attempt: 2 });
      expect(keepaliveStopped).toBe(1);
      expect(receivedAuth).toBe("Bearer cb-one-time-secret");
      expect(receivedBody).toEqual({
        jobId: 42,
        attempt: 2,
        deliveryId: "del-cli-cb-1",
        exitCode: 0,
      });

      const writtenOutput = JSON.parse(await fs.readFile(outputPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(writtenOutput.success).toBe(true);
      expect(writtenOutput.jobId).toBe(42);
      expect(writtenOutput.attempt).toBe(2);
      expect(writtenOutput.deliveryId).toBe("del-cli-cb-1");
    } finally {
      if (prevGatewayKey === undefined) delete process.env.MAGPIE_GATEWAY_KEY;
      else process.env.MAGPIE_GATEWAY_KEY = prevGatewayKey;
      if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGithubToken;
      if (prevCallbackToken === undefined) delete process.env.PI_BOT_CALLBACK_TOKEN;
      else process.env.PI_BOT_CALLBACK_TOKEN = prevCallbackToken;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("surfaces underlying retry error on timeout and aborts stale abandoned runs on subsequent requests", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-stale-run-"));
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

    // 1. Trigger a run against retry-fail-model that sleeps in retry and hits the 1s timeout.
    const timedOut = await executeAgentTask(
      {
        outputPath: path.join(tmpDir, "out-1.json"),
        sessionPath,
        repoDir,
        gatewayBaseUrl: "http://127.0.0.1:0",
        remoteUrl: remoteRepo,
        owner: "acme",
        repo: "app",
        baseSha: headSha,
        targetSha: headSha,
        targetBranch: "main",
        defaultBranch: "main",
        allowedPublishBranch: "pi-bot/issue-77",
        deliveryId: "del-stale-1",
        issueNumber: 77,
        isPullRequest: false,
        isForkPr: false,
        requestId: "req-stale-fail",
        prompt: "This will timeout retrying",
        timeoutSeconds: 1,
        autoPublish: "none",
        gateway: {
          baseUrl: gatewayBaseUrl,
          api: "openai-completions",
          providerId: "magpie-gateway",
          modelId: "retry-fail-model",
        },
        magpieDir: path.join(tmpDir, "missing-magpie"),
        magpieMcpEnabled: false,
      },
      {
        magpieGatewayKey: "sk-magpie-key-test",
        railpackOutDir,
      },
    );

    expect(timedOut.success).toBe(false);
    expect(timedOut.error).toContain("Agent execution timed out");
    expect(timedOut.error).toContain("ECONNRESET simulated failure");
    expect(timedOut.error).not.toContain("((");
    expect(timedOut.error).not.toContain("))");

    // 2. Persist an un-aborted live run in session.sqlite (simulating a crashed/killed prior turn),
    //    then start executeAgentTask with a fresh requestId; it must abort the stale run and answer.
    const models = createModels();
    models.setProvider(
      createMagpieProvider(
        {
          baseUrl: gatewayBaseUrl,
          api: "openai-completions",
          providerId: "magpie-gateway",
          modelId: "stall-hang-model",
        },
        "sk-magpie-key-test",
      ),
    );
    const registry = createRegistry();
    registry.install(createCodingTools());
    const storage = await openNodeSqliteStorage(sessionPath);
    const staleHarness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: () => new NodeExecutionEnv({ cwd: repoDir }),
      },
      BACKGROUND_CONTEXT,
    );
    const staleRoot = await staleHarness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: { provider: "magpie-gateway", modelId: "stall-hang-model" },
        cwd: repoDir,
      },
    });
    await staleRoot.configure(
      { model: { provider: "magpie-gateway", modelId: "stall-hang-model" } },
      BACKGROUND_CONTEXT,
    );
    staleHarness.resume();
    await staleRoot.submit(
      {
        type: "input",
        content: "Leftover abandoned request",
        requestId: "req-abandoned-old",
      },
      BACKGROUND_CONTEXT,
    );
    let hasRunBeforeRecover = false;
    for (let i = 0; i < 20; i += 1) {
      hasRunBeforeRecover = await staleRoot.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, staleRoot.id);
        return Boolean(live.run);
      }, BACKGROUND_CONTEXT);
      if (hasRunBeforeRecover) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(hasRunBeforeRecover).toBe(true);
    await staleHarness.close(BACKGROUND_CONTEXT);

    const recovered = await executeAgentTask(
      {
        outputPath: path.join(tmpDir, "out-2.json"),
        sessionPath,
        repoDir,
        gatewayBaseUrl: "http://127.0.0.1:0",
        remoteUrl: remoteRepo,
        owner: "acme",
        repo: "app",
        baseSha: headSha,
        targetSha: headSha,
        targetBranch: "main",
        defaultBranch: "main",
        allowedPublishBranch: "pi-bot/issue-77",
        deliveryId: "del-stale-2",
        issueNumber: 77,
        isPullRequest: false,
        isForkPr: false,
        requestId: "req-fresh-recover",
        prompt: "Recover cleanly on new request",
        timeoutSeconds: 15,
        autoPublish: "none",
        gateway: {
          baseUrl: gatewayBaseUrl,
          api: "openai-completions",
          providerId: "magpie-gateway",
          modelId: "gpt-4o-mini",
        },
        magpieDir: path.join(tmpDir, "missing-magpie"),
        magpieMcpEnabled: false,
      },
      {
        magpieGatewayKey: "sk-magpie-key-test",
        railpackOutDir,
      },
    );

    expect(recovered.success).toBe(true);
    expect(recovered.response).toBeTruthy();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("fails fast after repeated model retry errors instead of waiting for the task deadline", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-fail-fast-"));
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

    const startedAt = Date.now();
    const result = await executeAgentTask(
      {
        outputPath: path.join(tmpDir, "out.json"),
        sessionPath,
        repoDir,
        gatewayBaseUrl: "http://127.0.0.1:0",
        remoteUrl: remoteRepo,
        owner: "acme",
        repo: "app",
        baseSha: headSha,
        targetSha: headSha,
        targetBranch: "main",
        defaultBranch: "main",
        allowedPublishBranch: "pi-bot/issue-88",
        deliveryId: "del-fail-fast-1",
        issueNumber: 88,
        isPullRequest: false,
        isForkPr: false,
        requestId: "req-fail-fast",
        prompt: "This must fail fast",
        timeoutSeconds: 30,
        autoPublish: "none",
        gateway: {
          baseUrl: gatewayBaseUrl,
          api: "openai-completions",
          providerId: "magpie-gateway",
          modelId: "retry-fail-model",
        },
        magpieDir: path.join(tmpDir, "missing-magpie"),
        magpieMcpEnabled: false,
      },
      {
        magpieGatewayKey: "sk-magpie-key-test",
        railpackOutDir,
      },
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/model_error|Model request failed/);
    expect(result.error).toContain("ECONNRESET simulated failure");
    expect(Date.now() - startedAt).toBeLessThan(15_000);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("resets the idle timeout while the agent keeps making forward progress", async () => {
    const fixture = await createRepoFixture("pi-bot-progress-");
    const progressEvents: string[] = [];
    const startedAt = Date.now();
    try {
      const result = await executeAgentTask(
        {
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
          allowedPublishBranch: "pi-bot/issue-90",
          deliveryId: "del-progress-1",
          issueNumber: 90,
          isPullRequest: false,
          isForkPr: false,
          requestId: "req-progress",
          prompt: "Keep making steady progress",
          timeoutSeconds: 1,
          idleTimeoutSeconds: 1,
          maxRuntimeSeconds: 0,
          autoPublish: "none",
          gateway: {
            baseUrl: gatewayBaseUrl,
            api: "openai-completions",
            providerId: "magpie-gateway",
            modelId: "steady-progress-model",
          },
          magpieDir: path.join(fixture.tmpDir, "missing-magpie"),
          magpieMcpEnabled: false,
        },
        {
          magpieGatewayKey: "sk-magpie-key-test",
          railpackOutDir: fixture.railpackOutDir,
          progressPollIntervalMs: 50,
          onProgress: (iso) => progressEvents.push(iso),
        },
      );

      expect(result.success).toBe(true);
      expect(result.response).toContain("Steady progress completed.");
      expect(Date.now() - startedAt).toBeGreaterThan(2_000);
      expect(progressEvents.length).toBeGreaterThan(0);
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
  });

  it("refreshes GitHub tokens proactively and once after an auth failure", async () => {
    let refreshCalls = 0;
    const shellEnv: NodeJS.ProcessEnv = {
      GITHUB_TOKEN: "old-token",
      GH_TOKEN: "old-token",
    };
    const manager = new GithubTokenManager(
      {
        githubToken: "old-token",
        githubTokenExpiresAt: new Date(Date.now() + 1_000).toISOString(),
        tokenRefreshMarginMs: 60_000,
        remoteUrl: "https://github.com/acme/app.git",
        refreshGithubToken: async () => {
          refreshCalls += 1;
          return {
            token: `new-token-${refreshCalls}`,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          };
        },
      },
      shellEnv,
    );
    try {
      expect(await manager.getToken()).toBe("new-token-1");
      expect(shellEnv.GITHUB_TOKEN).toBe("new-token-1");
      expect(shellEnv.GH_TOKEN).toBe("new-token-1");

      const retried = await manager.withGithubAuthRetry(async (token) => {
        if (token === "new-token-1") {
          throw new Error("remote: Invalid username or token.");
        }
        return token;
      });
      expect(retried).toBe("new-token-2");
      expect(refreshCalls).toBe(2);
      expect(shellEnv.GITHUB_TOKEN).toBe("new-token-2");
    } finally {
      manager.stop();
    }

    // Dynamic margin recomputation without explicit tokenRefreshMarginMs:
    // Start with 400ms remaining -> initial margin=200ms (triggers proactive refresh immediately at 200ms),
    // then refreshed token with 10s TTL gets margin=5s so getToken() at T+0 (5s+ remaining) still refreshes on demand
    // at T-5s, NOT stuck at 200ms.
    let dynamicCalls = 0;
    const dynEnv: NodeJS.ProcessEnv = { GITHUB_TOKEN: "short-tok", GH_TOKEN: "short-tok" };
    const dynManager = new GithubTokenManager(
      {
        githubToken: "short-tok",
        githubTokenExpiresAt: new Date(Date.now() + 100).toISOString(),
        refreshGithubToken: async () => {
          dynamicCalls += 1;
          return {
            token: `dyn-tok-${dynamicCalls}`,
            expiresAt: new Date(Date.now() + 10_000).toISOString(),
          };
        },
      },
      dynEnv,
    );
    try {
      expect(await dynManager.getToken()).toBe("dyn-tok-1");
      expect(dynamicCalls).toBe(1);
      // 10s TTL => computed dynamic margin is 5s, so within 4s remaining? Wait: 10s - 5s = 5s > 0 -> not refreshed yet;
      // Verify getToken() immediately returns cached dyn-tok-1 without extra call.
      expect(await dynManager.getToken()).toBe("dyn-tok-1");
      expect(dynamicCalls).toBe(1);
    } finally {
      dynManager.stop();
    }
  });

  it("uses a refreshed GitHub token for bash and publishing", async () => {
    const fixture = await createRepoFixture("pi-bot-token-refresh-");
    const refreshCalls: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "http://127.0.0.1:9999/internal/refresh-github-token") {
        refreshCalls.push(String(new Headers(init?.headers).get("authorization") ?? ""));
        return new Response(
          JSON.stringify({
            ok: true,
            token: "ghs_refreshed_1",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("http://127.0.0.1:0/repos/")) {
        return new Response(JSON.stringify({ message: "Not Found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const result = await executeAgentTask(
        {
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
          deliveryId: "del-token-refresh-1",
          issueNumber: 1,
          isPullRequest: false,
          isForkPr: false,
          requestId: "req-token-refresh",
          prompt: "Refresh the token and publish",
          timeoutSeconds: 30,
          idleTimeoutSeconds: 30,
          maxRuntimeSeconds: 0,
          githubTokenExpiresAt: new Date(Date.now() + 1_000).toISOString(),
          autoPublish: "none",
          gateway: {
            baseUrl: gatewayBaseUrl,
            api: "openai-completions",
            providerId: "magpie-gateway",
            modelId: "token-refresh-model",
          },
          magpieDir: path.join(fixture.tmpDir, "missing-magpie"),
          magpieMcpEnabled: false,
        },
        {
          magpieGatewayKey: "sk-magpie-key-test",
          githubToken: "ghs_initial_1",
          githubTokenExpiresAt: new Date(Date.now() + 1_000).toISOString(),
          tokenRefreshMarginMs: 60_000,
          refreshGithubToken: async () =>
            await requestGithubTokenRefresh(
              "http://127.0.0.1:9999/internal/refresh-github-token",
              "callback-token",
              {
                jobId: 1,
                attempt: 1,
                deliveryId: "del-token-refresh-1",
              },
              { fetchImpl: fakeFetch },
            ),
          railpackOutDir: fixture.railpackOutDir,
          fetchImpl: fakeFetch,
        },
      );

      expect(result.success).toBe(true);
      expect(result.response).toContain("TOKEN=ghs_refreshed_1|ghs_refreshed_1");
      expect(result.published?.branchName).toBe("pi-bot/issue-1");
      expect(refreshCalls).toEqual(["Bearer callback-token"]);
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
  });

  it("handles github_request_token_permissions denials and updates bash GITHUB_TOKEN on approval without leaking the token", async () => {
    const fixture = await createRepoFixture("pi-bot-perm-tool-");
    const requestedPayloads: Array<Record<string, unknown>> = [];
    let firstPermResultText = "";
    let secondPermResultText = "";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "http://127.0.0.1:9999/internal/request-github-token-permissions") {
        const body = JSON.parse(String(init?.body)) as {
          permissions: Record<string, string>;
          reason: string;
        };
        requestedPayloads.push(body);
        if (body.permissions.actions === "write") {
          return new Response(
            JSON.stringify({
              ok: true,
              approved: false,
              reason: "User did not authorize actions:write",
              hint: "Ask user to reply with `agree to appeal` or `授权`.",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            approved: true,
            via: "programmatic",
            token: "ghs_escalated_secret_123",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            permissions: {
              contents: "write",
              pull_requests: "write",
              issues: "write",
              metadata: "read",
            },
            reason: "Programmatic approval matched (授权)",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    try {
      const result = await executeAgentTask(
        {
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
          deliveryId: "del-perm-tool-1",
          issueNumber: 1,
          isPullRequest: false,
          isForkPr: false,
          requestId: "req-perm-tool",
          prompt: "Escalate permissions",
          timeoutSeconds: 30,
          idleTimeoutSeconds: 30,
          maxRuntimeSeconds: 0,
          githubTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          githubTokenPermissions: {
            contents: "write",
            pull_requests: "write",
            issues: "read",
            metadata: "read",
          },
          autoPublish: "none",
          gateway: {
            baseUrl: gatewayBaseUrl,
            api: "openai-completions",
            providerId: "magpie-gateway",
            modelId: "perm-escalation-model",
          },
          magpieDir: path.join(fixture.tmpDir, "missing-magpie"),
          magpieMcpEnabled: false,
        },
        {
          magpieGatewayKey: "sk-magpie-key-test",
          githubToken: "ghs_initial_1",
          githubTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          requestGithubTokenPermissions: async (input) => {
            const resp = await fakeFetch(
              "http://127.0.0.1:9999/internal/request-github-token-permissions",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  jobId: 1,
                  attempt: 1,
                  deliveryId: "del-perm-tool-1",
                  ...input,
                }),
              },
            );
            const parsed = (await resp.json()) as Awaited<
              ReturnType<typeof import("../../src/runner/cli.js").requestGithubTokenPermissions>
            >;
            if (input.permissions.actions === "write") {
              firstPermResultText = JSON.stringify(parsed);
            } else {
              secondPermResultText = JSON.stringify(parsed);
            }
            return parsed;
          },
          railpackOutDir: fixture.railpackOutDir,
          fetchImpl: fakeFetch,
        },
      );

      expect(result.success).toBe(true);
      expect(requestedPayloads).toHaveLength(2);
      expect(firstPermResultText).toContain('"approved":false');
      expect(secondPermResultText).toContain('"approved":true');
      // Verify bash sees the newly granted token
      expect(result.response).toContain("ESCALATED=ghs_escalated_secret_123|ghs_escalated_secret_123");
      // Verify the tool result passed back to the model never exposed the secret token string
      const modelToolMsgs = seenRequests
        .at(-1)!
        .messages.filter((m) => m.role === "tool")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      expect(modelToolMsgs[1]).toContain('"approved": true');
      expect(modelToolMsgs[1]).not.toContain("ghs_escalated_secret_123");
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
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
        {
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
          deliveryId: "del-runaway-batch",
          issueNumber: 1,
          isPullRequest: false,
          isForkPr: false,
          requestId: "req-runaway-batch",
          prompt: "Inspect line 84",
          timeoutSeconds: 30,
          idleTimeoutSeconds: 30,
          maxRuntimeSeconds: 0,
          autoPublish: "none",
          gateway: {
            baseUrl: gatewayBaseUrl,
            api: "openai-completions",
            providerId: "magpie-gateway",
            modelId: "runaway-single-batch-model",
          },
          magpieDir: path.join(fixture.tmpDir, "missing-magpie"),
          magpieMcpEnabled: false,
        },
        {
          magpieGatewayKey: "sk-magpie-key-test",
          railpackOutDir: fixture.railpackOutDir,
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Runaway tool call loop detected: identical tool call "bash" repeated 8 times/);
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
        {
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
          deliveryId: "del-runaway-stream",
          issueNumber: 1,
          isPullRequest: false,
          isForkPr: false,
          requestId: "req-runaway-stream",
          prompt: "Stream test",
          timeoutSeconds: 30,
          idleTimeoutSeconds: 30,
          maxRuntimeSeconds: 0,
          autoPublish: "none",
          gateway: {
            baseUrl: gatewayBaseUrl,
            api: "openai-completions",
            providerId: "magpie-gateway",
            modelId: "runaway-slow-stream-model",
          },
          magpieDir: path.join(fixture.tmpDir, "missing-magpie"),
          magpieMcpEnabled: false,
        },
        {
          magpieGatewayKey: "sk-magpie-key-test",
          progressPollIntervalMs: 40,
          runawayToolCallLimits: { maxDuplicateToolCallsPerMessage: 4 },
          railpackOutDir: fixture.railpackOutDir,
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Runaway tool call loop detected: identical tool call "bash" repeated 4 times/);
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
        {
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
          deliveryId: "del-runaway-consec",
          issueNumber: 1,
          isPullRequest: false,
          isForkPr: false,
          requestId: "req-runaway-consec",
          prompt: "Loop across turns",
          timeoutSeconds: 30,
          idleTimeoutSeconds: 30,
          maxRuntimeSeconds: 0,
          autoPublish: "none",
          gateway: {
            baseUrl: gatewayBaseUrl,
            api: "openai-completions",
            providerId: "magpie-gateway",
            modelId: "runaway-consecutive-turns-model",
          },
          magpieDir: path.join(fixture.tmpDir, "missing-magpie"),
          magpieMcpEnabled: false,
        },
        {
          magpieGatewayKey: "sk-magpie-key-test",
          runawayToolCallLimits: { maxConsecutiveIdenticalToolTurns: 3 },
          railpackOutDir: fixture.railpackOutDir,
        },
      );

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/identical tool call "bash" repeated across 3 consecutive turns/);
      expect(seenRequests.length - requestsBefore).toBe(3);
    } finally {
      await fs.rm(fixture.tmpDir, { recursive: true, force: true });
    }
  });
});
