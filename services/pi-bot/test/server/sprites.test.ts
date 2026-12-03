import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { APIError, ExecError, FilesystemError, type Sprite, type SpritesClient } from "@fly/sprites";
import { describe, expect, it } from "vitest";

import {
  extractFly6pnHost,
  FlySpriteBackend,
  FlySpriteInstance,
  installSpriteToolkit,
  repoLabelForSprite,
  spriteNameForRepo,
  waitForFly6pnReady,
  type SpriteExecOptions,
  type SpriteExecOutput,
  type SpriteInstance,
} from "../../src/server/sprites.js";

function makeCheckpointStream(
  messages: Array<{ type: string; data?: string; error?: string }>,
  options: { hangAfter?: boolean } = {},
) {
  let closed = false;
  let releaseHang: (() => void) | undefined;
  return {
    get closed() {
      return closed;
    },
    close() {
      closed = true;
      releaseHang?.();
    },
    async *[Symbol.asyncIterator]() {
      for (const msg of messages) {
        if (closed) return;
        yield msg;
      }
      if (options.hangAfter && !closed) {
        await new Promise<void>((resolve) => {
          releaseHang = resolve;
        });
      }
    },
  };
}

describe("Sprites adapter & toolkit", () => {
  it("derives DNS-safe deterministic names and <=63 char repo labels", () => {
    const longRepo = "Very-Long-Organization-Name/Even-Longer-Repository-Name-That-Exceeds-Limits";
    const name = spriteNameForRepo(longRepo);
    expect(name.length).toBeLessThanOrEqual(63);
    expect(name).toMatch(/^pi-[a-z0-9-]+-[0-9a-f]{8}$/);
    expect(spriteNameForRepo(longRepo)).toBe(spriteNameForRepo(longRepo.toLowerCase()));

    const label = repoLabelForSprite(longRepo);
    expect(label.length).toBeLessThanOrEqual(63);
    expect(label.startsWith("repo:")).toBe(true);
    expect(label).not.toMatch(/[A-Z]/);
  });

  it("handles ExecError as normal SpriteExecOutput and scrubs env= URL secrets on transport errors", async () => {
    const execCalls: Array<{ file: string; args: string[] }> = [];
    let nextExecBehavior: "nonzero" | "ws-error" = "nonzero";

    const mockSdkSprite = {
      name: "pi-acme-app-12345678",
      async execFile(file: string, args: string[]) {
        execCalls.push({ file, args });
        if (nextExecBehavior === "nonzero") {
          throw new ExecError("Command failed with exit code 2", {
            exitCode: 2,
            stdout: "out-text",
            stderr: "err-text",
          });
        }
        throw new Error(
          "WebSocket closed before open: code=1006 (url: wss://api.sprites.dev/v1/sprites/x/exec?env=MAGPIE_GATEWAY_KEY%3Dcustom-secret-999&env=GITHUB_TOKEN%3Dghs_abc123&stdin=true)",
        );
      },
    } as unknown as Sprite;

    const instance = new FlySpriteInstance(mockSdkSprite);

    const execOut = await instance.exec("echo 'hello world'");
    expect(execCalls[0]).toEqual({ file: "bash", args: ["-lc", "echo 'hello world'"] });
    expect(execOut).toEqual({ exitCode: 2, stdout: "out-text", stderr: "err-text" });

    const execFileOut = await instance.execFile("node", ["runner.mjs"]);
    expect(execCalls[1]).toEqual({ file: "node", args: ["runner.mjs"] });
    expect(execFileOut).toEqual({ exitCode: 2, stdout: "out-text", stderr: "err-text" });

    nextExecBehavior = "ws-error";
    let caughtMsg = "";
    try {
      await instance.execFile("node", ["runner.mjs"]);
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toContain("env=[REDACTED]");
    expect(caughtMsg).not.toContain("custom-secret-999");
    expect(caughtMsg).not.toContain("ghs_abc123");
  });

  it("writes directly without mkdir, reads directly without exists, and returns null only on ENOENT", async () => {
    let mkdirCalls = 0;
    let existsCalls = 0;
    let readBehavior: "ok" | "enoent" | "eio" = "ok";

    const mockSdkSprite = {
      name: "pi-acme-app-12345678",
      filesystem() {
        return {
          async mkdir() {
            mkdirCalls += 1;
          },
          async exists() {
            existsCalls += 1;
            return true;
          },
          async writeFile() {},
          async readFile() {
            if (readBehavior === "enoent") {
              throw new FilesystemError("missing", "ENOENT", "/a", "read");
            }
            if (readBehavior === "eio") {
              throw new FilesystemError("io fail", "EIO", "/a", "read");
            }
            return Buffer.from("hello", "utf8");
          },
        };
      },
    } as unknown as Sprite;

    const instance = new FlySpriteInstance(mockSdkSprite);
    await instance.writeFile("/var/lib/pi-bot/task.json", "{}", 0o644);
    expect(mkdirCalls).toBe(0);

    expect((await instance.readFile("/a"))?.toString("utf8")).toBe("hello");
    expect(existsCalls).toBe(0);

    readBehavior = "enoent";
    expect(await instance.readFile("/a")).toBeNull();

    readBehavior = "eio";
    await expect(instance.readFile("/a")).rejects.toThrow(/io fail/);
  });

  it("ignores vN tokens in info logs, falls back to listCheckpoints, and enforces stream timeouts", async () => {
    const hangingCheckpointStream = makeCheckpointStream([{ type: "info", data: "node v24 ready" }], {
      hangAfter: true,
    });
    const infoWithV24Stream = makeCheckpointStream([{ type: "info", data: "building node v24 image" }]);
    const jsonCheckpointStream = makeCheckpointStream([
      { type: "complete", data: JSON.stringify({ checkpoint_id: "v9" }) },
    ]);
    const errorRestoreStream = makeCheckpointStream([{ type: "error", error: "corrupt snapshot" }]);
    const hangingRestoreStream = makeCheckpointStream([{ type: "info", data: "restoring..." }], {
      hangAfter: true,
    });

    let cpMode: "v24-info" | "json" | "hang" = "v24-info";
    let restoreMode: "error" | "hang" = "error";

    const mockSdkSprite = {
      name: "pi-acme-app-12345678",
      async createCheckpoint() {
        if (cpMode === "v24-info") return infoWithV24Stream;
        if (cpMode === "json") return jsonCheckpointStream;
        return hangingCheckpointStream;
      },
      async listCheckpoints() {
        return [
          { id: "v3", createTime: new Date(1000), comment: "my-comment" },
          { id: "v5", createTime: new Date(2000), comment: "my-comment" },
        ];
      },
      async restoreCheckpoint() {
        return restoreMode === "error" ? errorRestoreStream : hangingRestoreStream;
      },
    } as unknown as Sprite;

    const instance = new FlySpriteInstance(mockSdkSprite, {
      fsTimeoutMs: 50,
      checkpointTimeoutMs: 50,
    });

    // Must NOT return "v24" from info log; must look up newest matching comment ("v5")
    expect(await instance.createCheckpoint("my-comment")).toBe("v5");

    cpMode = "json";
    expect(await instance.createCheckpoint("my-comment")).toBe("v9");

    cpMode = "hang";
    await expect(instance.createCheckpoint("my-comment")).rejects.toThrow(/timed out/);
    expect(hangingCheckpointStream.closed).toBe(true);

    restoreMode = "error";
    await expect(instance.restoreCheckpoint("v5")).rejects.toThrow(/corrupt snapshot/);

    restoreMode = "hang";
    await expect(instance.restoreCheckpoint("v5")).rejects.toThrow(/timed out/);
    expect(hangingRestoreStream.closed).toBe(true);
  });

  it("distinguishes 404 from other errors containing 'not found' and handles 409 create race", async () => {
    let getBehavior: "404" | "403-not-found" | "race-then-ok" = "404";
    let createCalls = 0;
    let createLabels: string[] = [];
    let getCalls = 0;

    const fakeSprite = { name: "pi-acme-app-12345678" } as unknown as Sprite;
    const mockClient = {
      async getSprite() {
        getCalls += 1;
        if (getBehavior === "404") {
          throw new APIError("Sprite not found", { statusCode: 404 });
        }
        if (getBehavior === "403-not-found") {
          throw new APIError("Organization not found or forbidden", { statusCode: 403 });
        }
        if (getBehavior === "race-then-ok" && getCalls === 1) {
          throw new APIError("Sprite not found", { statusCode: 404 });
        }
        return fakeSprite;
      },
      async createSprite(_name: string, opts: { labels?: string[] }) {
        createCalls += 1;
        createLabels = opts.labels ?? [];
        if (getBehavior === "race-then-ok") {
          throw new APIError("Already exists", { statusCode: 409 });
        }
        return fakeSprite;
      },
    } as unknown as SpritesClient;

    const backend = new FlySpriteBackend("tok", undefined, mockClient);

    const res1 = await backend.ensureSprite("Acme/My-Very-Long-Repository-Name-That-Should-Clamp-Cleanly");
    expect(res1.created).toBe(true);
    expect(createCalls).toBe(1);
    expect(createLabels[0]).toBe("managed-by:pi-bot");
    expect(createLabels[1]!.length).toBeLessThanOrEqual(63);

    getBehavior = "403-not-found";
    await expect(backend.ensureSprite("acme/app")).rejects.toThrow(/Organization not found/);

    getBehavior = "race-then-ok";
    getCalls = 0;
    const res2 = await backend.ensureSprite("acme/app");
    expect(res2.created).toBe(false);
    expect(getCalls).toBe(2);
  });

  it("installs toolkit using package.json versions, symlinks node, handles sudo railpack, and surfaces non-zero exit", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-toolkit-"));
    const runnerPath = path.join(tmpDir, "runner.mjs");
    await fs.writeFile(runnerPath, "console.log('ok');", "utf8");

    const pkgRaw = await fs.readFile(path.resolve(import.meta.dirname, "../../package.json"), "utf8");
    const pkgJson = JSON.parse(pkgRaw) as { dependencies: Record<string, string> };

    const written = new Map<string, string>();
    const execCommands: string[] = [];
    let failNpmInstall = false;

    const fakeSprite: SpriteInstance = {
      name: "pi-test",
      async mkdir() {},
      async writeFile(remotePath, data) {
        written.set(remotePath, typeof data === "string" ? data : data.toString("utf8"));
      },
      async readFile() {
        return null;
      },
      async listCheckpoints() {
        return [];
      },
      async createCheckpoint() {
        return "v1";
      },
      async restoreCheckpoint() {},
      async execFile() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async exec(command: string, _opts?: SpriteExecOptions): Promise<SpriteExecOutput> {
        execCommands.push(command);
        if (failNpmInstall && command.includes("npm install")) {
          return { exitCode: 1, stdout: "", stderr: "network error installing pi-durable" };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    };

    await installSpriteToolkit(fakeSprite, runnerPath);

    const runtimePkg = JSON.parse(written.get("/opt/pi-bot/package.json") ?? "{}") as {
      dependencies: Record<string, string>;
    };
    expect(runtimePkg.dependencies["@earendil-works/pi-durable"]).toBe(
      pkgJson.dependencies["@earendil-works/pi-durable"],
    );
    expect(execCommands[0]).toContain("ln -sf \"$MISE_NODE\" /usr/local/bin/node");
    expect(execCommands[0]).toContain("curl -fsSL https://railpack.com/install.sh | sudo sh");
    expect(execCommands[0]).toContain("https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh");
    expect(execCommands[0]).toContain('ln -sf "$RTK_BIN" /usr/local/bin/rtk');
    expect(written.has("/opt/pi-bot/sprites-fly6pn-install.sh")).toBe(true);
    const fly6pnCmd = execCommands.find((cmd) => cmd.includes("sprites-fly6pn-install.sh"));
    expect(fly6pnCmd).toBeDefined();
    expect(fly6pnCmd).toContain('if [ -s "$HOME/.fly6pn/fly0.conf" ] && [ -s "$HOME/.fly6pn/peer.env" ]; then');
    expect(fly6pnCmd).toContain("replace_peer=0");
    expect(fly6pnCmd).toContain("replace_peer=1");
    expect(fly6pnCmd).toContain('FLY6PN_REPLACE_PEER="$replace_peer"');
    expect(fly6pnCmd).not.toContain("FLY6PN_REPLACE_PEER=1");

    failNpmInstall = true;
    await expect(installSpriteToolkit(fakeSprite, runnerPath)).rejects.toThrow(
      /network error installing pi-durable/,
    );

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("extracts Fly6PN hosts and waits for tunnel and split-DNS readiness only on 6PN URLs", async () => {
    expect(extractFly6pnHost("http://magpie-gateway.flycast")).toBe("magpie-gateway.flycast");
    expect(extractFly6pnHost("http://my-app.internal:8080/v1")).toBe("my-app.internal");
    expect(extractFly6pnHost("https://db.flympg.net")).toBe("db.flympg.net");
    expect(extractFly6pnHost("https://flympg.net")).toBe("flympg.net");
    expect(extractFly6pnHost("https://api.example.com")).toBeNull();
    expect(extractFly6pnHost("http://127.0.0.1:8080")).toBeNull();
    expect(extractFly6pnHost("http://sprite.internal")).toBeNull();
    expect(extractFly6pnHost("http://foo.sprite.internal")).toBeNull();
    expect(extractFly6pnHost("not a valid url")).toBeNull();

    const execFileCalls: Array<{
      file: string;
      args: readonly string[];
      options?: SpriteExecOptions;
    }> = [];
    let readyMode: "ok" | "transient-then-ok" | "timeout" = "ok";

    const fakeSprite: SpriteInstance = {
      name: "pi-test",
      async mkdir() {},
      async writeFile() {},
      async readFile() {
        return null;
      },
      async listCheckpoints() {
        return [];
      },
      async createCheckpoint() {
        return "v1";
      },
      async restoreCheckpoint() {},
      async execFile(
        file: string,
        args: readonly string[],
        options?: SpriteExecOptions,
      ): Promise<SpriteExecOutput> {
        execFileCalls.push({ file, args, ...(options ? { options } : {}) });
        if (readyMode === "transient-then-ok" && execFileCalls.length === 1) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "",
          };
        }
        if (readyMode === "timeout") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "Fly6PN not ready for magpie-gateway.flycast after 5s (latest_handshake=0)",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async exec(): Promise<SpriteExecOutput> {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    await waitForFly6pnReady(fakeSprite, "https://api.example.com");
    await waitForFly6pnReady(fakeSprite, "http://sprite.internal");
    expect(execFileCalls).toHaveLength(0);

    await waitForFly6pnReady(fakeSprite, "http://magpie-gateway.flycast", { timeoutSeconds: 5 });
    expect(execFileCalls).toHaveLength(1);
    expect(execFileCalls[0]?.file).toBe("bash");
    expect(execFileCalls[0]?.args[0]).toBe("-c");
    expect(execFileCalls[0]?.args[1]).toContain("sprite-env services start");
    expect(execFileCalls[0]?.args[1]).toContain("export PATH=");
    expect(execFileCalls[0]?.options?.env).toEqual({
      FLY6PN_TARGET_HOST: "magpie-gateway.flycast",
      FLY6PN_WAIT_SECONDS: "5",
    });

    execFileCalls.length = 0;
    readyMode = "transient-then-ok";
    await waitForFly6pnReady(fakeSprite, "http://magpie-gateway.flycast", {
      timeoutSeconds: 5,
      retryDelayMs: 0,
    });
    expect(execFileCalls).toHaveLength(2);

    execFileCalls.length = 0;
    readyMode = "timeout";
    await expect(
      waitForFly6pnReady(fakeSprite, "http://magpie-gateway.flycast", {
        timeoutSeconds: 5,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/Fly6PN tunnel\/DNS did not become ready for magpie-gateway\.flycast/);
    expect(execFileCalls).toHaveLength(1);
  });

  it("starts and manages detachable sessions without killing on disconnect and scrubs secrets", async () => {
    class MockCommand extends EventEmitter {
      closed = false;
      killed = false;
      close(): void {
        this.closed = true;
      }
      kill(): void {
        this.killed = true;
      }
    }

    let currentSessions: Array<{ id: string | number; command: string; isActive: boolean }> = [
      { id: "existing-1", command: "sleep 10", isActive: true },
    ];
    let lastCmd: MockCommand | undefined;
    let createMode: "session-info" | "list-fallback" | "numeric-bash" | "ws-error" = "session-info";
    const killCalls: Array<{ id: string; signal?: string; timeout?: string }> = [];

    const mockSdkSprite = {
      name: "pi-acme-async-1234",
      createSession(
        file: string,
        args: string[],
        _options?: Record<string, unknown>,
      ) {
        const cmd = new MockCommand();
        lastCmd = cmd;
        queueMicrotask(() => {
          if (createMode === "ws-error") {
            cmd.emit(
              "error",
              new Error(
                "WebSocket error (url: wss://api.sprites.dev/v1/sprites/x/exec?env=PI_BOT_CALLBACK_TOKEN%3Dcbsecret123)",
              ),
            );
            return;
          }
          cmd.emit("spawn");
          if (createMode === "session-info") {
            cmd.emit("message", { type: "session_info", id: "sess-from-msg" });
          } else if (createMode === "numeric-bash") {
            currentSessions = [
              ...currentSessions,
              { id: 59, command: `${file} ${args.join(" ")}`, isActive: false },
            ];
          } else {
            currentSessions = [
              ...currentSessions,
              { id: "sess-from-list", command: `${file} ${args.join(" ")}`, isActive: true },
            ];
          }
        });
        return cmd;
      },
      async listSessions() {
        return currentSessions;
      },
      async killSession(sessionId: string, signal?: string, timeout?: string) {
        killCalls.push({ id: sessionId, signal, timeout });
        return {
          close() {},
          async *[Symbol.asyncIterator]() {
            yield { type: "complete" };
          },
        };
      },
    } as unknown as Sprite;

    const instance = new FlySpriteInstance(mockSdkSprite);

    const started1 = await instance.startDetachedSession("node", ["/opt/pi-bot/runner.mjs", "run-task"], {
      cwd: "/workspace/repo",
      env: { PI_BOT_CALLBACK_TOKEN: "cbsecret123" },
      maxRunAfterDisconnect: "720s",
    });
    expect(started1.sessionId).toBe("sess-from-msg");
    expect(lastCmd?.closed).toBe(true);
    expect(lastCmd?.killed).toBe(false);

    createMode = "list-fallback";
    const started2 = await instance.startDetachedSession("node", ["/opt/pi-bot/runner.mjs", "run-task"]);
    expect(started2.sessionId).toBe("sess-from-list");
    expect(lastCmd?.closed).toBe(true);
    expect(lastCmd?.killed).toBe(false);

    createMode = "numeric-bash";
    const started3 = await instance.startDetachedSession("bash", [
      "-c",
      "exec node /opt/pi-bot/runner.mjs run-task /var/lib/pi-bot/task.json",
    ]);
    expect(started3.sessionId).toBe("59");

    const listed = await instance.listSessions();
    expect(listed).toEqual(
      currentSessions.map((s) => ({ ...s, id: String(s.id) })),
    );

    await instance.killSession("sess-from-list", "SIGTERM", "5s");
    expect(killCalls).toEqual([{ id: "sess-from-list", signal: "SIGTERM", timeout: "5s" }]);

    createMode = "ws-error";
    let caught = "";
    try {
      await instance.startDetachedSession("node", ["runner.mjs"]);
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain("env=[REDACTED]");
    expect(caught).not.toContain("cbsecret123");
  });
});
