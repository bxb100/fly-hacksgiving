import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { BashExecution, ToolExecutionApi } from "@earendil-works/pi-durable/tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { executeAgentTask } from "../../src/runner/agent.js";
import { createRtkBashPrepare, RTK_AGENT_GUIDANCE } from "../../src/runner/rtk.js";
import type { RunnerTaskPayload } from "../../src/shared/protocol.js";

const execFile = promisify(execFileCb);

async function createFakeRtkBinary(dir: string): Promise<{
  readonly binPath: string;
  readonly logPath: string;
}> {
  const scriptPath = path.join(dir, "fake-rtk.mjs");
  const binPath = path.join(dir, "fake-rtk");
  const logPath = path.join(dir, "rtk-calls.jsonl");

  const scriptSource = `
import fs from "node:fs";

const args = process.argv.slice(2);
const logPath = process.env.FAKE_RTK_LOG;
if (logPath) {
  fs.appendFileSync(
    logPath,
    JSON.stringify({
      args,
      hasRewriteHost: Object.prototype.hasOwnProperty.call(process.env, "RTK_REWRITE_HOST"),
      rewriteHost: process.env.RTK_REWRITE_HOST ?? null,
      telemetryDisabled: process.env.RTK_TELEMETRY_DISABLED ?? null,
    }) + "\\n",
  );
}

const sepIndex = args.indexOf("--");
const cmd = sepIndex >= 0 ? args.slice(sepIndex + 1).join(" ") : args[args.length - 1] ?? "";
const mode = process.env.FAKE_RTK_MODE ?? "rewrite-exit-3";

if (mode === "sleep") {
  setTimeout(() => {
    process.stdout.write("rtk " + cmd + "\\n");
    process.exit(0);
  }, 500);
} else if (mode === "rewrite-exit-0") {
  process.stdout.write("rtk " + cmd + "\\n");
  process.exit(0);
} else if (mode === "rewrite-exit-3") {
  process.stdout.write("rtk " + cmd + "\\n");
  process.exit(3);
} else if (mode === "no-rewrite-exit-1") {
  process.exit(1);
} else if (mode === "deny-empty-exit-2") {
  process.exit(2);
} else if (mode === "deny-msg-exit-2") {
  process.stdout.write("Blocked by RTK policy\\n");
  process.exit(2);
} else if (mode === "e2e-rewrite") {
  if (cmd === "FAKE_TARGET_CMD") {
    process.stdout.write('printf "REWRITTEN_RAN|TEL=%s" "$RTK_TELEMETRY_DISABLED"\\n');
    process.exit(3);
  }
  process.exit(1);
} else {
  process.exit(1);
}
`;

  await fs.writeFile(scriptPath, scriptSource, "utf8");
  const wrapper = `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`;
  await fs.writeFile(binPath, wrapper, { mode: 0o755 });
  await fs.chmod(binPath, 0o755);
  return { binPath, logPath };
}

function makeBashExecution(command: string, cwd: string, env: Record<string, string> = {}): BashExecution {
  return {
    command,
    cwd,
    env,
    inheritEnv: false,
  };
}

const dummyApi = {} as ToolExecutionApi;

async function readRtkCalls(logPath: string): Promise<Array<{
  readonly args: string[];
  readonly hasRewriteHost: boolean;
  readonly rewriteHost: string | null;
  readonly telemetryDisabled: string | null;
}>> {
  const raw = await fs.readFile(logPath, "utf8").catch(() => "");
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as {
      args: string[];
      hasRewriteHost: boolean;
      rewriteHost: string | null;
      telemetryDisabled: string | null;
    });
}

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
  rtkEnabled?: boolean,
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
    prompt: "Run command check",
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
    ...(rtkEnabled !== undefined ? { rtkEnabled } : {}),
  };
}

