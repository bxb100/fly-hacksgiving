import http from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GitHubConnectorClient } from "../../src/runner/github-connector.js";

describe("GitHubConnectorClient (hybrid tokenless Sprites Connector)", () => {
  let server: http.Server;
  let gatewayUrl = "";
  const seenAuthHeaders: Array<string | undefined> = [];
  let createdPrBody: unknown;
  let openPrList: Array<{ number: number; html_url: string }> = [];

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (req.method === "GET" && url.pathname === "/repos/acme/app/branches/pi-bot/new-branch") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Branch not found" }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/branches/pi-bot/issue-7") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "pi-bot/issue-7", protected: false }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/branches/protected-branch") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "protected-branch", protected: true }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/pulls") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(openPrList));
        return;
      }

      if (req.method === "POST" && url.pathname === "/repos/acme/app/pulls") {
        createdPrBody = JSON.parse(rawBody);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ number: 42, html_url: "https://github.com/acme/app/pull/42" }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/repos/acme/app/issues/7") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ number: 7, title: "Demo issue" }));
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

  it("performs tokenless REST reads, checks protected branches, creates/reuses PRs, and retries transient failures", async () => {
    const client = new GitHubConnectorClient({ gatewayBaseUrl: gatewayUrl });

    const issue = await client.requestJson<{ number: number; title: string }>("/repos/acme/app/issues/7");
    expect(issue).toEqual({ number: 7, title: "Demo issue" });

    // Branch protection checks (404 = ok, unprotected = ok, protected = throws)
    await expect(client.assertBranchNotProtected("acme", "app", "pi-bot/new-branch")).resolves.toBeUndefined();
    await expect(client.assertBranchNotProtected("acme", "app", "pi-bot/issue-7")).resolves.toBeUndefined();
    await expect(client.assertBranchNotProtected("acme", "app", "protected-branch")).rejects.toThrow(
      /protected branch/,
    );

    // Creates PR when none open, then reuses existing open PR
    openPrList = [];
    const createdPr = await client.ensurePullRequest({
      owner: "acme",
      repo: "app",
      head: "pi-bot/issue-7",
      base: "main",
      title: "Update docs",
      body: "Body",
    });
    expect(createdPr).toEqual({ number: 42, url: "https://github.com/acme/app/pull/42" });
    expect(createdPrBody).toMatchObject({
      head: "pi-bot/issue-7",
      base: "main",
      title: "Update docs",
    });

    openPrList = [{ number: 42, html_url: "https://github.com/acme/app/pull/42" }];
    const reusedPr = await client.ensurePullRequest({
      owner: "acme",
      repo: "app",
      head: "pi-bot/issue-7",
      base: "main",
      title: "Update docs",
      body: "Body",
    });
    expect(reusedPr).toEqual({ number: 42, url: "https://github.com/acme/app/pull/42" });

    // Assert NO Authorization header was ever emitted from inside the Sprite client.
    expect(seenAuthHeaders.every((h) => h === undefined)).toBe(true);

    // Retry on 429 + 502
    let attempts = 0;
    const retryClient = new GitHubConnectorClient({
      gatewayBaseUrl: "http://mock.local",
      fetchImpl: async () => {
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
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    expect(await retryClient.requestJson<{ ok: boolean }>("/repos/acme/app")).toEqual({ ok: true });
    expect(attempts).toBe(3);
  });
});
