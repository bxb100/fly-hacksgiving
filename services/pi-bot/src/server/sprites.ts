import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  APIError,
  ExecError,
  FilesystemError,
  Sprite,
  SpritesClient,
  type ExecResult,
} from "@fly/sprites";

import { redactSensitiveText } from "../shared/http.js";

const DEFAULT_FS_TIMEOUT_MS = 60_000;
const DEFAULT_CHECKPOINT_TIMEOUT_MS = 5 * 60_000;

/** Bump when the Sprite Fly6PN bootstrap changes so existing base checkpoints rebuild. */
export const FLY6PN_SETUP_VERSION = "1";
/** Bump when the Sprite rtk installation changes so existing base checkpoints rebuild. */
export const RTK_SETUP_VERSION = "1";

const DEFAULT_RUNTIME_DEPS: Readonly<Record<string, string>> = {
  "@earendil-works/chord": "1.7.0",
  "@earendil-works/pi-ai": "1.7.0",
  "@earendil-works/pi-durable": "1.7.0",
};

export interface SpriteExecOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SpriteExecOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SpriteDetachedSessionOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly maxRunAfterDisconnect?: string;
  readonly startTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SpriteSessionInfo {
  readonly id: string;
  readonly command: string;
  readonly isActive: boolean;
}

export interface SpriteCheckpointInfo {
  readonly id: string;
  readonly createTime: Date;
  readonly comment?: string;
  readonly isAuto?: boolean;
}

export interface SpriteInstance {
  readonly name: string;
  exec(command: string, options?: SpriteExecOptions): Promise<SpriteExecOutput>;
  execFile(file: string, args: readonly string[], options?: SpriteExecOptions): Promise<SpriteExecOutput>;
  startDetachedSession?(
    file: string,
    args: readonly string[],
    options?: SpriteDetachedSessionOptions,
  ): Promise<{ readonly sessionId: string }>;
  listSessions?(): Promise<readonly SpriteSessionInfo[]>;
  killSession?(sessionId: string, signal?: string, timeout?: string): Promise<void>;
  writeFile(remotePath: string, data: string | Buffer, mode?: number): Promise<void>;
  readFile(remotePath: string): Promise<Buffer | null>;
  mkdir(remotePath: string): Promise<void>;
  listCheckpoints(): Promise<readonly SpriteCheckpointInfo[]>;
  createCheckpoint(comment: string): Promise<string>;
  restoreCheckpoint(checkpointId: string): Promise<void>;
}

export interface SpriteBackend {
  ensureSprite(repoFullName: string): Promise<{ sprite: SpriteInstance; created: boolean }>;
}

export interface FlySpriteInstanceOptions {
  readonly fsTimeoutMs?: number;
  readonly checkpointTimeoutMs?: number;
}

/**
 * Derive a deterministic, DNS-safe Sprite name (`<= 63` chars) for a repository.
 */
export function spriteNameForRepo(repoFullName: string): string {
  const hash = createHash("sha256")
    .update(repoFullName.toLowerCase())
    .digest("hex")
    .slice(0, 8);
  const slug = repoFullName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  const safeSlug = slug || "repo";
  return `pi-${safeSlug}-${hash}`;
}

/**
 * Derive a normalized Sprite label (`<= 63` chars) for `repo:<owner>/<repo>`.
 */
export function repoLabelForSprite(repoFullName: string): string {
  const normalized = repoFullName
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 58);
  return `repo:${normalized || "repo"}`;
}

function toStringOutput(val: string | Buffer): string {
  return typeof val === "string" ? val : val.toString("utf8");
}

function normalizeExecResult(res: ExecResult): SpriteExecOutput {
  return {
    exitCode: res.exitCode,
    stdout: toStringOutput(res.stdout),
    stderr: toStringOutput(res.stderr),
  };
}

