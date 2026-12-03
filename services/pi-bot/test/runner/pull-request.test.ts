import { describe, expect, it } from "vitest";

import { apiBaseForRemote, ensurePullRequestViaApi } from "../../src/runner/pull-request.js";

describe("apiBaseForRemote", () => {
  it("maps github.com remotes to api.github.com", () => {
    expect(apiBaseForRemote("https://github.com/acme/app.git")).toBe("https://api.github.com");
  });

  it("maps GHES remotes to their v3 API", () => {
    expect(apiBaseForRemote("https://ghe.corp.example/acme/app.git")).toBe(
      "https://ghe.corp.example/api/v3",
    );
  });

  it("falls back to github.com for missing or malformed remotes", () => {
    expect(apiBaseForRemote(undefined)).toBe("https://api.github.com");
    expect(apiBaseForRemote("not-a-url")).toBe("https://api.github.com");
  });
});

describe("ensurePullRequestViaApi", () => {
  const baseOptions = {
    apiBase: "https://api.github.com",
    owner: "acme",
    repo: "app",
    head: "pi-bot/issue-1",
    base: "main",
    title: "test pr",
    body: "body",
    token: "ghs_test_token",
  };

  function fakeFetch(responses: Map<string, { status: number; body: unknown }>) {
    const calls: Array<{ url: string; method: string; authorization: string | null }> = [];
    const impl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      const match = responses.get(`${method} ${url}`);
      if (!match) {
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }
      return new Response(JSON.stringify(match.body), {
        status: match.status,
        headers: { "Content-Type": "application/json" },
      });
    };
    return { calls, impl };
  }

  it("reuses an existing open PR for the head branch", async () => {
    const listUrl =
      "https://api.github.com/repos/acme/app/pulls?state=open&head=acme%3Api-bot%2Fissue-1";
    const { calls, impl } = fakeFetch(
      new Map([[`GET ${listUrl}`, { status: 200, body: [{ number: 7, html_url: "u7" }]] }]),
    );

    const pr = await ensurePullRequestViaApi({ ...baseOptions, fetchImpl: impl });

    expect(pr).toEqual({ number: 7, url: "u7" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.authorization).toBe("Bearer ghs_test_token");
  });

  it("creates a PR when none is open, sending the installation token", async () => {
    const listUrl =
      "https://api.github.com/repos/acme/app/pulls?state=open&head=acme%3Api-bot%2Fissue-1";
    const createUrl = "https://api.github.com/repos/acme/app/pulls";
    let createdBody: unknown;
    const { calls, impl } = fakeFetch(
      new Map([
        [`GET ${listUrl}`, { status: 200, body: [] }],
        [`POST ${createUrl}`, { status: 201, body: { number: 9, html_url: "u9" } }],
      ]),
    );
    const wrapped: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "POST") createdBody = JSON.parse(String(init?.body));
      return impl(input, init);
    };

    const pr = await ensurePullRequestViaApi({ ...baseOptions, fetchImpl: wrapped });

    expect(pr).toEqual({ number: 9, url: "u9" });
    expect(calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect(createdBody).toMatchObject({ title: "test pr", head: "pi-bot/issue-1", base: "main" });
  });

  it("throws with status context when the list call fails", async () => {
    const listUrl =
      "https://api.github.com/repos/acme/app/pulls?state=open&head=acme%3Api-bot%2Fissue-1";
    const { impl } = fakeFetch(new Map([[`GET ${listUrl}`, { status: 401, body: {} }]]));

    await expect(
      ensurePullRequestViaApi({ ...baseOptions, fetchImpl: impl }),
    ).rejects.toThrow(/\(401\)/);
  });
});
