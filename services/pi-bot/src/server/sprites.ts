import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { Sprite, SpritesClient, type ExecResult } from "@fly/sprites";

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

class FlySpriteInstance implements SpriteInstance {
  readonly name: string;
  private readonly sprite: Sprite;

  constructor(sprite: Sprite) {
    this.sprite = sprite;
    this.name = sprite.name;
  }

  async exec(command: string, options?: SpriteExecOptions): Promise<SpriteExecOutput> {
    const res = await this.sprite.exec(command, {
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.env ? { env: options.env } : {}),
      ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      maxBuffer: 16 * 1024 * 1024,
    });
    return normalizeExecResult(res);
  }

  async execFile(
    file: string,
    args: readonly string[],
    options?: SpriteExecOptions,
  ): Promise<SpriteExecOutput> {
    const res = await this.sprite.execFile(file, [...args], {
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.env ? { env: options.env } : {}),
      ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      maxBuffer: 16 * 1024 * 1024,
    });
    return normalizeExecResult(res);
  }

  async listCheckpoints(): Promise<readonly SpriteCheckpointInfo[]> {
    return await this.sprite.listCheckpoints();
  }

  async mkdir(remotePath: string): Promise<void> {
    await this.sprite.filesystem("/").mkdir(remotePath, { recursive: true });
  }

  async writeFile(remotePath: string, data: string | Buffer, mode?: number): Promise<void> {
    const fsClient = this.sprite.filesystem("/");
    const parent = path.posix.dirname(remotePath);
    if (parent && parent !== "/") {
      await fsClient.mkdir(parent, { recursive: true });
    }
    await fsClient.writeFile(
      remotePath,
      data,
      mode !== undefined ? { mode } : undefined,
    );
  }

  async readFile(remotePath: string): Promise<Buffer | null> {
    const fsClient = this.sprite.filesystem("/");
    const exists = await fsClient.exists(remotePath);
    if (!exists) return null;
    return await fsClient.readFile(remotePath, null);
  }

  async createCheckpoint(comment: string): Promise<string> {
    const stream = await this.sprite.createCheckpoint(comment);
    let parsedId: string | undefined;
    let streamError: string | undefined;

    for await (const msg of stream) {
      if (msg.type === "error") {
        streamError = msg.error ?? msg.data ?? "Checkpoint stream reported an error";
      }
      if (msg.data) {
        try {
          const obj = JSON.parse(msg.data) as { id?: string; checkpoint_id?: string };
          if (typeof obj.id === "string") parsedId = obj.id;
          else if (typeof obj.checkpoint_id === "string") parsedId = obj.checkpoint_id;
        } catch {
          const match = /\b(v\d+)\b/.exec(msg.data);
          if (match?.[1]) parsedId = match[1];
        }
      }
    }

    if (streamError) {
      throw new Error(`Sprite checkpoint failed for ${this.name}: ${streamError}`);
    }

    if (parsedId) {
      return parsedId;
    }

    const checkpoints = await this.sprite.listCheckpoints();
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
    const stream = await this.sprite.restoreCheckpoint(checkpointId);
    let streamError: string | undefined;
    for await (const msg of stream) {
      if (msg.type === "error") {
        streamError = msg.error ?? msg.data ?? "Restore stream reported an error";
      }
    }
    if (streamError) {
      throw new Error(
        `Sprite restore failed for ${this.name} (${checkpointId}): ${streamError}`,
      );
    }
  }
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  if (err.status === 404 || err.statusCode === 404 || err.code === "NOT_FOUND") {
    return true;
  }
  const message = typeof err.message === "string" ? err.message : "";
  return /\b404\b|not found/i.test(message);
}

export class FlySpriteBackend implements SpriteBackend {
  private readonly client: SpritesClient;

  constructor(token: string, baseURL?: string) {
    this.client = new SpritesClient(token, {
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
      const created = await this.client.createSprite(name, {
        labels: ["managed-by:pi-bot", `repo:${repoFullName.slice(0, 64)}`],
      });
      return { sprite: new FlySpriteInstance(created), created: true };
    }
  }
}

/**
 * Ensure Node 24+, git, curl, tar, mise, railpack, and `/opt/pi-bot` runtime
 * dependencies are installed inside the Sprite before materializing & snapshotting.
 */
export async function installSpriteToolkit(
  sprite: SpriteInstance,
  runnerBundlePath: string,
): Promise<void> {
  const runtimePackageJson = JSON.stringify(
    {
      name: "pi-bot-sprite-runtime",
      private: true,
      type: "module",
      dependencies: {
        "@earendil-works/chord": "1.7.0",
        "@earendil-works/pi-ai": "1.7.0",
        "@earendil-works/pi-durable": "1.7.0",
      },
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
    "NODE_MAJOR=$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\\1/' || echo 0)",
    'if [ "${NODE_MAJOR:-0}" -lt 24 ]; then',
    "  mise use --global node@24",
    "fi",
    "if ! command -v railpack >/dev/null 2>&1; then",
    "  curl -fsSL https://railpack.com/install.sh | sh",
    "fi",
  ].join("\n");

  const prep = await sprite.exec(`bash -lc ${JSON.stringify(bootstrapScript)}`, {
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
    'bash -lc \'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/usr/local/bin:$PATH"; cd /opt/pi-bot && npm install --omit=dev --no-audit --no-fund\'',
    { timeoutMs: 5 * 60_000 },
  );
  if (npmInstall.exitCode !== 0) {
    throw new Error(
      `Failed to install @earendil-works/pi-durable inside Sprite (${npmInstall.exitCode}): ${npmInstall.stderr || npmInstall.stdout}`,
    );
  }
}