function scrubExecError(error: unknown): Error {
  if (error instanceof Error) {
    const scrubbed = new Error(redactSensitiveText(error.message), { cause: error.cause });
    scrubbed.name = error.name;
    return scrubbed;
  }
  return new Error(redactSensitiveText(String(error)));
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await promise;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // Ignore cleanup errors on timeout
      }
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function isEnoentError(error: unknown): boolean {
  if (error instanceof FilesystemError) {
    return error.code === "ENOENT";
  }
  if (error && typeof error === "object") {
    const err = error as { code?: unknown };
    return err.code === "ENOENT";
  }
  return false;
}

export class FlySpriteInstance implements SpriteInstance {
  readonly name: string;
  private readonly sprite: Sprite;
  private readonly fsTimeoutMs: number;
  private readonly checkpointTimeoutMs: number;

  constructor(sprite: Sprite, options: FlySpriteInstanceOptions = {}) {
    this.sprite = sprite;
    this.name = sprite.name;
    this.fsTimeoutMs = options.fsTimeoutMs ?? DEFAULT_FS_TIMEOUT_MS;
    this.checkpointTimeoutMs = options.checkpointTimeoutMs ?? DEFAULT_CHECKPOINT_TIMEOUT_MS;
  }

  private async runExecFile(
    file: string,
    args: readonly string[],
    options?: SpriteExecOptions,
  ): Promise<SpriteExecOutput> {
    try {
      const res = await this.sprite.execFile(file, [...args], {
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.env ? { env: options.env } : {}),
        ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
        maxBuffer: 16 * 1024 * 1024,
      });
      return normalizeExecResult(res);
    } catch (error) {
      if (error instanceof ExecError) {
        return normalizeExecResult(error.result);
      }
      throw scrubExecError(error);
    }
  }

  async exec(command: string, options?: SpriteExecOptions): Promise<SpriteExecOutput> {
    // `Sprite.exec` splits the command on whitespace without honoring shell quoting.
    // Wrap the full command in a shell so multi-line scripts and operators work.
    return await this.runExecFile("bash", ["-lc", command], options);
  }

  async execFile(
    file: string,
    args: readonly string[],
    options?: SpriteExecOptions,
  ): Promise<SpriteExecOutput> {
    return await this.runExecFile(file, args, options);
  }

  async listSessions(): Promise<readonly SpriteSessionInfo[]> {
    const sessions = await withTimeout(
      this.sprite.listSessions(),
      this.fsTimeoutMs,
      `Sprite listSessions (${this.name})`,
    );
    return sessions.map((s) => ({
      id: String(s.id),
      command: s.command,
      isActive: Boolean(s.isActive),
    }));
  }

  async killSession(
    sessionId: string,
    signal = "SIGTERM",
    timeout = "10s",
  ): Promise<void> {
    let stream: Awaited<ReturnType<Sprite["killSession"]>> | undefined;
    try {
      stream = await withTimeout(
        this.sprite.killSession(sessionId, signal, timeout),
        this.fsTimeoutMs,
        `Sprite killSession (${this.name}, ${sessionId})`,
      );
      await withTimeout(
        (async () => {
          for await (const _evt of stream) {
            // Drain kill progress until the stream completes.
          }
        })(),
        this.fsTimeoutMs,
        `Sprite killSession stream (${this.name}, ${sessionId})`,
        () => stream?.close(),
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        return;
      }
      throw scrubExecError(error);
    } finally {
      stream?.close();
    }
  }

  async startDetachedSession(
    file: string,
    args: readonly string[],
    options?: SpriteDetachedSessionOptions,
  ): Promise<{ readonly sessionId: string }> {
    if (options?.signal?.aborted) {
      throw scrubExecError(new Error("Detached session start aborted"));
    }

    const beforeIds = new Set(
      (await this.listSessions().catch(() => [])).map((s) => String(s.id)),
    );
    const startTimeoutMs = options?.startTimeoutMs ?? 30_000;

    const cmd = this.sprite.createSession(file, [...args], {
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.env ? { env: options.env } : {}),
      ...(options?.maxRunAfterDisconnect
        ? { maxRunAfterDisconnect: options.maxRunAfterDisconnect }
        : {}),
    });

    let capturedSessionId: string | undefined;
    let exitedCode: number | undefined;
    let resolveSessionInfoWait: (() => void) | undefined;
    let postSpawnError: unknown;

    const normalizeSessionId = (raw: unknown): string | undefined => {
      if (typeof raw === "string" && raw.trim().length > 0) {
        return raw.trim();
      }
      if (typeof raw === "number" && Number.isFinite(raw)) {
        return String(raw);
      }
      return undefined;
    };

    const onMessage = (msg: unknown): void => {
      if (!msg || typeof msg !== "object") return;
      const obj = msg as { type?: unknown; session_id?: unknown; id?: unknown };
      const sid =
        normalizeSessionId(obj.session_id) ??
        (obj.type === "session_info" ? normalizeSessionId(obj.id) : undefined);
      if (sid) {
        capturedSessionId = sid;
        resolveSessionInfoWait?.();
      }
    };
    const onLateError = (err: unknown): void => {
      postSpawnError = err;
      resolveSessionInfoWait?.();
    };
    cmd.on("message", onMessage);

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;

        const cleanup = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          options?.signal?.removeEventListener("abort", onAbort);
          cmd.off("spawn", onSpawn);
          cmd.off("error", onError);
          cmd.off("exit", onEarlyExit);
        };

        const finishResolve = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          cmd.on("error", onLateError);
          resolve();
        };

        const finishReject = (err: unknown): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(scrubExecError(err));
        };

        const onSpawn = (): void => {
          finishResolve();
        };

        const onError = (err: unknown): void => {
          finishReject(err);
        };

        const onEarlyExit = (code: number): void => {
          exitedCode = code;
          if (code !== 0) {
            finishReject(new Error(`Detached session exited immediately with code ${code}`));
            return;
          }
          finishResolve();
        };

        const onAbort = (): void => {
          finishReject(new Error("Detached session start aborted"));
        };

        timer = setTimeout(() => {
          finishReject(
            new Error(`Sprite startDetachedSession timed out after ${startTimeoutMs}ms`),
          );
        }, startTimeoutMs);
        timer.unref?.();

        options?.signal?.addEventListener("abort", onAbort, { once: true });
        cmd.on("spawn", onSpawn);
        cmd.on("error", onError);
        cmd.on("exit", onEarlyExit);
      });

      if (!capturedSessionId && exitedCode === undefined) {
        await new Promise<void>((resolve) => {
          let waitTimer: NodeJS.Timeout | undefined;
          const finish = (): void => {
            if (waitTimer !== undefined) clearTimeout(waitTimer);
            resolveSessionInfoWait = undefined;
            cmd.off("exit", onExitWhileWaiting);
            resolve();
          };
          const onExitWhileWaiting = (code: number): void => {
            exitedCode = code;
            finish();
          };
          resolveSessionInfoWait = finish;
          cmd.on("exit", onExitWhileWaiting);
          waitTimer = setTimeout(finish, 1_500);
          waitTimer.unref?.();
        });
      }

      if (!capturedSessionId) {
        const findNewSession = async (): Promise<string | undefined> => {
          const sessions = await this.listSessions().catch(() => []);
          const candidates = sessions.filter((s) => !beforeIds.has(String(s.id)));
          const matching = candidates.filter(
            (s) =>
              s.command.includes("runner.mjs") ||
              s.command.includes(file),
          );
          const picked =
            matching.find((s) => s.isActive) ??
            matching[0] ??
            candidates.find((s) => s.isActive) ??
            candidates[0];
          return picked ? String(picked.id) : undefined;
        };

        capturedSessionId = await findNewSession();
        if (!capturedSessionId && exitedCode === undefined) {
          await sleep(300);
          capturedSessionId = await findNewSession();
        }
      }

      if (!capturedSessionId) {
        if (exitedCode === 0) {
          return { sessionId: `completed-${Date.now()}` };
        }
        if (postSpawnError) {
          throw scrubExecError(postSpawnError);
        }
        throw new Error(
          exitedCode !== undefined
            ? `Detached session exited immediately with code ${exitedCode}`
            : `Unable to resolve detached session ID on Sprite ${this.name}`,
        );
      }

      return { sessionId: capturedSessionId };
    } finally {
      cmd.off("message", onMessage);
      cmd.off("error", onLateError);
      // Close only the WebSocket connection; never call `cmd.kill()`, which would terminate the remote session.
      cmd.close();
    }
  }

  async listCheckpoints(): Promise<readonly SpriteCheckpointInfo[]> {
    return await withTimeout(
      this.sprite.listCheckpoints(),
      this.fsTimeoutMs,
      `Sprite listCheckpoints (${this.name})`,
    );
  }

  async mkdir(remotePath: string): Promise<void> {
    await withTimeout(
      this.sprite.filesystem("/").mkdir(remotePath, { recursive: true }),
      this.fsTimeoutMs,
      `Sprite mkdir ${remotePath}`,
    );
  }

  async writeFile(remotePath: string, data: string | Buffer, mode?: number): Promise<void> {
    // SDK `writeFile` sets `mkdirParents=true`; avoid redundant `mkdir` (which leaves/deletes `.keep` files).
    const fsClient = this.sprite.filesystem("/");
    await withTimeout(
      fsClient.writeFile(
        remotePath,
        data,
        mode !== undefined ? { mode } : undefined,
      ),
      this.fsTimeoutMs,
      `Sprite writeFile ${remotePath}`,
    );
  }

  async readFile(remotePath: string): Promise<Buffer | null> {
    const fsClient = this.sprite.filesystem("/");
    try {
      return await withTimeout(
        fsClient.readFile(remotePath, null),
        this.fsTimeoutMs,
        `Sprite readFile ${remotePath}`,
      );
    } catch (error) {
      if (isEnoentError(error)) {
        return null;
      }
      throw error;
    }
  }

  async createCheckpoint(comment: string): Promise<string> {
    const stream = await withTimeout(
      this.sprite.createCheckpoint(comment),
      this.fsTimeoutMs,
      `Sprite createCheckpoint init (${this.name})`,
    );

    let parsedId: string | undefined;
    let streamError: string | undefined;

    try {
      await withTimeout(
        (async () => {
          for await (const msg of stream) {
            if (msg.type === "error") {
              streamError = msg.error ?? msg.data ?? "Checkpoint stream reported an error";
            }
            if (msg.data) {
              try {
                const obj = JSON.parse(msg.data) as { id?: string; checkpoint_id?: string };
                if (typeof obj.id === "string") {
                  parsedId = obj.id;
                } else if (typeof obj.checkpoint_id === "string") {
                  parsedId = obj.checkpoint_id;
                }
              } catch {
                // Non-JSON log line; fall back to `listCheckpoints()` below instead of guessing from text.
              }
            }
          }
        })(),
        this.checkpointTimeoutMs,
        `Sprite createCheckpoint stream (${this.name})`,
        () => stream.close(),
      );
    } finally {
      stream.close();
    }

    if (streamError) {
      throw new Error(`Sprite checkpoint failed for ${this.name}: ${streamError}`);
    }

    if (parsedId) {
      return parsedId;
    }

    const checkpoints = await this.listCheckpoints();
    const matching = checkpoints
      .filter((cp) => cp.comment === comment)
      .sort((a, b) => b.createTime.getTime() - a.createTime.getTime());
    const newest = matching[0];
    if (!newest) {
      throw new Error(
        `No checkpoint with comment "${comment}" returned after creating checkpoint on ${this.name}`,
      );
    }
    return newest.id;
  }

  async restoreCheckpoint(checkpointId: string): Promise<void> {
    const stream = await withTimeout(
      this.sprite.restoreCheckpoint(checkpointId),
      this.fsTimeoutMs,
      `Sprite restoreCheckpoint init (${this.name})`,
    );

    let streamError: string | undefined;
    try {
      await withTimeout(
        (async () => {
          for await (const msg of stream) {
            if (msg.type === "error") {
              streamError = msg.error ?? msg.data ?? "Restore stream reported an error";
            }
          }
        })(),
        this.checkpointTimeoutMs,
        `Sprite restoreCheckpoint stream (${this.name}, ${checkpointId})`,
        () => stream.close(),
      );
    } finally {
      stream.close();
    }

    if (streamError) {
      throw new Error(
        `Sprite restore failed for ${this.name} (${checkpointId}): ${streamError}`,
      );
    }
  }
}

