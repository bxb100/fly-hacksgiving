import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { fetchWithRetry } from "../shared/http.js";
import type { MaterializeResult, PublishOutcome } from "../shared/protocol.js";

const execFile = promisify(execFileCb);

export interface GitHubConnectorOptions {
  readonly gatewayBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
}

interface GitCommitResponse {
  readonly sha: string;
  readonly commit: {
    readonly tree: { readonly sha: string };
  };
}

interface GitTreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: "blob" | "tree" | "commit";
  readonly sha: string;
}

interface GitTreeResponse {
  readonly sha: string;
  readonly truncated?: boolean;
  readonly tree: readonly GitTreeEntry[];
}

interface GitBlobResponse {
  readonly sha: string;
  readonly content: string;
  readonly encoding: "base64" | "utf-8";
}

interface GitCompareFile {
  readonly filename: string;
  readonly previous_filename?: string;
  readonly status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  readonly sha?: string;
}

interface GitCompareResponse {
  readonly status: string;
  readonly files?: readonly GitCompareFile[];
}

interface GitRefResponse {
  readonly ref: string;
  readonly object: { readonly sha: string };
}

interface PullRequestResponse {
  readonly number: number;
  readonly html_url: string;
}

export class GitHubConnectorError extends Error {
  readonly status: number;
  readonly endpoint: string;

  constructor(endpoint: string, status: number, body: string) {
    super(`GitHub connector request failed (${status}) for ${endpoint}: ${body}`);
    this.name = "GitHubConnectorError";
    this.status = status;
    this.endpoint = endpoint;
  }
}

function encodeRepoPath(filePath: string): string {
  return filePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function assertSafeRelativePath(repoRoot: string, relPath: string): string {
  const normalized = path.posix.normalize(relPath).replace(/^\/+/, "");
  if (
    normalized.length === 0 ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized === ".git" ||
    normalized.startsWith(".git/")
  ) {
    throw new Error(`Unsafe repository path rejected: "${relPath}"`);
  }
  const abs = path.resolve(repoRoot, normalized);
  const rootPrefix = repoRoot.endsWith(path.sep) ? repoRoot : `${repoRoot}${path.sep}`;
  if (!abs.startsWith(rootPrefix)) {
    throw new Error(`Path escapes repository root: "${relPath}"`);
  }
  return abs;
}

async function assertNoSymlinkAncestors(repoRoot: string, relPath: string): Promise<void> {
  const normalized = path.posix.normalize(relPath).replace(/^\/+/, "");
  const parts = normalized.split("/").filter((s) => s.length > 0);
  let cur = repoRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]!);
    try {
      const stat = await fs.lstat(cur);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to write through symlink ancestor: "${parts.slice(0, i + 1).join("/")}"`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Non-directory ancestor at "${parts.slice(0, i + 1).join("/")}"`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        break;
      }
      throw error;
    }
  }
}