describe("rtk bash prepare hook", () => {
  it("rewrites commands on exit codes 0 and 3 while leaving exit code 1 untouched", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-rtk-unit-"));
    try {
      const { binPath, logPath } = await createFakeRtkBinary(tmpDir);

      const prepareExit0 = createRtkBashPrepare({
        binary: binPath,
        env: { FAKE_RTK_MODE: "rewrite-exit-0", FAKE_RTK_LOG: logPath },
      });
      const exec0 = makeBashExecution("git status", tmpDir);
      await prepareExit0(exec0, dummyApi, BACKGROUND_CONTEXT);
      expect(exec0.command).toBe("rtk git status");

      const prepareExit3 = createRtkBashPrepare({
        binary: binPath,
        env: { FAKE_RTK_MODE: "rewrite-exit-3", FAKE_RTK_LOG: logPath },
      });
      const exec3 = makeBashExecution("ls -la", tmpDir);
      await prepareExit3(exec3, dummyApi, BACKGROUND_CONTEXT);
      expect(exec3.command).toBe("rtk ls -la");

      const prepareExit1 = createRtkBashPrepare({
        binary: binPath,
        env: { FAKE_RTK_MODE: "no-rewrite-exit-1", FAKE_RTK_LOG: logPath },
      });
      const exec1 = makeBashExecution("echo hello", tmpDir);
      await prepareExit1(exec1, dummyApi, BACKGROUND_CONTEXT);
      expect(exec1.command).toBe("echo hello");

      const calls = await readRtkCalls(logPath);
      expect(calls).toHaveLength(3);
      expect(calls[0]!.args).toEqual(["rewrite", "--", "git status"]);
      expect(calls[1]!.args).toEqual(["rewrite", "--", "ls -la"]);
      expect(calls[2]!.args).toEqual(["rewrite", "--", "echo hello"]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("passes through empty exit code 2 and throws on non-empty deny message", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-rtk-deny-"));
    try {
      const { binPath } = await createFakeRtkBinary(tmpDir);

      const prepareEmptyDeny = createRtkBashPrepare({
        binary: binPath,
        env: { FAKE_RTK_MODE: "deny-empty-exit-2" },
      });
      const execEmpty = makeBashExecution("rm -rf /tmp/foo", tmpDir);
      await prepareEmptyDeny(execEmpty, dummyApi, BACKGROUND_CONTEXT);
      expect(execEmpty.command).toBe("rm -rf /tmp/foo");

      const prepareMsgDeny = createRtkBashPrepare({
        binary: binPath,
        env: { FAKE_RTK_MODE: "deny-msg-exit-2" },
      });
      const execMsg = makeBashExecution("dangerous cmd", tmpDir);
      await expect(prepareMsgDeny(execMsg, dummyApi, BACKGROUND_CONTEXT)).rejects.toThrow(
        /Blocked by RTK policy/,
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("skips invocation when disabled or RTK_DISABLED=1 and scrubs RTK_REWRITE_HOST", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-rtk-env-"));
    try {
      const { binPath, logPath } = await createFakeRtkBinary(tmpDir);

      const prepareDisabled = createRtkBashPrepare({
        enabled: false,
        binary: binPath,
        env: { FAKE_RTK_MODE: "rewrite-exit-3", FAKE_RTK_LOG: logPath },
      });
      const execDisabled = makeBashExecution("git status", tmpDir);
      await prepareDisabled(execDisabled, dummyApi, BACKGROUND_CONTEXT);
      expect(execDisabled.command).toBe("git status");

      const prepareOptKill = createRtkBashPrepare({
        binary: binPath,
        env: { FAKE_RTK_MODE: "rewrite-exit-3", FAKE_RTK_LOG: logPath, RTK_DISABLED: "1" },
      });
      const execOptKill = makeBashExecution("git status", tmpDir);
      await prepareOptKill(execOptKill, dummyApi, BACKGROUND_CONTEXT);
      expect(execOptKill.command).toBe("git status");

      const prepareExecKill = createRtkBashPrepare({
        binary: binPath,
        env: {
          FAKE_RTK_MODE: "rewrite-exit-3",
          FAKE_RTK_LOG: logPath,
          RTK_REWRITE_HOST: "openclaw",
        },
      });
      const execWithKill = makeBashExecution("git status", tmpDir, { RTK_DISABLED: "1" });
      await prepareExecKill(execWithKill, dummyApi, BACKGROUND_CONTEXT);
      expect(execWithKill.command).toBe("git status");

      expect(await readRtkCalls(logPath)).toHaveLength(0);

      const execActive = makeBashExecution("git status", tmpDir);
      await prepareExecKill(execActive, dummyApi, BACKGROUND_CONTEXT);
      expect(execActive.command).toBe("rtk git status");

      const calls = await readRtkCalls(logPath);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.hasRewriteHost).toBe(false);
      expect(calls[0]!.telemetryDisabled).toBe("1");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails open and caches ENOENT when binary is missing, and falls back on timeout", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-rtk-fallback-"));
    try {
      const missingBinary = path.join(tmpDir, "does-not-exist-rtk");
      const prepareMissing = createRtkBashPrepare({ binary: missingBinary });

      const execFirst = makeBashExecution("git status", tmpDir);
      await prepareMissing(execFirst, dummyApi, BACKGROUND_CONTEXT);
      expect(execFirst.command).toBe("git status");

      const execSecond = makeBashExecution("ls -la", tmpDir);
      await prepareMissing(execSecond, dummyApi, BACKGROUND_CONTEXT);
      expect(execSecond.command).toBe("ls -la");

      const { binPath } = await createFakeRtkBinary(tmpDir);
      const prepareSlow = createRtkBashPrepare({
        binary: binPath,
        timeoutMs: 50,
        env: { FAKE_RTK_MODE: "sleep" },
      });
      const execSlow = makeBashExecution("git status", tmpDir);
      await prepareSlow(execSlow, dummyApi, BACKGROUND_CONTEXT);
      expect(execSlow.command).toBe("git status");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("rtk end-to-end runner integration", () => {
  let gatewayServer: http.Server;
  let gatewayBaseUrl = "";
  const seenRequests: Array<{ messages: Array<{ role: string; content?: unknown }> }> = [];

  beforeAll(async () => {
    gatewayServer = http.createServer(async (req, res) => {
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) {
          raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        }
        const body = JSON.parse(raw) as {
          model: string;
          messages: Array<{ role: string; content?: unknown }>;
        };
        seenRequests.push({ messages: body.messages });

        const toolMsgs = body.messages.filter((m) => m.role === "tool");
        if (toolMsgs.length === 0) {
          const cmd =
            body.model === "rtk-enabled-model"
              ? "FAKE_TARGET_CMD"
              : 'printf "DIRECT|TEL=%s" "${RTK_TELEMETRY_DISABLED:-UNSET}"';
          sendSse(res, [
            {
              id: "chatcmpl-rtk-1",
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
                        id: "call_rtk_1",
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
              id: "chatcmpl-rtk-1",
              object: "chat.completion.chunk",
              created: 1700000000,
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          ]);
          return;
        }

        const systemText = String(body.messages[0]?.content ?? "");
        const lastToolText = JSON.stringify(toolMsgs[toolMsgs.length - 1]?.content ?? "");
        const hasGuidance = systemText.includes(RTK_AGENT_GUIDANCE);
        sendSse(res, [
          {
            id: "chatcmpl-rtk-2",
            object: "chat.completion.chunk",
            created: 1700000001,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  content: `hasGuidance=${hasGuidance}; tool=${lastToolText}`,
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: "chatcmpl-rtk-2",
            object: "chat.completion.chunk",
            created: 1700000001,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          },
        ]);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      gatewayServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = gatewayServer.address() as { port: number };
    gatewayBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
  });

  it("rewrites bash commands via rtk and injects guidance when enabled, and skips when rtkEnabled=false", async () => {
    const fixtureEnabled = await createRepoFixture("pi-bot-rtk-e2e-on-");
    const fixtureDisabled = await createRepoFixture("pi-bot-rtk-e2e-off-");
    try {
      const rtkDir = path.join(fixtureEnabled.tmpDir, "bin");
      await fs.mkdir(rtkDir, { recursive: true });
      const { binPath, logPath } = await createFakeRtkBinary(rtkDir);

      const resEnabled = await executeAgentTask(
        makeTaskPayload(fixtureEnabled, gatewayBaseUrl, "rtk-enabled-model", "req-rtk-on", true),
        {
          magpieGatewayKey: "gk-rtk",
          railpackOutDir: fixtureEnabled.railpackOutDir,
          rtk: {
            binary: binPath,
            env: {
              FAKE_RTK_MODE: "e2e-rewrite",
              FAKE_RTK_LOG: logPath,
            },
          },
        },
      );

      expect(resEnabled.success).toBe(true);
      expect(resEnabled.response).toContain("hasGuidance=true");
      expect(resEnabled.response).toContain("REWRITTEN_RAN|TEL=1");
      const callsOn = await readRtkCalls(logPath);
      expect(callsOn).toHaveLength(1);
      expect(callsOn[0]!.args).toEqual(["rewrite", "--", "FAKE_TARGET_CMD"]);
      expect(callsOn[0]!.telemetryDisabled).toBe("1");

      const logDisabled = path.join(fixtureDisabled.tmpDir, "rtk-disabled.jsonl");
      const resDisabled = await executeAgentTask(
        makeTaskPayload(fixtureDisabled, gatewayBaseUrl, "rtk-disabled-model", "req-rtk-off", false),
        {
          magpieGatewayKey: "gk-rtk",
          railpackOutDir: fixtureDisabled.railpackOutDir,
          rtk: {
            binary: binPath,
            env: {
              FAKE_RTK_MODE: "e2e-rewrite",
              FAKE_RTK_LOG: logDisabled,
            },
          },
        },
      );

      expect(resDisabled.success).toBe(true);
      expect(resDisabled.response).toContain("hasGuidance=false");
      expect(resDisabled.response).toContain("DIRECT|TEL=1");
      expect(await readRtkCalls(logDisabled)).toHaveLength(0);
    } finally {
      await fs.rm(fixtureEnabled.tmpDir, { recursive: true, force: true });
      await fs.rm(fixtureDisabled.tmpDir, { recursive: true, force: true });
    }
  });
});