function getHttpErrorStatus(error: unknown): number | undefined {
  if (error instanceof APIError) {
    return error.statusCode;
  }
  if (!error || typeof error !== "object") return undefined;
  const err = error as { status?: unknown; statusCode?: unknown };
  if (typeof err.statusCode === "number") return err.statusCode;
  if (typeof err.status === "number") return err.status;
  return undefined;
}

function isNotFoundError(error: unknown): boolean {
  if (getHttpErrorStatus(error) === 404) {
    return true;
  }
  if (error && typeof error === "object" && "code" in error) {
    return (error as { code?: unknown }).code === "NOT_FOUND";
  }
  return false;
}

function isConflictError(error: unknown): boolean {
  if (getHttpErrorStatus(error) === 409) {
    return true;
  }
  if (error && typeof error === "object" && "code" in error) {
    return (error as { code?: unknown }).code === "CONFLICT";
  }
  return false;
}

export class FlySpriteBackend implements SpriteBackend {
  private readonly client: SpritesClient;

  constructor(token: string, baseURL?: string, clientOverride?: SpritesClient) {
    this.client =
      clientOverride ??
      new SpritesClient(token, {
        ...(baseURL ? { baseURL } : {}),
        timeout: 60_000,
      });
  }

  async ensureSprite(repoFullName: string): Promise<{ sprite: SpriteInstance; created: boolean }> {
    const name = spriteNameForRepo(repoFullName);
    try {
      const existing = await this.client.getSprite(name);
      return { sprite: new FlySpriteInstance(existing), created: false };
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error;
      }
      try {
        const created = await this.client.createSprite(name, {
          labels: ["managed-by:pi-bot", repoLabelForSprite(repoFullName)],
        });
        return { sprite: new FlySpriteInstance(created), created: true };
      } catch (createErr) {
        if (isConflictError(createErr)) {
          const existing = await this.client.getSprite(name);
          return { sprite: new FlySpriteInstance(existing), created: false };
        }
        throw createErr;
      }
    }
  }
}

