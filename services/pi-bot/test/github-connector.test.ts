import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GitHubConnectorClient } from "../src/runner/github-connector.js";

const execFile = promisify(execFileCb);

describe("GitHubConnectorClient (tokenless Sprites Connector)", () => {
  let server: http.Server;
  let gatewayUrl = "";
  const seenAuthHeaders: Array<string | undefined> = [];
  const createdBlobs: string[] = [];
  const createdCommits: Array<{ message: string; tree: string; parents: string[] }> = [];
  let createdRefBody: unknown;
  let createdPrBody: unknown;

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");

      // Commits resolve
      if (req.method === "GET" && url.pathname === "/repos/acme/app/commits/main") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sha: "base111", commit: { tree: { sha: "tree111" } } }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/repos/acme/app/commits/target222") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sha: "target222", commit: { tree: { sha: "tree222" } } }));
        return;
      }

      // Simulate tarball redirect failure so Git Trees + Blobs fallback is exercised
      if (req.method === "GET" && url.pathname === "/repos/acme/app/tarball/base111") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Not proxied" }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/git/trees/tree111") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            sha: "tree111",
            truncated: false,
            tree: [
              { path: "README.md", mode: "100644", type: "blob", sha: "blob-readme" },
              { path: "scripts/run.sh", mode: "100755", type: "blob", sha: "blob-script" },
            ],
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/git/blobs/blob-readme") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            sha: "blob-readme",
            encoding: "base64",
            content: Buffer.from("# Hello\n", "utf8").toString("base64"),
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/git/blobs/blob-script") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            sha: "blob-script",
            encoding: "base64",
            content: Buffer.from("#!/bin/sh\necho hi\n", "utf8").toString("base64"),
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/compare/base111...target222") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ahead",
            files: [{ filename: "README.md", status: "modified", sha: "blob-readme-v2" }],
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/git/blobs/blob-readme-v2") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            sha: "blob-readme-v2",
            encoding: "base64",
            content: Buffer.from("# Hello v2\n", "utf8").toString("base64"),
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/repos/acme/app/git/blobs") {
        const idx = createdBlobs.length + 1;
        const sha = `newblob-${idx}`;
        createdBlobs.push(sha);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sha }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/repos/acme/app/git/trees") {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sha: "newtree-1" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/repos/acme/app/git/commits") {
        createdCommits.push(JSON.parse(rawBody));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            sha: "newcommit-999",
            html_url: "https://github.com/acme/app/commit/newcommit-999",
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/git/ref/heads/pi-bot/issue-7") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/repos/acme/app/git/refs") {
        createdRefBody = JSON.parse(rawBody);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ref: "refs/heads/pi-bot/issue-7", object: { sha: "newcommit-999" } }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/pulls") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }

      if (req.method === "POST" && url.pathname === "/repos/acme/app/pulls") {
        createdPrBody = JSON.parse(rawBody);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ number: 42, html_url: "https://github.com/acme/app/pull/42" }));
        return;
      }

      res.writeHead(404);
      res.end("Unhandled mock route");
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
    gatewayUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("materializes via Git Trees fallback, syncs incrementally, and publishes via Git Data API without auth headers", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-ghconn-"));
    const repoDir = path.join(tmpDir, "repo");
    const client = new GitHubConnectorClient({ gatewayBaseUrl: gatewayUrl });

    const mat = await client.materializeRepo("acme", "app", "main", repoDir);
    expect(mat.sha).toBe("base111");
    expect(mat.method).toBe("trees");
    expect(mat.fileCount).toBe(2);

    const scriptStat = await fs.stat(path.join(repoDir, "scripts/run.sh"));
    expect((scriptStat.mode & 0o111) !== 0).toBe(true);

    // Simulate Railpack-built cache that must survive incremental sync.
    await fs.mkdir(path.join(repoDir, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(repoDir, ".gitignore"), "node_modules/\n", "utf8");
    await execFile("git", ["add", ".gitignore"], { cwd: repoDir });
    await execFile("git", ["-c", "commit.gpgsign=false", "commit", "-m", "ignore node_modules"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "node_modules/keep.txt"), "cached", "utf8");

    const syncMethod = await client.syncRepo("acme", "app", "base111", "target222", repoDir);
    expect(syncMethod).toBe("compare");
    expect(await fs.readFile(path.join(repoDir, "README.md"), "utf8")).toBe("# Hello v2\n");
    expect(await fs.readFile(path.join(repoDir, "node_modules/keep.txt"), "utf8")).toBe("cached");

    // Agent modifies a file and creates another
    await fs.writeFile(path.join(repoDir, "README.md"), "# Hello from pi-bot\n", "utf8");
    await fs.writeFile(path.join(repoDir, "src.ts"), "export const x = 1;\n", "utf8");

    const published = await client.publishChanges({
      owner: "acme",
      repo: "app",
      parentSha: "target222",
      destDir: repoDir,
      branchName: "pi-bot/issue-7",
      baseBranchForPr: "main",
      allowedPublishBranch: "pi-bot/issue-7",
      deliveryId: "del-test-1",
      issueNumber: 7,
      modelId: "claude-sonnet-4-6",
      commitMessage: "pi-bot: update docs",
      prTitle: "Update docs",
      createPr: true,
    });

    expect(published?.branchName).toBe("pi-bot/issue-7");
    expect(published?.commitSha).toBe("newcommit-999");
    expect(published?.prNumber).toBe(42);
    expect(createdBlobs.length).toBe(2);
    expect(createdCommits[0]?.parents).toEqual(["target222"]);
    expect(createdRefBody).toEqual({
      ref: "refs/heads/pi-bot/issue-7",
      sha: "newcommit-999",
    });
    expect(createdPrBody).toMatchObject({
      head: "pi-bot/issue-7",
      base: "main",
    });

    // Assert NO Authorization header was ever emitted from inside the Sprite client.
    expect(seenAuthHeaders.every((h) => h === undefined)).toBe(true);
    expect(createdCommits[0]?.message).toContain("Pi-Bot-Issue: acme/app#7");
    expect(createdCommits[0]?.message).toContain("Pi-Bot-Run: del-test-1");
    expect(createdCommits[0]?.message).toContain("Pi-Bot-Model: claude-sonnet-4-6");

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces branch guards, commit trailers, symlink traversal protection, and HTTP retries", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-ghguard-"));
    const repoDir = path.join(tmpDir, "repo");
    const outsideDir = path.join(tmpDir, "outside");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await execFile("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFile("git", ["config", "user.name", "bot"], { cwd: repoDir });
    await execFile("git", ["config", "user.email", "bot@example.com"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "a.txt"), "one\n", "utf8");
    await execFile("git", ["add", "-A"], { cwd: repoDir });
    await execFile("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "a.txt"), "two\n", "utf8");

    const client = new GitHubConnectorClient({ gatewayBaseUrl: gatewayUrl });

    // Branch guard checks
    await expect(
      client.publishChanges({
        owner: "acme",
        repo: "app",
        parentSha: "base111",
        destDir: repoDir,
        branchName: "main",
        baseBranchForPr: "main",
        allowedPublishBranch: "pi-bot/issue-1",
        commitMessage: "bad",
        createPr: false,
      }),
    ).rejects.toThrow(/protected\/default branch/);

    await expect(
      client.publishChanges({
        owner: "acme",
        repo: "app",
        parentSha: "base111",
        destDir: repoDir,
        branchName: "other-branch",
        baseBranchForPr: "main",
        allowedPublishBranch: "pi-bot/issue-1",
        commitMessage: "bad",
        createPr: false,
      }),
    ).rejects.toThrow(/allowed: "pi-bot\/issue-1"/);

    // Symlink parent traversal rejection during syncRepo
    await fs.symlink(outsideDir, path.join(repoDir, "escape"));
    const symlinkClient = new GitHubConnectorClient({
      gatewayBaseUrl: "http://mock.local",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("/compare/")) {
          return new Response(
            JSON.stringify({
              status: "ahead",
              files: [{ filename: "escape/pwn.txt", status: "added" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/contents/escape/pwn.txt")) {
          return new Response(
            JSON.stringify({
              encoding: "base64",
              content: Buffer.from("pwn", "utf8").toString("base64"),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    await expect(
      symlinkClient.syncRepo("acme", "app", "base111", "target222", repoDir),
    ).rejects.toThrow();
    await expect(fs.stat(path.join(outsideDir, "pwn.txt"))).rejects.toThrow();

    // Retry on 429 + 502 and protected branch refusal
    let attempts = 0;
    const retryClient = new GitHubConnectorClient({
      gatewayBaseUrl: "http://mock.local",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("/commits/base111")) {
          attempts += 1;
          if (attempts === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "Retry-After": "0" },
            });
          }
          if (attempts === 2) {
            return new Response("bad gateway", { status: 502 });
          }
          return new Response(
            JSON.stringify({ sha: "base111", commit: { tree: { sha: "tree111" } } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/branches/protected-branch")) {
          return new Response(JSON.stringify({ protected: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/git/blobs") || u.includes("/git/trees") || u.includes("/git/commits")) {
          return new Response(JSON.stringify({ sha: "abc123" }), {
            status: 201,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const resolved = await retryClient.resolveCommit("acme", "app", "base111");
    expect(resolved.sha).toBe("base111");
    expect(attempts).toBe(3);

    await expect(
      retryClient.publishChanges({
        owner: "acme",
        repo: "app",
        parentSha: "base111",
        destDir: repoDir,
        branchName: "protected-branch",
        baseBranchForPr: "main",
        allowedPublishBranch: "protected-branch",
        deliveryId: "del-9",
        issueNumber: 1,
        modelId: "claude-sonnet-4-6",
        commitMessage: "update",
        createPr: false,
      }),
    ).rejects.toThrow(/protected branch/);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
