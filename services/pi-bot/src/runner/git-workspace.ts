import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { redactSensitiveText } from "../shared/http.js";
import type { GitIdentity, MaterializeResult } from "../shared/protocol.js";

const execFile = promisify(execFileCb);

const FALLBACK_BOT_GIT_IDENTITY: GitIdentity = {
  name: "pi-bot[bot]",
  email: "pi-bot[bot]@users.noreply.github.com",
};

function resolveBotGitIdentity(identity?: GitIdentity): GitIdentity {
  const name = identity?.name.trim();
  const email = identity?.email.trim();
  if (name && email) {
    return { name, email };
  }
  return FALLBACK_BOT_GIT_IDENTITY;
}

export function defaultGitRemoteUrl(owner: string, repo: string): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;
}

export interface PublishTarget {
  readonly branchName: string;
  readonly baseBranch: string;
  readonly stackedChild: boolean;
}

function cleanBranchName(branchName: string): string {
  return branchName.replace(/^refs\/heads\//, "").trim();
}

/**
 * A direct stacked child is named `<allowed>-<suffix>`. Only one level is
 * supported because the PR base is inferred from the allowed parent branch.
 */
export function isDirectStackedChildBranch(branchName: string, allowedBranch: string): boolean {
  const parent = cleanBranchName(allowedBranch);
  const clean = cleanBranchName(branchName);
  const prefix = `${parent}-`;
  if (!parent || !clean.startsWith(prefix)) return false;
  const suffix = clean.slice(prefix.length);
  if (!suffix || suffix.includes("/") || suffix.includes("..")) return false;
  if (suffix.endsWith(".") || suffix.endsWith(".lock")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(suffix);
}

export function isAllowedPublishBranch(branchName: string, allowedBranch: string): boolean {
  const clean = cleanBranchName(branchName);
  const allowed = cleanBranchName(allowedBranch);
  return clean === allowed || isDirectStackedChildBranch(clean, allowed);
}

/**
 * Resolve the target branch and the Pull Request base. A direct stacked child
 * is based on the allowed PR head branch; the head branch itself is based on
 * the repository default branch.
 */
export function resolvePublishTarget(options: {
  readonly branchName?: string | undefined;
  readonly defaultBranch: string;
  readonly allowedPublishBranch: string | null;
}): PublishTarget {
  const allowed = options.allowedPublishBranch
    ? cleanBranchName(options.allowedPublishBranch)
    : null;
  if (!allowed) {
    throw new Error("Publishing is disabled for this task (e.g. fork pull request)");
  }

  const branchName = cleanBranchName(options.branchName?.trim() || allowed);
  if (!branchName || branchName === options.defaultBranch) {
    throw new Error(
      `Refused to publish to protected/default branch "${branchName || options.defaultBranch}"`,
    );
  }
  if (!isAllowedPublishBranch(branchName, allowed)) {
    throw new Error(
      `Refused to publish to branch "${branchName}". Allowed: "${allowed}" or a direct stacked child "${allowed}-<name>".`,
    );
  }

  return {
    branchName,
    baseBranch: branchName === allowed ? options.defaultBranch : allowed,
    stackedChild: branchName !== allowed,
  };
}

function isHttpRemote(remoteUrl: string): boolean {
  return remoteUrl.startsWith("https://") || remoteUrl.startsWith("http://");
}

function buildGitAuthArgs(remoteUrl: string, token?: string): string[] {
  if (!token || !isHttpRemote(remoteUrl)) {
    return [];
  }
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  const origin = new URL(remoteUrl).origin;
  return ["-c", `http.${origin}/.extraheader=Authorization: Basic ${basic}`];
}

async function runGit(
  cwd: string,
  args: readonly string[],
  options: {
    readonly token?: string;
    readonly remoteUrl?: string;
    readonly timeoutMs?: number;
    readonly gitIdentity?: GitIdentity;
  } = {},
): Promise<string> {
  const authArgs =
    options.token && options.remoteUrl
      ? buildGitAuthArgs(options.remoteUrl, options.token)
      : [];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    ...(options.gitIdentity
      ? {
          GIT_AUTHOR_NAME: options.gitIdentity.name,
          GIT_AUTHOR_EMAIL: options.gitIdentity.email,
          GIT_COMMITTER_NAME: options.gitIdentity.name,
          GIT_COMMITTER_EMAIL: options.gitIdentity.email,
        }
      : {}),
  };
  try {
    const { stdout } = await execFile("git", [...authArgs, ...args], {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      timeout: options.timeoutMs ?? 120_000,
      env,
    });
    return stdout;
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const stderr =
      error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr
        : "";
    const detail = stderr ? `${rawMsg}\n${stderr}` : rawMsg;
    throw new Error(redactSensitiveText(detail));
  }
}

async function ensureBotGitIdentity(destDir: string, identity?: GitIdentity): Promise<void> {
  const resolved = resolveBotGitIdentity(identity);
  await runGit(destDir, ["config", "--local", "user.name", resolved.name]);
  await runGit(destDir, ["config", "--local", "user.email", resolved.email]);
  await runGit(destDir, ["config", "--local", "commit.gpgsign", "false"]);
}

async function ensureCleanOriginRemote(destDir: string, remoteUrl: string): Promise<void> {
  const currentUrl = (
    await runGit(destDir, ["remote", "get-url", "origin"]).catch(() => "")
  ).trim();
  if (!currentUrl) {
    await runGit(destDir, ["remote", "add", "origin", remoteUrl]);
  } else if (currentUrl !== remoteUrl) {
    await runGit(destDir, ["remote", "set-url", "origin", remoteUrl]);
  }
}

async function hasCommitLocally(destDir: string, sha: string): Promise<boolean> {
  try {
    await runGit(destDir, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clone the repository's default branch into `destDir` using native `git clone`
 * and an ephemeral HTTP extraheader (never persisted in `.git/config`).
 */
export async function cloneBaseRepo(options: {
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly destDir: string;
  readonly token?: string;
  readonly remoteUrl?: string;
  readonly gitIdentity?: GitIdentity;
}): Promise<MaterializeResult> {
  const remoteUrl = options.remoteUrl ?? defaultGitRemoteUrl(options.owner, options.repo);
  await fs.rm(options.destDir, { recursive: true, force: true });
  await fs.mkdir(path.dirname(options.destDir), { recursive: true });

  await runGit(
    path.dirname(options.destDir),
    ["clone", "--branch", options.ref, "--single-branch", remoteUrl, options.destDir],
    {
      ...(options.token ? { token: options.token, remoteUrl } : {}),
      timeoutMs: 10 * 60_000,
    },
  );

  await ensureCleanOriginRemote(options.destDir, remoteUrl);
  await ensureBotGitIdentity(options.destDir, options.gitIdentity);

  const sha = (await runGit(options.destDir, ["rev-parse", "HEAD"])).trim();
  await runGit(options.destDir, ["update-ref", "refs/pi-bot/base", sha]);
  const lsFiles = await runGit(options.destDir, ["ls-files"]);
  const fileCount = lsFiles
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0).length;

  return {
    sha,
    method: "git",
    fileCount,
  };
}

/**
 * Synchronize an existing checkpointed git workspace to `targetSha` via native `git fetch`
 * and `git checkout`, preserving gitignored Railpack dependency caches (`node_modules`, `.venv`, `target`).
 */
export async function syncRepoToTarget(options: {
  readonly destDir: string;
  readonly owner: string;
  readonly repo: string;
  readonly baseSha: string;
  readonly targetSha: string;
  readonly targetBranch: string;
  readonly workBranch: string | null;
  readonly token?: string;
  readonly remoteUrl?: string;
  readonly gitIdentity?: GitIdentity;
}): Promise<"none" | "git"> {
  const remoteUrl = options.remoteUrl ?? defaultGitRemoteUrl(options.owner, options.repo);
  await ensureCleanOriginRemote(options.destDir, remoteUrl);
  await ensureBotGitIdentity(options.destDir, options.gitIdentity);

  let fetched = false;
  if (!(await hasCommitLocally(options.destDir, options.targetSha))) {
    const authOpts = options.token ? { token: options.token, remoteUrl } : {};
    if (options.targetBranch) {
      await runGit(
        options.destDir,
        ["fetch", "--no-tags", "origin", options.targetBranch],
        { ...authOpts, timeoutMs: 5 * 60_000 },
      ).catch(() => undefined);
      fetched = true;
    }
    if (!(await hasCommitLocally(options.destDir, options.targetSha))) {
      await runGit(
        options.destDir,
        ["fetch", "--no-tags", "origin", options.targetSha],
        { ...authOpts, timeoutMs: 5 * 60_000 },
      );
      fetched = true;
    }
  }

  const currentHead = (await runGit(options.destDir, ["rev-parse", "HEAD"])).trim();
  const currentBranch = (
    await runGit(options.destDir, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "")
  ).trim();

  if (options.workBranch !== null) {
    if (currentHead !== options.targetSha || currentBranch !== options.workBranch) {
      await runGit(options.destDir, ["checkout", "-B", options.workBranch, options.targetSha]);
    }
  } else if (currentHead !== options.targetSha || currentBranch !== "") {
    await runGit(options.destDir, ["checkout", "--detach", options.targetSha]);
  }

  await runGit(options.destDir, ["update-ref", "refs/pi-bot/base", options.targetSha]);
  return fetched || currentHead !== options.targetSha ? "git" : "none";
}

export async function currentGitBranch(destDir: string): Promise<string | null> {
  const branch = await runGit(destDir, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(
    () => "",
  );
  const clean = branch.trim();
  return clean || null;
}

/**
 * Commit any uncommitted working-tree changes (while respecting any commits already
 * created locally by the agent) and push to `branchName` via native `git push`.
 */
export async function commitAndPushChanges(options: {
  readonly destDir: string;
  readonly owner: string;
  readonly repo: string;
  readonly branchName: string;
  readonly baseBranchForPr: string;
  readonly allowedPublishBranch?: string | null;
  readonly baselineSha: string;
  readonly issueNumber?: number;
  readonly deliveryId?: string;
  readonly modelId?: string;
  readonly commitMessage: string;
  readonly token?: string;
  readonly remoteUrl?: string;
  readonly gitIdentity?: GitIdentity;
}): Promise<{ branchName: string; commitSha: string; commitUrl: string } | null> {
  const cleanBranch = cleanBranchName(options.branchName);
  if (options.allowedPublishBranch === null) {
    throw new Error("Publishing is disabled for this task (e.g. fork pull request)");
  }
  if (!cleanBranch || cleanBranch === options.baseBranchForPr) {
    throw new Error(
      `Refused to publish to protected/default branch "${cleanBranch || options.baseBranchForPr}"`,
    );
  }
  if (options.allowedPublishBranch !== undefined) {
    resolvePublishTarget({
      branchName: cleanBranch,
      defaultBranch: options.baseBranchForPr,
      allowedPublishBranch: options.allowedPublishBranch,
    });
  }

  const remoteUrl = options.remoteUrl ?? defaultGitRemoteUrl(options.owner, options.repo);
  const resolvedIdentity = resolveBotGitIdentity(options.gitIdentity);
  await ensureCleanOriginRemote(options.destDir, remoteUrl);
  await ensureBotGitIdentity(options.destDir, resolvedIdentity);

  const statusRaw = await runGit(options.destDir, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
  ]);

  if (statusRaw.length > 0) {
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
    const baseMsg = options.commitMessage.trim();
    const fullCommitMessage =
      trailers.length > 0 ? `${baseMsg}\n\n${trailers.join("\n")}` : baseMsg;

    await runGit(options.destDir, ["add", "-A"]);
    await runGit(
      options.destDir,
      ["-c", "commit.gpgsign=false", "commit", "-m", fullCommitMessage],
      { gitIdentity: resolvedIdentity },
    );
  }

  const headSha = (await runGit(options.destDir, ["rev-parse", "HEAD"])).trim();
  if (statusRaw.length === 0 && headSha === options.baselineSha) {
    return null;
  }

  await runGit(
    options.destDir,
    ["push", "origin", `HEAD:refs/heads/${cleanBranch}`],
    {
      ...(options.token ? { token: options.token, remoteUrl } : {}),
      timeoutMs: 5 * 60_000,
    },
  );

  await runGit(options.destDir, ["update-ref", "refs/pi-bot/base", headSha]);

  return {
    branchName: cleanBranch,
    commitSha: headSha,
    commitUrl: `https://github.com/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/commit/${headSha}`,
  };
}

/**
 * Build ephemeral shell environment variables that allow agent `bash` commands
 * (`git fetch`/`pull`/`push`, `gh`) to authenticate using the short-lived `GITHUB_TOKEN`
 * without persisting credentials to `.git/config` or `~/.gitconfig`, and stamp git commits
 * with the GitHub App bot identity.
 */
export function buildGitBashEnv(
  token?: string,
  remoteUrl?: string,
  gitIdentity?: GitIdentity,
): Record<string, string> {
  const env: Record<string, string> = {};
  if (token) {
    const targetOrigin =
      remoteUrl && isHttpRemote(remoteUrl) ? new URL(remoteUrl).origin : "https://github.com";
    env.GITHUB_TOKEN = token;
    env.GH_TOKEN = token;
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = `credential.${targetOrigin}.helper`;
    env.GIT_CONFIG_VALUE_0 =
      '!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$GITHUB_TOKEN"; }; f';
  }
  const name = gitIdentity?.name.trim();
  const email = gitIdentity?.email.trim();
  if (name && email) {
    env.GIT_AUTHOR_NAME = name;
    env.GIT_AUTHOR_EMAIL = email;
    env.GIT_COMMITTER_NAME = name;
    env.GIT_COMMITTER_EMAIL = email;
  }
  return env;
}