async function readPiRuntimeDependencies(): Promise<Record<string, string>> {
  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../package.json");
  try {
    const raw = await fs.readFile(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { dependencies?: Record<string, unknown> };
    const resolved: Record<string, string> = {};
    for (const [pkg, fallback] of Object.entries(DEFAULT_RUNTIME_DEPS)) {
      const ver = parsed.dependencies?.[pkg];
      resolved[pkg] = typeof ver === "string" && ver.trim().length > 0 ? ver.trim() : fallback;
    }
    return resolved;
  } catch {
    return { ...DEFAULT_RUNTIME_DEPS };
  }
}

/**
 * Ensure Node 24+, git, curl, tar, mise, railpack, rtk, Fly6PN and `/opt/pi-bot` runtime
 * dependencies are installed inside the Sprite before materializing & snapshotting.
 */
export async function installSpriteToolkit(
  sprite: SpriteInstance,
  runnerBundlePath: string,
): Promise<void> {
  const dependencies = await readPiRuntimeDependencies();
  const runtimePackageJson = JSON.stringify(
    {
      name: "pi-bot-sprite-runtime",
      private: true,
      type: "module",
      dependencies,
    },
    null,
    2,
  );

  const runnerBytes = await fs.readFile(runnerBundlePath);
  await sprite.mkdir("/opt/pi-bot");
  await sprite.mkdir("/var/lib/pi-bot");
  await sprite.mkdir("/workspace/repo");

  const bootstrapScript = [
    "set -euo pipefail",
    'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:$PATH"',
    "if ! command -v git >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then",
    "  sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq",
    "  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git curl ca-certificates tar gzip xz-utils",
    "fi",
    "if ! command -v mise >/dev/null 2>&1; then",
    "  curl -fsSL https://mise.run | sh",
    '  export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"',
    "fi",
    'NODE_MAJOR="$(node -v 2>/dev/null | head -n1 | sed -E \'s/^v([0-9]+).*/\\1/\' || true)"',
    'case "${NODE_MAJOR:-}" in \'\'|*[!0-9]*) NODE_MAJOR=0 ;; esac',
    'if [ "$NODE_MAJOR" -lt 24 ]; then',
    "  mise use --global node@24",
    '  MISE_NODE="$(mise which node 2>/dev/null || true)"',
    '  if [ -n "${MISE_NODE:-}" ]; then',
    '    if [ -w /usr/local/bin ]; then ln -sf "$MISE_NODE" /usr/local/bin/node; else sudo ln -sf "$MISE_NODE" /usr/local/bin/node; fi',
    "  fi",
    '  MISE_NPM="$(mise which npm 2>/dev/null || true)"',
    '  if [ -n "${MISE_NPM:-}" ]; then',
    '    if [ -w /usr/local/bin ]; then ln -sf "$MISE_NPM" /usr/local/bin/npm; else sudo ln -sf "$MISE_NPM" /usr/local/bin/npm; fi',
    "  fi",
    "fi",
    "if ! command -v railpack >/dev/null 2>&1; then",
    '  if [ -w /usr/local/bin ]; then',
    "    curl -fsSL https://railpack.com/install.sh | sh",
    "  else",
    "    curl -fsSL https://railpack.com/install.sh | sudo sh",
    "  fi",
    "fi",
    "if ! command -v rtk >/dev/null 2>&1; then",
    "  curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | RTK_TELEMETRY_DISABLED=1 sh",
    "fi",
    'RTK_BIN="$(command -v rtk 2>/dev/null || true)"',
    'if [ -n "${RTK_BIN:-}" ] && [ "$RTK_BIN" != "/usr/local/bin/rtk" ]; then',
    '  if [ -w /usr/local/bin ]; then ln -sf "$RTK_BIN" /usr/local/bin/rtk; else sudo ln -sf "$RTK_BIN" /usr/local/bin/rtk; fi',
    "fi",
  ].join("\n");

  const prep = await sprite.exec(bootstrapScript, {
    timeoutMs: 10 * 60_000,
  });
  if (prep.exitCode !== 0) {
    throw new Error(
      `Sprite toolkit installation failed (${prep.exitCode}): ${prep.stderr || prep.stdout}`,
    );
  }

  await sprite.writeFile("/opt/pi-bot/package.json", runtimePackageJson, 0o644);
  await sprite.writeFile("/opt/pi-bot/runner.mjs", runnerBytes, 0o755);

  const npmInstall = await sprite.exec(
    'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:$PATH"; cd /opt/pi-bot && npm install --omit=dev --no-audit --no-fund',
    { timeoutMs: 5 * 60_000 },
  );
  if (npmInstall.exitCode !== 0) {
    throw new Error(
      `Failed to install @earendil-works/pi-durable inside Sprite (${npmInstall.exitCode}): ${npmInstall.stderr || npmInstall.stdout}`,
    );
  }

  await installFly6pn(sprite);
}

/**
 * Install `vendor/sprites-fly6pn` once per Sprite base checkpoint. The installer writes the
 * WireGuard tunnel and split-DNS service definitions into the Sprite filesystem; checkpoint
 * restores and cold boots then start those services from their on-disk definitions.
 *
 * Authentication is intentionally connector-based: create a Sprites Custom API connector for
 * `https://api.fly.io`, grant it to `pi-` Sprites, and let the installer discover it. No Fly API
 * token is written to the Sprite (only the WireGuard private key lives in `~/.fly6pn`).
 */
async function installFly6pn(sprite: SpriteInstance): Promise<void> {
  const installerPath = path.resolve(process.cwd(), "vendor/sprites-fly6pn/install.sh");
  const installer = await fs.readFile(installerPath);
  await sprite.writeFile("/opt/pi-bot/sprites-fly6pn-install.sh", installer, 0o755);

  const install = await sprite.exec(
    [
      "set -euo pipefail",
      'if [ -s "$HOME/.fly6pn/fly0.conf" ] && [ -s "$HOME/.fly6pn/peer.env" ]; then',
      "  replace_peer=0",
      "else",
      "  replace_peer=1",
      "fi",
      'FLY_AUTH=connector FLY6PN_YES=1 FLY6PN_REPLACE_PEER="$replace_peer" bash /opt/pi-bot/sprites-fly6pn-install.sh',
    ].join("\n"),
    { timeoutMs: 10 * 60_000 },
  );
  if (install.exitCode !== 0) {
    throw new Error(
      `sprites-fly6pn installation failed (${install.exitCode}): ${install.stderr || install.stdout}`,
    );
  }
}

/**
 * Return the target hostname if `urlString` addresses a Fly 6PN private endpoint
 * (`.flycast`, `.internal`, or `flympg.net`), excluding `sprite.internal`.
 */
export function extractFly6pnHost(urlString: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) {
    return null;
  }
  if (host === "sprite.internal" || host.endsWith(".sprite.internal")) {
    return null;
  }
  const isFly6pn =
    host.endsWith(".flycast") ||
    host.endsWith(".internal") ||
    host === "flympg.net" ||
    host.endsWith(".flympg.net");
  if (!isFly6pn) {
    return null;
  }
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host)) {
    return null;
  }
  return host;
}

