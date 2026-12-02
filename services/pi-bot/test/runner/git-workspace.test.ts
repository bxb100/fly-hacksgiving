import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import {
  buildGitBashEnv,
  cloneBaseRepo,
  commitAndPushChanges,
  resolvePublishTarget,
  syncRepoToTarget,
} from "../../src/runner/git-workspace.js";

const execFile = promisify(execFileCb);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFile("git", [...args], { cwd });
  return stdout.trim();
}

describe("Native git workspace operations", () => {
  it("clones cleanly, syncs ahead/diverged/behind preserving caches/modes/symlinks, and pushes uncommitted + local commits", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-gitws-"));
    const bareDir = path.join(tmpDir, "remote.git");
    const seedDir = path.join(tmpDir, "seed");
    const workDir = path.join(tmpDir, "workspace");

    await fs.mkdir(bareDir, { recursive: true });
    await fs.mkdir(seedDir, { recursive: true });
    await git(bareDir, ["init", "--bare", "--initial-branch=main"]);

    await git(seedDir, ["init", "-b", "main"]);
    await git(seedDir, ["config", "user.name", "seed"]);
    await git(seedDir, ["config", "user.email", "seed@example.com"]);
    await fs.writeFile(path.join(seedDir, "README.md"), "# Base v1\n", "utf8");
    await fs.writeFile(path.join(seedDir, ".gitignore"), "node_modules/\n", "utf8");
    await fs.mkdir(path.join(seedDir, "scripts"), { recursive: true });
    await fs.writeFile(path.join(seedDir, "scripts/run.sh"), "#!/bin/sh\necho v1\n", {
      mode: 0o755,
    });
    await fs.symlink("README.md", path.join(seedDir, "README.link"));
    await git(seedDir, ["add", "-A"]);
    await git(seedDir, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
    const baseSha = await git(seedDir, ["rev-parse", "HEAD"]);
    await git(seedDir, ["remote", "add", "origin", bareDir]);
    await git(seedDir, ["push", "-u", "origin", "main"]);

    // Create diverged feature branch from baseSha
    await git(seedDir, ["checkout", "-b", "feature-diverged"]);
    await fs.writeFile(path.join(seedDir, "feature.txt"), "from feature\n", "utf8");
    await git(seedDir, ["add", "-A"]);
    await git(seedDir, ["-c", "commit.gpgsign=false", "commit", "-m", "feature commit"]);
    const featureSha = await git(seedDir, ["rev-parse", "HEAD"]);
    await git(seedDir, ["push", "origin", "feature-diverged"]);

    // Advance main ahead of baseSha (so main and feature-diverged are diverged!)
    await git(seedDir, ["checkout", "main"]);
    await fs.writeFile(path.join(seedDir, "main-only.txt"), "only on main\n", "utf8");
    await fs.writeFile(path.join(seedDir, "README.md"), "# Main v2\n", "utf8");
    await git(seedDir, ["add", "-A"]);
    await git(seedDir, ["-c", "commit.gpgsign=false", "commit", "-m", "main v2"]);
    const mainV2Sha = await git(seedDir, ["rev-parse", "HEAD"]);
    await git(seedDir, ["push", "origin", "main"]);

    // 1. Clone base repo at main (mainV2Sha), verifying clean remoteUrl & token-free config
    const mat = await cloneBaseRepo({
      owner: "acme",
      repo: "app",
      ref: "main",
      destDir: workDir,
      remoteUrl: bareDir,
      token: "ghs_secret_token_should_not_persist",
    });
    expect(mat.sha).toBe(mainV2Sha);
    expect(mat.method).toBe("git");
    expect(mat.fileCount).toBe(5);
    const gitConfig = await fs.readFile(path.join(workDir, ".git/config"), "utf8");
    expect(gitConfig).not.toContain("ghs_secret_token");

    // Simulate Railpack cache inside workspace
    await fs.mkdir(path.join(workDir, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(workDir, "node_modules/keep.txt"), "cached", "utf8");

    // 2. Sync to diverged feature branch: main-only.txt MUST disappear (no Frankenstein merge), cache MUST stay!
    const syncDiverged = await syncRepoToTarget({
      destDir: workDir,
      owner: "acme",
      repo: "app",
      baseSha: mainV2Sha,
      targetSha: featureSha,
      targetBranch: "feature-diverged",
      workBranch: "feature-diverged",
      remoteUrl: bareDir,
      token: "ghs_secret_token_should_not_persist",
    });
    expect(syncDiverged).toBe("git");
    expect(await fs.readFile(path.join(workDir, "README.md"), "utf8")).toBe("# Base v1\n");
    expect(await fs.readFile(path.join(workDir, "feature.txt"), "utf8")).toBe("from feature\n");
    await expect(fs.stat(path.join(workDir, "main-only.txt"))).rejects.toThrow();
    expect(await fs.readFile(path.join(workDir, "node_modules/keep.txt"), "utf8")).toBe("cached");
    const scriptStat = await fs.stat(path.join(workDir, "scripts/run.sh"));
    expect((scriptStat.mode & 0o111) !== 0).toBe(true);
    expect(await fs.readlink(path.join(workDir, "README.link"))).toBe("README.md");

    // 3. Sync behind (baseSha) in detached mode (Fork PR simulation)
    const syncBehind = await syncRepoToTarget({
      destDir: workDir,
      owner: "acme",
      repo: "app",
      baseSha: mainV2Sha,
      targetSha: baseSha,
      targetBranch: "main",
      workBranch: null,
      remoteUrl: bareDir,
    });
    expect(syncBehind).toBe("git");
    expect(await git(workDir, ["rev-parse", "HEAD"])).toBe(baseSha);
    await expect(fs.stat(path.join(workDir, "feature.txt"))).rejects.toThrow();

    // 4. Sync to issue branch and test rename + delete + agent local commit + multi-publish
    await syncRepoToTarget({
      destDir: workDir,
      owner: "acme",
      repo: "app",
      baseSha: mainV2Sha,
      targetSha: mainV2Sha,
      targetBranch: "main",
      workBranch: "pi-bot/issue-7",
      remoteUrl: bareDir,
    });

    // Uncommitted rename + edit
    await git(workDir, ["mv", "main-only.txt", "renamed-main.txt"]);
    await fs.writeFile(path.join(workDir, "README.md"), "# Updated by pi-bot\n", "utf8");

    const pub1 = await commitAndPushChanges({
      destDir: workDir,
      owner: "acme",
      repo: "app",
      branchName: "pi-bot/issue-7",
      baseBranchForPr: "main",
      allowedPublishBranch: "pi-bot/issue-7",
      baselineSha: mainV2Sha,
      issueNumber: 7,
      deliveryId: "del-1",
      modelId: "claude-sonnet-4-6",
      commitMessage: "pi-bot: rename and update readme",
      remoteUrl: bareDir,
    });
    expect(pub1?.branchName).toBe("pi-bot/issue-7");
    expect(await git(bareDir, ["rev-parse", "refs/heads/pi-bot/issue-7"])).toBe(pub1?.commitSha);
    const pub1Msg = await git(bareDir, ["log", "-1", "--format=%B", pub1!.commitSha]);
    expect(pub1Msg).toContain("Pi-Bot-Issue: acme/app#7");
    expect(pub1Msg).toContain("Pi-Bot-Run: del-1");
    expect(pub1Msg).toContain("Pi-Bot-Model: claude-sonnet-4-6");

    // Second publish in the same run where the agent created a local `git commit` directly
    await fs.writeFile(path.join(workDir, "agent-committed.txt"), "committed locally\n", "utf8");
    await git(workDir, ["add", "agent-committed.txt"]);
    await git(workDir, ["-c", "commit.gpgsign=false", "commit", "-m", "agent local commit"]);

    const pub2 = await commitAndPushChanges({
      destDir: workDir,
      owner: "acme",
      repo: "app",
      branchName: "pi-bot/issue-7",
      baseBranchForPr: "main",
      allowedPublishBranch: "pi-bot/issue-7",
      baselineSha: pub1!.commitSha,
      issueNumber: 7,
      deliveryId: "del-1",
      commitMessage: "fallback message",
      remoteUrl: bareDir,
    });
    expect(pub2).not.toBeNull();
    expect(pub2?.commitSha).not.toBe(pub1?.commitSha);
    expect(await git(bareDir, ["rev-parse", "refs/heads/pi-bot/issue-7"])).toBe(pub2?.commitSha);

    // No further changes -> returns null
    const pub3 = await commitAndPushChanges({
      destDir: workDir,
      owner: "acme",
      repo: "app",
      branchName: "pi-bot/issue-7",
      baseBranchForPr: "main",
      allowedPublishBranch: "pi-bot/issue-7",
      baselineSha: pub2!.commitSha,
      commitMessage: "nothing",
      remoteUrl: bareDir,
    });
    expect(pub3).toBeNull();

    // Direct stacked child branches are allowed, and the parent ref stays untouched.
    await fs.writeFile(path.join(workDir, "policy.txt"), "policy layer\n", "utf8");
    const childPub = await commitAndPushChanges({
      destDir: workDir,
      owner: "acme",
      repo: "app",
      branchName: "pi-bot/issue-7-policy",
      baseBranchForPr: "main",
      allowedPublishBranch: "pi-bot/issue-7",
      baselineSha: pub2!.commitSha,
      issueNumber: 7,
      deliveryId: "del-2",
      commitMessage: "pi-bot: add policy layer",
      remoteUrl: bareDir,
    });
    expect(childPub?.branchName).toBe("pi-bot/issue-7-policy");
    expect(await git(bareDir, ["rev-parse", "refs/heads/pi-bot/issue-7-policy"])).toBe(
      childPub?.commitSha,
    );
    expect(await git(bareDir, ["rev-parse", "refs/heads/pi-bot/issue-7"])).toBe(pub2?.commitSha);

    // Sibling and nested branches are not direct children of the allowed branch.
    await expect(
      commitAndPushChanges({
        destDir: workDir,
        owner: "acme",
        repo: "app",
        branchName: "pi-bot/issue-8-policy",
        baseBranchForPr: "main",
        allowedPublishBranch: "pi-bot/issue-7",
        baselineSha: childPub!.commitSha,
        commitMessage: "bad sibling",
        remoteUrl: bareDir,
      }),
    ).rejects.toThrow(/direct stacked child/);

    await expect(
      commitAndPushChanges({
        destDir: workDir,
        owner: "acme",
        repo: "app",
        branchName: "pi-bot/issue-7-policy/nested",
        baseBranchForPr: "main",
        allowedPublishBranch: "pi-bot/issue-7",
        baselineSha: childPub!.commitSha,
        commitMessage: "bad nested",
        remoteUrl: bareDir,
      }),
    ).rejects.toThrow(/direct stacked child/);

    // Branch guard checks
    await expect(
      commitAndPushChanges({
        destDir: workDir,
        owner: "acme",
        repo: "app",
        branchName: "main",
        baseBranchForPr: "main",
        allowedPublishBranch: "pi-bot/issue-7",
        baselineSha: pub2!.commitSha,
        commitMessage: "bad",
        remoteUrl: bareDir,
      }),
    ).rejects.toThrow(/protected\/default branch/);

    await expect(
      commitAndPushChanges({
        destDir: workDir,
        owner: "acme",
        repo: "app",
        branchName: "pi-bot/issue-7",
        baseBranchForPr: "main",
        allowedPublishBranch: null,
        baselineSha: pub2!.commitSha,
        commitMessage: "fork",
        remoteUrl: bareDir,
      }),
    ).rejects.toThrow(/disabled/);

    // Bash credential env builder
    const botIdentity = {
      name: "fly-pi-bot[bot]",
      email: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
    };
    const bashEnv = buildGitBashEnv("ghs_short_123", "https://github.com/acme/app.git");
    expect(bashEnv.GITHUB_TOKEN).toBe("ghs_short_123");
    expect(bashEnv.GH_TOKEN).toBe("ghs_short_123");
    expect(bashEnv.GIT_CONFIG_COUNT).toBe("1");
    expect(bashEnv.GIT_CONFIG_KEY_0).toBe("credential.https://github.com.helper");
    expect(bashEnv.GIT_AUTHOR_NAME).toBeUndefined();
    expect(buildGitBashEnv(undefined)).toEqual({});
    expect(buildGitBashEnv(undefined, undefined, botIdentity)).toEqual({
      GIT_AUTHOR_NAME: "fly-pi-bot[bot]",
      GIT_AUTHOR_EMAIL: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
      GIT_COMMITTER_NAME: "fly-pi-bot[bot]",
      GIT_COMMITTER_EMAIL: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
    });
    const bashEnvWithIdentity = buildGitBashEnv(
      "ghs_short_123",
      "https://github.com/acme/app.git",
      botIdentity,
    );
    expect(bashEnvWithIdentity.GITHUB_TOKEN).toBe("ghs_short_123");
    expect(bashEnvWithIdentity.GIT_AUTHOR_NAME).toBe("fly-pi-bot[bot]");
    expect(bashEnvWithIdentity.GIT_COMMITTER_EMAIL).toBe(
      "362791501+fly-pi-bot[bot]@users.noreply.github.com",
    );

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("overrides global Sprite ~/.gitconfig and inherited env vars with repo-local bot git identity", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-gitid-"));
    const fakeHome = path.join(tmpDir, "home");
    const bareDir = path.join(tmpDir, "remote.git");
    const seedDir = path.join(tmpDir, "seed");
    const workDir = path.join(tmpDir, "workspace");
    const origHome = process.env.HOME;

    try {
      await fs.mkdir(fakeHome, { recursive: true });
      await fs.mkdir(bareDir, { recursive: true });
      await fs.mkdir(seedDir, { recursive: true });
      await fs.writeFile(
        path.join(fakeHome, ".gitconfig"),
        "[user]\n\tname = Sprite\n\temail = noreply@sprites.dev\n",
        "utf8",
      );
      process.env.HOME = fakeHome;

      await git(bareDir, ["init", "--bare", "--initial-branch=main"]);
      await git(seedDir, ["init", "-b", "main"]);
      await git(seedDir, ["config", "user.name", "seed"]);
      await git(seedDir, ["config", "user.email", "seed@example.com"]);
      await fs.writeFile(path.join(seedDir, "README.md"), "# Seed\n", "utf8");
      await git(seedDir, ["add", "-A"]);
      await git(seedDir, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
      const baseSha = await git(seedDir, ["rev-parse", "HEAD"]);
      await git(seedDir, ["remote", "add", "origin", bareDir]);
      await git(seedDir, ["push", "-u", "origin", "main"]);

      const botIdentity = {
        name: "fly-pi-bot[bot]",
        email: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
      };
      const expectedFormat =
        "fly-pi-bot[bot]|362791501+fly-pi-bot[bot]@users.noreply.github.com|fly-pi-bot[bot]|362791501+fly-pi-bot[bot]@users.noreply.github.com";

      await cloneBaseRepo({
        owner: "acme",
        repo: "app",
        ref: "main",
        destDir: workDir,
        remoteUrl: bareDir,
        gitIdentity: botIdentity,
      });

      expect(await git(workDir, ["config", "--local", "--get", "user.name"])).toBe(botIdentity.name);
      expect(await git(workDir, ["config", "--local", "--get", "user.email"])).toBe(
        botIdentity.email,
      );

      await syncRepoToTarget({
        destDir: workDir,
        owner: "acme",
        repo: "app",
        baseSha,
        targetSha: baseSha,
        targetBranch: "main",
        workBranch: "pi-bot/issue-9",
        remoteUrl: bareDir,
        gitIdentity: botIdentity,
      });

      await fs.writeFile(path.join(workDir, "README.md"), "# Updated via publish\n", "utf8");
      const pub = await commitAndPushChanges({
        destDir: workDir,
        owner: "acme",
        repo: "app",
        branchName: "pi-bot/issue-9",
        baseBranchForPr: "main",
        allowedPublishBranch: "pi-bot/issue-9",
        baselineSha: baseSha,
        issueNumber: 9,
        commitMessage: "docs: update README",
        remoteUrl: bareDir,
        gitIdentity: botIdentity,
      });
      expect(pub).not.toBeNull();
      expect(await git(bareDir, ["log", "-1", "--format=%an|%ae|%cn|%ce", pub!.commitSha])).toBe(
        expectedFormat,
      );

      // Direct `git commit` via agent bash env must also ignore global ~/.gitconfig ("Sprite")
      await fs.writeFile(path.join(workDir, "bash-commit.txt"), "via bash\n", "utf8");
      const bashEnv = buildGitBashEnv("ghs_short_123", "https://github.com/acme/app.git", botIdentity);
      await execFile("git", ["add", "bash-commit.txt"], { cwd: workDir, env: { ...process.env, ...bashEnv } });
      await execFile("git", ["-c", "commit.gpgsign=false", "commit", "-m", "bash direct commit"], {
        cwd: workDir,
        env: { ...process.env, ...bashEnv },
      });
      const bashSha = await git(workDir, ["rev-parse", "HEAD"]);
      expect(await git(workDir, ["log", "-1", "--format=%an|%ae|%cn|%ce", bashSha])).toBe(
        expectedFormat,
      );
    } finally {
      if (origHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = origHome;
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolves PR head and direct stacked child publish targets", () => {
    expect(
      resolvePublishTarget({
        defaultBranch: "main",
        allowedPublishBranch: "pi-bot/issue-12",
      }),
    ).toEqual({
      branchName: "pi-bot/issue-12",
      baseBranch: "main",
      stackedChild: false,
    });

    expect(
      resolvePublishTarget({
        branchName: "pi-bot/issue-12-policy",
        defaultBranch: "main",
        allowedPublishBranch: "pi-bot/issue-12",
      }),
    ).toEqual({
      branchName: "pi-bot/issue-12-policy",
      baseBranch: "pi-bot/issue-12",
      stackedChild: true,
    });

    expect(() =>
      resolvePublishTarget({
        branchName: "main",
        defaultBranch: "main",
        allowedPublishBranch: "pi-bot/issue-12",
      }),
    ).toThrow(/protected\/default branch/);

    expect(() =>
      resolvePublishTarget({
        branchName: "pi-bot/issue-12policy",
        defaultBranch: "main",
        allowedPublishBranch: "pi-bot/issue-12",
      }),
    ).toThrow(/direct stacked child/);

    expect(() =>
      resolvePublishTarget({
        branchName: "pi-bot/issue-12-policy/nested",
        defaultBranch: "main",
        allowedPublishBranch: "pi-bot/issue-12",
      }),
    ).toThrow(/direct stacked child/);

    expect(() =>
      resolvePublishTarget({
        branchName: "pi-bot/issue-12-policy",
        defaultBranch: "main",
        allowedPublishBranch: null,
      }),
    ).toThrow(/disabled/);
  });
});
