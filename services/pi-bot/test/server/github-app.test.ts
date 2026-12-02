import { generateKeyPairSync } from "node:crypto";
import http from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GitHubAppClient } from "../../src/server/github-app.js";

describe("GitHubAppClient (@octokit/auth-app)", () => {
  let server: http.Server;
  let baseUrl = "";
  let tokenCounter = 0;
  let appMetaCalls = 0;
  let botUserCalls = 0;
  const appMetaAuthHeaders: Array<string | undefined> = [];
  const botUserAuthHeaders: Array<string | undefined> = [];
  const accessTokenRequests: Array<{
    authHeader?: string;
    body: { repositories?: string[]; permissions?: Record<string, string> };
  }> = [];
  const revokeRequests: Array<{ authHeader?: string }> = [];

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (req.method === "GET" && url.pathname === "/app") {
        appMetaCalls += 1;
        appMetaAuthHeaders.push(req.headers.authorization);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: 12345, slug: "fly-pi-bot", name: "Fly Pi Bot" }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/users/fly-pi-bot%5Bbot%5D") {
        botUserCalls += 1;
        botUserAuthHeaders.push(req.headers.authorization);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: 362791501, login: "fly-pi-bot[bot]", type: "Bot" }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/app/installations/42/access_tokens") {
        tokenCounter += 1;
        const parsed = rawBody ? (JSON.parse(rawBody) as { repositories?: string[]; permissions?: Record<string, string> }) : {};
        accessTokenRequests.push({
          ...(req.headers.authorization ? { authHeader: req.headers.authorization } : {}),
          body: parsed,
        });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            token: `ghs_test_token_${tokenCounter}`,
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
            permissions: parsed.permissions ?? { contents: "read" },
            repository_selection: parsed.repositories ? "selected" : "all",
            repositories: (parsed.repositories ?? []).map((name, idx) => ({ id: idx + 1, name })),
          }),
        );
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/installation/token") {
        revokeRequests.push({
          ...(req.headers.authorization ? { authHeader: req.headers.authorization } : {}),
        });
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock GitHub server");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("supports PKCS#1 and PKCS#8 keys, mints uncached single-repo scoped tokens, and revokes tokens", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const clientPkcs1 = new GitHubAppClient({
      appId: "12345",
      privateKeyPem: pkcs1Pem,
      apiBaseUrl: baseUrl,
    });
    const clientPkcs8 = new GitHubAppClient({
      appId: "12345",
      privateKeyPem: pkcs8Pem,
      apiBaseUrl: baseUrl,
    });

    // Cached control-plane installation token
    const cpToken1 = await clientPkcs1.getInstallationToken(42);
    const cpToken2 = await clientPkcs1.getInstallationToken(42);
    expect(cpToken1).toBe("ghs_test_token_1");
    expect(cpToken2).toBe("ghs_test_token_1");

    // Uncached single-repository scoped tokens must mint fresh tokens every time
    const scoped1 = await clientPkcs1.createScopedInstallationToken({
      installationId: 42,
      repositoryName: "app",
      permissions: { contents: "read", metadata: "read" },
    });
    const scoped2 = await clientPkcs8.createScopedInstallationToken({
      installationId: 42,
      repositoryName: "app",
      permissions: { contents: "write", pull_requests: "write", issues: "read", metadata: "read" },
    });
    const scoped3 = await clientPkcs1.createScopedInstallationToken({
      installationId: 42,
      repositoryName: "app",
      permissions: { contents: "read", metadata: "read" },
    });

    expect(scoped1.token).toBe("ghs_test_token_2");
    expect(scoped2.token).toBe("ghs_test_token_3");
    expect(scoped3.token).toBe("ghs_test_token_4");

    expect(accessTokenRequests[1]?.authHeader).toMatch(/^bearer eyJ/i);
    expect(accessTokenRequests[1]?.body).toEqual({
      repositories: ["app"],
      permissions: { contents: "read", metadata: "read" },
    });
    expect(accessTokenRequests[2]?.body).toEqual({
      repositories: ["app"],
      permissions: { contents: "write", pull_requests: "write", issues: "read", metadata: "read" },
    });

    await clientPkcs1.revokeInstallationToken(scoped1.token);
    await clientPkcs8.revokeInstallationToken(scoped2.token);
    expect(revokeRequests).toEqual([
      { authHeader: "Bearer ghs_test_token_2" },
      { authHeader: "Bearer ghs_test_token_3" },
    ]);

    const identity1 = await clientPkcs1.getBotGitIdentity(42);
    const identity2 = await clientPkcs1.getBotGitIdentity(42);
    expect(identity1).toEqual({
      name: "fly-pi-bot[bot]",
      email: "362791501+fly-pi-bot[bot]@users.noreply.github.com",
    });
    expect(identity2).toEqual(identity1);
    expect(appMetaCalls).toBe(1);
    expect(botUserCalls).toBe(1);
    expect(appMetaAuthHeaders[0]).toMatch(/^Bearer eyJ/);
    expect(botUserAuthHeaders[0]).toBe("Bearer ghs_test_token_1");
  });
});
