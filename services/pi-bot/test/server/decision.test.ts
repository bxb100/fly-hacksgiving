import { describe, expect, it } from "vitest";

import {
  classifyMessageSlowPath,
  evaluatePermissionDecision,
  findProgrammaticPermissionApproval,
  resolveRepoDecisionConfig,
} from "../../src/server/decision.js";
import { parseMagpieYaml } from "../../src/server/magpie-config.js";

describe("classifyMessageSlowPath", () => {
  const baseInput = {
    repoFullName: "acme/app",
    issueNumber: 42,
    isPullRequest: false,
    title: "Fix flaky worker",
    issueBody: "Worker crashes when timeout is too small.",
    actor: "alice",
    body: "Can you also update the test timeout?",
    recentComments: [
      {
        actor: "fly-pi-bot[bot]",
        isBot: true,
        body: "I increased the worker retry delay.",
        createdAt: "2026-11-30T09:00:00Z",
      },
      {
        actor: "alice",
        isBot: false,
        body: "What about the test timeout?",
        createdAt: "2026-11-30T09:05:00Z",
      },
    ],
  };

  it("calls TypeSafe System One /v1/systemone with Companion Noul + Choice and parses official answers envelope", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenBody: Record<string, unknown> | undefined;

    const mockFetch: typeof fetch = async (input, init) => {
      seenUrl = typeof input === "string" ? input : input.toString();
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: "jev/system-one",
          answers: {
            is_bot_relevant: {
              type: "noul",
              noul: 0.94,
            },
            message_level: {
              type: "choice",
              choice: "explicit_request",
              probabilities: {
                ignore: 0.02,
                candidate: 0.08,
                explicit_request: 0.9,
              },
              confidence: 0.88,
            },
          },
          usage: { input_tokens: 120, output_tokens: 18 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await classifyMessageSlowPath(baseInput, {
      api: "system-one",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "jev/system-one",
      fetchImpl: mockFetch,
    });

    expect(seenUrl).toBe("http://magpie-gateway.flycast/v1/systemone");
    expect(seenAuth).toBe("Bearer sk-magpie-key-test");
    expect(seenBody?.model).toBe("jev/system-one");
    const questions = seenBody?.questions as Record<string, { type: string }>;
    expect(questions?.is_bot_relevant?.type).toBe("noul");
    expect(questions?.message_level?.type).toBe("choice");
    const state = seenBody?.state as Record<string, unknown>;
    expect(state?.issue_body).toBe("Worker crashes when timeout is too small.");
    expect(state?.recent_thread_comments).toHaveLength(2);
    expect(seenBody?.messages).toBeUndefined();
    expect(res).toEqual({
      level: "explicit_request",
      rawChoice: "explicit_request",
      confidence: 0.88,
      probability: 0.9,
      noulProbability: 0.94,
      api: "system-one",
      model: "jev/system-one",
    });
  });

  it("gates System One Choice with Companion Noul, minConfidence, and minProbability", async () => {
    const lowNoulFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            is_bot_relevant: { type: "noul", noul: 0.12 },
            message_level: {
              type: "choice",
              choice: "explicit_request",
              probabilities: { ignore: 0.1, candidate: 0.1, explicit_request: 0.8 },
              confidence: 0.85,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const resNoul = await classifyMessageSlowPath(baseInput, {
      api: "system-one",
      gatewayUrl: "http://magpie-gateway.flycast/v1",
      token: "sk-magpie-key-test",
      model: "jev-latest",
      noulThreshold: 0.5,
      fetchImpl: lowNoulFetch,
    });
    expect(resNoul.level).toBe("ignore");
    expect(resNoul.noulProbability).toBe(0.12);
    expect(resNoul.reason).toContain("decision_noul_below_threshold");

    const lowConfFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            is_bot_relevant: { type: "noul", noul: 0.92 },
            message_level: {
              type: "choice",
              choice: "explicit_request",
              probabilities: { ignore: 0.2, candidate: 0.2, explicit_request: 0.6 },
              confidence: 0.41,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const resConf = await classifyMessageSlowPath(baseInput, {
      api: "system-one",
      gatewayUrl: "http://magpie-gateway.flycast/v1",
      token: "sk-magpie-key-test",
      model: "jev-latest",
      minConfidence: 0.7,
      fetchImpl: lowConfFetch,
    });
    expect(resConf.level).toBe("ignore");
    expect(resConf.rawChoice).toBe("explicit_request");
    expect(resConf.reason).toContain("decision_low_confidence");

    const lowProbFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: {
            is_bot_relevant: { type: "noul", noul: 0.9 },
            message_level: {
              type: "choice",
              choice: "explicit_request",
              probabilities: { ignore: 0.25, candidate: 0.3, explicit_request: 0.45 },
              confidence: 0.85,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const resProb = await classifyMessageSlowPath(baseInput, {
      api: "system-one",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "jev-latest",
      minProbability: 0.6,
      fetchImpl: lowProbFetch,
    });
    expect(resProb.level).toBe("ignore");
    expect(resProb.rawChoice).toBe("explicit_request");
    expect(resProb.reason).toContain("decision_low_probability");
  });

  it("calls OpenAI Chat Completions /v1/chat/completions with json_schema and falls back to json_object on 400", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      callCount += 1;
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toBe("http://magpie-gateway.flycast/v1/chat/completions");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenBodies.push(body);
      expect(body.questions).toBeUndefined();
      expect(body.state).toBeUndefined();

      if (callCount === 1) {
        return new Response("json_schema unsupported", { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '{"level":"candidate","reason":"provides extra logs"}',
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await classifyMessageSlowPath(
      { ...baseInput, body: "FYI here are the CI logs from earlier." },
      {
        gatewayUrl: "http://magpie-gateway.flycast",
        token: "sk-magpie-key-test",
        model: "gpt-4o-mini",
        fetchImpl: mockFetch,
      },
    );

    expect(seenBodies).toHaveLength(2);
    expect((seenBodies[0]?.response_format as { type: string })?.type).toBe("json_schema");
    expect((seenBodies[1]?.response_format as { type: string })?.type).toBe("json_object");
    expect(res).toEqual({
      level: "candidate",
      reason: "provides extra logs",
      api: "openai-completions",
      model: "gpt-4o-mini",
    });
  });

  it("calls OpenAI Responses /v1/responses with text.format json_schema and parses output_text", async () => {
    let seenUrl = "";
    let seenBody: Record<string, unknown> | undefined;

    const mockFetch: typeof fetch = async (input, init) => {
      seenUrl = typeof input === "string" ? input : input.toString();
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output_text: '{"level":"explicit_request","reason":"asks bot to fix timeout"}',
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await classifyMessageSlowPath(baseInput, {
      api: "openai-responses",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "gpt-5-mini",
      fetchImpl: mockFetch,
    });

    expect(seenUrl).toBe("http://magpie-gateway.flycast/v1/responses");
    expect((seenBody?.text as { format?: { type?: string } })?.format?.type).toBe("json_schema");
    expect(seenBody?.questions).toBeUndefined();
    expect(seenBody?.messages).toBeUndefined();
    expect(res).toEqual({
      level: "explicit_request",
      reason: "asks bot to fix timeout",
      api: "openai-responses",
      model: "gpt-5-mini",
    });
  });

  it("fails closed to ignore on HTTP errors, network throws, missing answers, or invalid choices", async () => {
    const httpErrFetch: typeof fetch = async () => new Response("boom", { status: 500 });
    const resHttp = await classifyMessageSlowPath(baseInput, {
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "jev/system-one",
      fetchImpl: httpErrFetch,
    });
    expect(resHttp.level).toBe("ignore");

    const invalidChoiceFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          model: "jev/system-one",
          answers: {
            is_bot_relevant: { type: "noul", noul: 0.9 },
            message_level: { type: "choice", choice: "unknown_label" },
          },
        }),
        { status: 200 },
      );
    const resInvalid = await classifyMessageSlowPath(baseInput, {
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "jev/system-one",
      fetchImpl: invalidChoiceFetch,
    });
    expect(resInvalid.level).toBe("ignore");

    const throwFetch: typeof fetch = async () => {
      throw new Error("Bearer sk-magpie-key-secret connection refused");
    };
    const resThrow = await classifyMessageSlowPath(baseInput, {
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "gpt-4o-mini",
      fetchImpl: throwFetch,
    });
    expect(resThrow.level).toBe("ignore");
    expect(resThrow.reason).not.toContain("sk-magpie-key-secret");
  });
});

describe("findProgrammaticPermissionApproval", () => {
  it("matches explicit English and Chinese approval phrases case-insensitively", () => {
    expect(
      findProgrammaticPermissionApproval([{ actor: "alice", body: "Agree to Appeal" }]),
    ).toEqual({
      approved: true,
      matchedActor: "alice",
      matchedPhrase: "Agree to Appeal",
    });

    const doubleG = "agg" + "ree to appeal";
    expect(
      findProgrammaticPermissionApproval([{ actor: "alice", body: `${doubleG}, please edit the issue` }]),
    ).toEqual({
      approved: true,
      matchedActor: "alice",
      matchedPhrase: doubleG,
    });

    expect(
      findProgrammaticPermissionApproval([{ actor: "bob", body: "/pi 授权关闭这个 issue" }]),
    ).toEqual({
      approved: true,
      matchedActor: "bob",
      matchedPhrase: "授权",
    });
  });

  it("rejects negated forms and ignores fenced code blocks or quoted lines", () => {
    expect(
      findProgrammaticPermissionApproval([
        { actor: "alice", body: "I do not agree to appeal" },
        { actor: "alice", body: "don't agree to appeal" },
        { actor: "alice", body: "不要授权，也拒绝授权" },
        { actor: "alice", body: "不授权" },
        { actor: "alice", body: "> agree to appeal\n> 授权\nJust quoting the docs." },
        { actor: "alice", body: "```txt\nagree to appeal\n授权\n```\nPlease inspect only." },
      ]),
    ).toEqual({ approved: false });
  });
});

describe("evaluatePermissionDecision", () => {
  const basePermInput = {
    repoFullName: "acme/app",
    issueNumber: 42,
    isPullRequest: false,
    isForkPr: false,
    title: "Triage issue labels",
    issueBody: "Old description",
    actor: "alice",
    currentPermissions: {
      contents: "write" as const,
      pull_requests: "write" as const,
      issues: "read" as const,
      metadata: "read" as const,
    },
    requestedPermissions: {
      issues: "write" as const,
    },
    reason: "User asked pi-bot to add the bug label to issue #42.",
    turnMessages: [
      {
        actor: "alice",
        body: "Please add the bug label to this issue now.",
        createdAt: "2026-12-01T10:00:00Z",
      },
    ],
  };

  it("evaluates System One noul + choice and gates thresholds fail-closed to deny", async () => {
    const allowFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          model: "jev/system-one",
          answers: {
            has_clear_user_authorization: { type: "noul", noul: 0.93 },
            permission_decision: {
              type: "choice",
              choice: "allow",
              probabilities: { allow: 0.91, deny: 0.09 },
              confidence: 0.89,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const allowed = await evaluatePermissionDecision(basePermInput, {
      api: "system-one",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "jev/system-one",
      noulThreshold: 0.5,
      minConfidence: 0.6,
      minProbability: 0.7,
      fetchImpl: allowFetch,
    });
    expect(allowed).toEqual({
      decision: "allow",
      rawChoice: "allow",
      confidence: 0.89,
      probability: 0.91,
      noulProbability: 0.93,
      api: "system-one",
      model: "jev/system-one",
    });

    const lowConfFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          model: "jev/system-one",
          answers: {
            has_clear_user_authorization: { type: "noul", noul: 0.9 },
            permission_decision: {
              type: "choice",
              choice: "allow",
              probabilities: { allow: 0.8, deny: 0.2 },
              confidence: 0.4,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const deniedLowConf = await evaluatePermissionDecision(basePermInput, {
      api: "system-one",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "jev/system-one",
      minConfidence: 0.6,
      fetchImpl: lowConfFetch,
    });
    expect(deniedLowConf.decision).toBe("deny");
    expect(deniedLowConf.rawChoice).toBe("allow");
    expect(deniedLowConf.reason).toContain("decision_low_confidence");
  });

  it("supports OpenAI completions (with 400 json_object fallback) and responses APIs, failing closed on errors", async () => {
    let completionsCalls = 0;
    const completionsFetch: typeof fetch = async () => {
      completionsCalls += 1;
      if (completionsCalls === 1) {
        return new Response("no json_schema", { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '{"decision":"allow","reason":"User asked to label the issue"}',
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const resCompletions = await evaluatePermissionDecision(basePermInput, {
      api: "openai-completions",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "gpt-4o-mini",
      fetchImpl: completionsFetch,
    });
    expect(completionsCalls).toBe(2);
    expect(resCompletions).toEqual({
      decision: "allow",
      reason: "User asked to label the issue",
      api: "openai-completions",
      model: "gpt-4o-mini",
    });

    const responsesFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          output_text: '{"decision":"deny","reason":"No user approval for issues:write"}',
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const resResponses = await evaluatePermissionDecision(basePermInput, {
      api: "openai-responses",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "gpt-5-mini",
      fetchImpl: responsesFetch,
    });
    expect(resResponses).toEqual({
      decision: "deny",
      reason: "No user approval for issues:write",
      api: "openai-responses",
      model: "gpt-5-mini",
    });

    const errFetch: typeof fetch = async () => {
      throw new Error("Bearer sk-magpie-key-leak timeout");
    };
    const resErr = await evaluatePermissionDecision(basePermInput, {
      api: "openai-responses",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-test",
      model: "gpt-5-mini",
      fetchImpl: errFetch,
    });
    expect(resErr.decision).toBe("deny");
    expect(resErr.reason).not.toContain("sk-magpie-key-leak");
  });
});

describe("resolveRepoDecisionConfig", () => {
  const baseEnv = {
    decisionEnabled: true,
    decisionModel: "jev/system-one",
    decisionApi: undefined,
    decisionTimeoutMs: 15_000,
    magpieGatewayUrl: "http://magpie-gateway.flycast",
    magpieGatewayKey: "sk-magpie-key-env",
  };

  it("uses env gateway URL and token while ignoring legacy gateway fields in YAML", () => {
    const repoCfg = parseMagpieYaml(
      [
        "gateway:",
        "  url: http://legacy.invalid:3425",
        "  token: sk-legacy-token",
        "model: group/auto",
        "api: openai-completions",
      ].join("\n"),
    );

    const resolved = resolveRepoDecisionConfig(repoCfg, baseEnv);
    expect(resolved).toMatchObject({
      api: "system-one",
      gatewayUrl: "http://magpie-gateway.flycast",
      token: "sk-magpie-key-env",
      model: "jev/system-one",
    });
  });

  it("still honors explicit decision.url and decision.token overrides", () => {
    const repoCfg = parseMagpieYaml(
      [
        "model: group/auto",
        "decision:",
        "  api: openai-responses",
        "  model: gpt-5-mini",
        "  url: https://decision.example",
        "  token: sk-decision-override",
      ].join("\n"),
    );

    const resolved = resolveRepoDecisionConfig(repoCfg, baseEnv);
    expect(resolved).toMatchObject({
      api: "openai-responses",
      gatewayUrl: "https://decision.example",
      token: "sk-decision-override",
      model: "gpt-5-mini",
    });
  });
});