async function unlinkIfSymlink(absPath: string): Promise<void> {
  try {
    const stat = await fs.lstat(absPath);
    if (stat.isSymbolicLink()) {
      await fs.unlink(absPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

function isTarArchiveSafe(verboseListing: string, destDir: string): boolean {
  const lines = verboseListing.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return false;

  for (const line of lines) {
    // Check symlink (`l`) or hardlink (`h`) targets in `tar -tvzf` output.
    const linkMatch = /\s(\S+)\s+(?:->|link to)\s+(.+)$/.exec(line);
    if (linkMatch) {
      const entryPath = linkMatch[1]!;
      const target = linkMatch[2]!.trim();
      const strippedEntry = entryPath.split("/").slice(1).join("/");
      if (!strippedEntry) return false;
      if (target.startsWith("/")) return false;
      const resolved = path.resolve(destDir, path.dirname(strippedEntry), target);
      const prefix = destDir.endsWith(path.sep) ? destDir : `${destDir}${path.sep}`;
      if (resolved !== destDir && !resolved.startsWith(prefix)) {
        return false;
      }
    }
  }
  return true;
}

function areTarPathsSafe(pathsListing: string): boolean {
  const entries = pathsListing.split(/\r?\n/).filter((e) => e.length > 0);
  if (entries.length === 0) return false;
  for (const rawEntry of entries) {
    if (rawEntry.startsWith("/")) return false;
    const segments = rawEntry.split("/");
    if (segments.some((seg) => seg === "..")) return false;
  }
  return true;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx]!;
      results[idx] = await worker(item, idx);
    }
  }

  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFile("git", [...args], {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

async function initOrEnsureLocalGit(destDir: string, commitMessage: string): Promise<void> {
  let hasGit = false;
  try {
    await fs.stat(path.join(destDir, ".git"));
    hasGit = true;
  } catch {
    hasGit = false;
  }

  if (!hasGit) {
    await runGit(destDir, ["init", "-b", "main"]);
    await runGit(destDir, ["config", "user.name", "pi-bot[bot]"]);
    await runGit(destDir, ["config", "user.email", "pi-bot[bot]@users.noreply.github.com"]);
    await runGit(destDir, ["config", "commit.gpgsign", "false"]);
  }

  await runGit(destDir, ["add", "-A"]);
  const status = (await runGit(destDir, ["status", "--porcelain"])).trim();
  if (status.length > 0 || !hasGit) {
    await runGit(destDir, ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", commitMessage]);
  }
}

/**
 * Pure GitHub Sprites Connector client.
 * Never holds or sends any GitHub token; relies on the Sprites gateway proxy
 * (`SPRITES_GITHUB_GATEWAY_URL`) to authenticate and inject credentials.
 */
export class GitHubConnectorClient {
  readonly gatewayBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubConnectorOptions) {
    this.gatewayBaseUrl = options.gatewayBaseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private urlFor(apiPath: string): string {
    const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    return `${this.gatewayBaseUrl}${normalizedPath}`;
  }

  async requestRaw(
    apiPath: string,
    init: RequestInit = {},
    requestOpts: { readonly timeoutMs?: number; readonly retryUnsafe?: boolean } = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/vnd.github+json");
    }
    if (!headers.has("X-GitHub-Api-Version")) {
      headers.set("X-GitHub-Api-Version", "2022-11-28");
    }
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const response = await fetchWithRetry(
      this.urlFor(apiPath),
      {
        ...init,
        headers,
      },
      {
        fetchImpl: this.fetchImpl,
        timeoutMs: requestOpts.timeoutMs ?? 30_000,
        ...(requestOpts.retryUnsafe !== undefined ? { retryUnsafe: requestOpts.retryUnsafe } : {}),
      },
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new GitHubConnectorError(apiPath, response.status, body);
    }
    return response;
  }

  async requestJson<T>(
    apiPath: string,
    init: RequestInit = {},
    requestOpts: { readonly timeoutMs?: number; readonly retryUnsafe?: boolean } = {},
  ): Promise<T> {
    const response = await this.requestRaw(apiPath, init, requestOpts);
    return (await response.json()) as T;
  }

  async resolveCommit(
    owner: string,
    repo: string,
    ref: string,
  ): Promise<{ sha: string; treeSha: string }> {
    const commit = await this.requestJson<GitCommitResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
    );
    return {
      sha: commit.sha,
      treeSha: commit.commit.tree.sha,
    };
  }

  private async fetchBlobBuffer(owner: string, repo: string, blobSha: string): Promise<Buffer> {
    const blob = await this.requestJson<GitBlobResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`,
    );
    if (blob.encoding === "base64") {
      return Buffer.from(blob.content.replace(/\n/g, ""), "base64");
    }
    return Buffer.from(blob.content, "utf8");
  }

  private async writeSafeFile(
    destDir: string,
    relPath: string,
    data: Buffer,
    mode: number,
  ): Promise<void> {
    const absPath = assertSafeRelativePath(destDir, relPath);
    await assertNoSymlinkAncestors(destDir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await unlinkIfSymlink(absPath);
    await fs.writeFile(absPath, data, { mode });
  }

  private async writeTreeBlob(
    owner: string,
    repo: string,
    destDir: string,
    entry: GitTreeEntry,
  ): Promise<void> {
    const absPath = assertSafeRelativePath(destDir, entry.path);
    await assertNoSymlinkAncestors(destDir, entry.path);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    const data = await this.fetchBlobBuffer(owner, repo, entry.sha);

    if (entry.mode === "120000") {
      await fs.rm(absPath, { force: true, recursive: true });
      await fs.symlink(data.toString("utf8"), absPath);
      return;
    }

    const mode = entry.mode === "100755" ? 0o755 : 0o644;
    await unlinkIfSymlink(absPath);
    await fs.writeFile(absPath, data, { mode });
  }

  private async tryMaterializeTarball(
    owner: string,
    repo: string,
    sha: string,
    destDir: string,
  ): Promise<number | null> {
    const tmpArchive = path.join(
      os.tmpdir(),
      `pi-bot-tarball-${createHash("sha256").update(`${owner}/${repo}@${sha}`).digest("hex").slice(0, 12)}.tar.gz`,
    );
    try {
      const response = await this.requestRaw(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodeURIComponent(sha)}`,
        { headers: { Accept: "application/octet-stream" } },
        { timeoutMs: 120_000 },
      );
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/html") || contentType.includes("application/json")) {
        return null;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0) {
        return null;
      }
      await fs.mkdir(destDir, { recursive: true });
      await fs.writeFile(tmpArchive, bytes);

      const { stdout: pathsOut } = await execFile("tar", ["-tzf", tmpArchive], {
        maxBuffer: 16 * 1024 * 1024,
      });
      if (!areTarPathsSafe(pathsOut)) {
        return null;
      }
      const { stdout: verboseOut } = await execFile("tar", ["-tvzf", tmpArchive], {
        maxBuffer: 16 * 1024 * 1024,
      });
      if (!isTarArchiveSafe(verboseOut, destDir)) {
        return null;
      }

      await execFile(
        "tar",
        [
          "-xzf",
          tmpArchive,
          "--no-same-owner",
          "--no-same-permissions",
          "--strip-components=1",
          "-C",
          destDir,
        ],
      );
      const entries = await fs.readdir(destDir);
      return entries.length > 0 ? entries.length : null;
    } catch {
      return null;
    } finally {
      await fs.rm(tmpArchive, { force: true }).catch(() => undefined);
    }
  }

  private async materializeViaTrees(
    owner: string,
    repo: string,
    treeSha: string,
    destDir: string,
  ): Promise<number> {
    const tree = await this.requestJson<GitTreeResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
    );
    if (tree.truncated) {
      throw new Error(
        `GitHub recursive tree response for ${owner}/${repo} (${treeSha}) was truncated`,
      );
    }

    const blobs = tree.tree.filter((entry) => entry.type === "blob");
    await fs.mkdir(destDir, { recursive: true });
    await mapConcurrent(blobs, 8, async (entry) => {
      await this.writeTreeBlob(owner, repo, destDir, entry);
    });
    return blobs.length;
  }

  /**
   * Materialize a repository ref into `destDir` using only the GitHub Sprites Connector.
   * Attempts tarball first and falls back transparently to Git Trees + Blobs.
   */
  async materializeRepo(
    owner: string,
    repo: string,
    ref: string,
    destDir: string,
  ): Promise<MaterializeResult> {
    const { sha, treeSha } = await this.resolveCommit(owner, repo, ref);
    await fs.rm(destDir, { recursive: true, force: true });
    await fs.mkdir(destDir, { recursive: true });

    const tarCount = await this.tryMaterializeTarball(owner, repo, sha, destDir);
    if (tarCount !== null) {
      await initOrEnsureLocalGit(destDir, `base: ${sha}`);
      return { sha, method: "tarball", fileCount: tarCount };
    }

    await fs.rm(destDir, { recursive: true, force: true });
    await fs.mkdir(destDir, { recursive: true });
    const fileCount = await this.materializeViaTrees(owner, repo, treeSha, destDir);
    await initOrEnsureLocalGit(destDir, `base: ${sha}`);
    return { sha, method: "trees", fileCount };
  }

  /**
   * Incrementally synchronize `destDir` (restored from `baseSha` snapshot) to `targetSha`,
   * preserving Railpack-built caches (`node_modules`, `.venv`, `target`, etc.).
   */
  async syncRepo(
    owner: string,
    repo: string,
    baseSha: string,
    targetSha: string,
    destDir: string,
  ): Promise<"none" | "compare" | "tree"> {
    if (baseSha === targetSha) {
      return "none";
    }

    try {
      const compare = await this.requestJson<GitCompareResponse>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(targetSha)}`,
      );

      if (compare.files && compare.files.length <= 250) {
        for (const file of compare.files) {
          if (file.status === "removed") {
            const abs = assertSafeRelativePath(destDir, file.filename);
            await fs.rm(abs, { force: true, recursive: true });
            continue;
          }
          if (file.status === "renamed" && file.previous_filename) {
            const prevAbs = assertSafeRelativePath(destDir, file.previous_filename);
            await fs.rm(prevAbs, { force: true, recursive: true });
          }

          if (file.sha) {
            await this.writeTreeBlob(owner, repo, destDir, {
              path: file.filename,
              mode: "100644",
              type: "blob",
              sha: file.sha,
            });
          } else {
            const contentResp = await this.requestJson<{ content?: string; encoding?: string }>(
              `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepoPath(file.filename)}?ref=${encodeURIComponent(targetSha)}`,
            );
            if (typeof contentResp.content === "string") {
              const data =
                contentResp.encoding === "base64"
                  ? Buffer.from(contentResp.content.replace(/\n/g, ""), "base64")
                  : Buffer.from(contentResp.content, "utf8");
              await this.writeSafeFile(destDir, file.filename, data, 0o644);
            }
          }
        }

        await initOrEnsureLocalGit(destDir, `sync: ${targetSha}`);
        return "compare";
      }
    } catch {
      // Fall through to full tree overlay
    }

    // Fallback: fetch target tree, remove tracked files missing from target tree, write target blobs.
    const { treeSha } = await this.resolveCommit(owner, repo, targetSha);
    const tree = await this.requestJson<GitTreeResponse>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
    );
    const targetBlobs = tree.tree.filter((entry) => entry.type === "blob");
    const targetPaths = new Set(targetBlobs.map((entry) => entry.path));

    const trackedRaw = await runGit(destDir, ["ls-files", "-z"]).catch(() => "");
    for (const tracked of trackedRaw.split("\0")) {
      if (tracked && !targetPaths.has(tracked)) {
        const abs = assertSafeRelativePath(destDir, tracked);
        await fs.rm(abs, { force: true, recursive: true });
      }
    }

    await mapConcurrent(targetBlobs, 8, async (entry) => {
      await this.writeTreeBlob(owner, repo, destDir, entry);
    });
    await initOrEnsureLocalGit(destDir, `sync: ${targetSha}`);
    return "tree";
  }

  /**
   * Publish uncommitted working-tree edits inside `destDir` directly to GitHub
   * via the Git Data API through the Sprites Connector (zero git-push tokens).
   */
  async publishChanges(options: {
    readonly owner: string;
    readonly repo: string;
    readonly parentSha: string;
    readonly destDir: string;
    readonly branchName: string;
    readonly baseBranchForPr: string;
    readonly allowedPublishBranch?: string | null;
    readonly issueNumber?: number;
    readonly deliveryId?: string;
    readonly modelId?: string;
    readonly commitMessage: string;
    readonly prTitle?: string;
    readonly prBody?: string;
    readonly createPr: boolean;
  }): Promise<PublishOutcome | null> {
    const cleanBranch = options.branchName.replace(/^refs\/heads\//, "").trim();
    if (options.allowedPublishBranch === null) {
      throw new Error("Publishing is disabled for this task (e.g. fork pull request)");
    }
    if (!cleanBranch || cleanBranch === options.baseBranchForPr) {
      throw new Error(`Refused to publish to protected/default branch "${cleanBranch || options.baseBranchForPr}"`);
    }
    if (options.allowedPublishBranch !== undefined && cleanBranch !== options.allowedPublishBranch) {
      throw new Error(
        `Refused to publish to branch "${cleanBranch}" (allowed: "${options.allowedPublishBranch}")`,
      );
    }

    const statusRaw = await runGit(options.destDir, [
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
    ]);
    if (!statusRaw) {
      return null;
    }

    const tokens = statusRaw.split("\0").filter((t) => t.length > 0);
    const upserts = new Map<string, { mode: "100644" | "100755" | "120000" }>();
    const deletes = new Set<string>();

    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i]!;
      const xy = entry.slice(0, 2);
      const filePath = entry.slice(3);
      if (!filePath || filePath === ".git" || filePath.startsWith(".git/")) continue;

      if (xy.startsWith("R") || xy.startsWith("C")) {
        const newPath = tokens[++i];
        if (xy.startsWith("R")) {
          deletes.add(filePath);
        }
        if (newPath) {
          upserts.set(newPath, { mode: "100644" });
        }
        continue;
      }

      if (xy.includes("D")) {
        deletes.add(filePath);
        upserts.delete(filePath);
      } else {
        upserts.set(filePath, { mode: "100644" });
        deletes.delete(filePath);
      }
    }

    if (upserts.size === 0 && deletes.size === 0) {
      return null;
    }

    const repoPrefix = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;
    const parentCommit = await this.requestJson<GitCommitResponse>(
      `${repoPrefix}/commits/${encodeURIComponent(options.parentSha)}`,
    );

    const treeItems: Array<{
      path: string;
      mode: string;
      type: "blob";
      sha: string | null;
    }> = [];

    const upsertEntries = Array.from(upserts.keys());
    const uploaded = await mapConcurrent(upsertEntries, 6, async (relPath) => {
      const absPath = assertSafeRelativePath(options.destDir, relPath);
      const stat = await fs.lstat(absPath);
      let mode: "100644" | "100755" | "120000" = "100644";
      let contentBuf: Buffer;

      if (stat.isSymbolicLink()) {
        mode = "120000";
        contentBuf = Buffer.from(await fs.readlink(absPath), "utf8");
      } else {
        if ((stat.mode & 0o111) !== 0) {
          mode = "100755";
        }
        contentBuf = await fs.readFile(absPath);
      }

      const createdBlob = await this.requestJson<{ sha: string }>(
        `${repoPrefix}/git/blobs`,
        {
          method: "POST",
          body: JSON.stringify({
            content: contentBuf.toString("base64"),
            encoding: "base64",
          }),
        },
        { retryUnsafe: true },
      );

      return { path: relPath, mode, type: "blob" as const, sha: createdBlob.sha };
    });

    treeItems.push(...uploaded);
    for (const delPath of deletes) {
      treeItems.push({ path: delPath, mode: "100644", type: "blob", sha: null });
    }

    const createdTree = await this.requestJson<{ sha: string }>(
      `${repoPrefix}/git/trees`,
      {
        method: "POST",
        body: JSON.stringify({
          base_tree: parentCommit.commit.tree.sha,
          tree: treeItems,
        }),
      },
      { retryUnsafe: true },
    );

    const trailers: string[] = [];
    if (options.issueNumber !== undefined) {
      trailers.push(`Pi-Bot-Issue: ${options.owner}/${options.repo}#${options.issueNumber}`);
    }
    if (options.deliveryId) {
      trailers.push(`Pi-Bot-Run: ${options.deliveryId}`);
    }
    if (options.modelId) {
      trailers.push(`Pi-Bot-Model: ${options.modelId}`);
    }
    const fullCommitMessage =
      trailers.length > 0
        ? `${options.commitMessage.trim()}\n\n${trailers.join("\n")}`
        : options.commitMessage;

    const createdCommit = await this.requestJson<{ sha: string; html_url?: string }>(
      `${repoPrefix}/git/commits`,
      {
        method: "POST",
        body: JSON.stringify({
          message: fullCommitMessage,
          tree: createdTree.sha,
          parents: [options.parentSha],
        }),
      },
      { retryUnsafe: true },
    );

    let branchExists = false;
    try {
      const branchInfo = await this.requestJson<{ protected?: boolean }>(
        `${repoPrefix}/branches/${encodeRepoPath(cleanBranch)}`,
      );
      branchExists = true;
      if (branchInfo.protected === true) {
        throw new Error(`Refused to publish to protected branch "${cleanBranch}"`);
      }
    } catch (error) {
      if (error instanceof GitHubConnectorError && error.status === 404) {
        branchExists = false;
      } else {
        throw error;
      }
    }

    let publishedCommitSha = createdCommit.sha;
    if (branchExists) {
      try {
        await this.requestJson(`${repoPrefix}/git/refs/heads/${encodeRepoPath(cleanBranch)}`, {
          method: "PATCH",
          body: JSON.stringify({
            sha: createdCommit.sha,
            force: false,
          }),
        });
      } catch (error) {
        if (error instanceof GitHubConnectorError && error.status === 422 && options.deliveryId) {
          const headCommit = await this.requestJson<{ sha: string; commit?: { message?: string } }>(
            `${repoPrefix}/commits/${encodeURIComponent(cleanBranch)}`,
          ).catch(() => undefined);
          if (headCommit?.commit?.message?.includes(`Pi-Bot-Run: ${options.deliveryId}`)) {
            publishedCommitSha = headCommit.sha;
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
    } else {
      await this.requestJson(`${repoPrefix}/git/refs`, {
        method: "POST",
        body: JSON.stringify({
          ref: `refs/heads/${cleanBranch}`,
          sha: createdCommit.sha,
        }),
      });
    }

    let prNumber: number | undefined;
    let prUrl: string | undefined;

    if (options.createPr && cleanBranch !== options.baseBranchForPr) {
      const existing = await this.requestJson<PullRequestResponse[]>(
        `${repoPrefix}/pulls?state=open&head=${encodeURIComponent(`${options.owner}:${cleanBranch}`)}`,
      );
      if (existing[0]) {
        prNumber = existing[0].number;
        prUrl = existing[0].html_url;
      } else {
        const pr = await this.requestJson<PullRequestResponse>(`${repoPrefix}/pulls`, {
          method: "POST",
          body: JSON.stringify({
            title: options.prTitle ?? options.commitMessage.split("\n")[0] ?? "pi-bot changes",
            head: cleanBranch,
            base: options.baseBranchForPr,
            body: options.prBody ?? "Automated changes proposed by pi-bot.",
          }),
        });
        prNumber = pr.number;
        prUrl = pr.html_url;
      }
    }

    return {
      branchName: cleanBranch,
      commitSha: publishedCommitSha,
      ...(createdCommit.html_url ? { commitUrl: createdCommit.html_url } : {}),
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(prUrl ? { prUrl } : {}),
    };
  }
}