/**
 * Wait until the Sprite's Fly6PN WireGuard tunnel has an active handshake and
 * split-DNS resolves `targetUrl` when `targetUrl` points to a Fly 6PN host.
 */
export async function waitForFly6pnReady(
  sprite: SpriteInstance,
  targetUrl: string,
  options?: {
    readonly timeoutSeconds?: number;
    readonly retryDelayMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  const host = extractFly6pnHost(targetUrl);
  if (!host) {
    return;
  }

  const waitSecs = Math.max(1, Math.floor(options?.timeoutSeconds ?? 120));
  const retryDelayMs = Math.max(0, Math.floor(options?.retryDelayMs ?? 2_000));
  const script = [
    "set -euo pipefail",
    'export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"',
    // A checkpoint restore/cold boot can start the services slightly later than this
    // check. Nudge them explicitly; this is a no-op when they are already running.
    'for service in fly6pn fly6pn-dns; do sprite-env services start "$service" >/dev/null 2>&1 || true; done',
    "deadline=$(( $(date +%s) + FLY6PN_WAIT_SECONDS ))",
    "ready=0",
    "while :; do",
    '  hs="$(sudo wg show fly0 latest-handshakes 2>/dev/null | awk \'{print $2}\' | head -1 || true)"',
    '  if [ -n "${hs:-}" ] && [ "$hs" != "0" ] && getent ahosts "$FLY6PN_TARGET_HOST" >/dev/null 2>&1; then',
    "    ready=1",
    "    break",
    "  fi",
    '  if [ "$(date +%s)" -ge "$deadline" ]; then',
    '    echo "Fly6PN not ready for $FLY6PN_TARGET_HOST after ${FLY6PN_WAIT_SECONDS}s (latest_handshake=${hs:-0})" >&2',
    "    break",
    "  fi",
    "  sleep 0.5",
    "done",
    '[ "$ready" = "1" ]',
  ].join("\n");

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    // Use non-login `bash -c` so `/home/sprite/.bashrc` is not sourced and interactive
    // `bind` warnings do not pollute stderr.
    const res = await sprite.execFile("bash", ["-c", script], {
      env: {
        FLY6PN_TARGET_HOST: host,
        FLY6PN_WAIT_SECONDS: String(waitSecs),
      },
      timeoutMs: (waitSecs + 15) * 1000,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (res.exitCode === 0) {
      return;
    }

    const detail = (res.stderr || res.stdout).trim();
    if (attempt < 2 && !detail.includes("Fly6PN not ready for ") && !options?.signal?.aborted) {
      if (retryDelayMs > 0) {
        await sleep(retryDelayMs, undefined, options?.signal ? { signal: options.signal } : undefined);
      }
      continue;
    }

    throw new Error(
      `Fly6PN tunnel/DNS did not become ready for ${host} (${res.exitCode}): ${detail || "no output"}`,
    );
  }
}
