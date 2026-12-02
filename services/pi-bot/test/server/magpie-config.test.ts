import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAGPIE_API,
  DEFAULT_MAGPIE_GATEWAY_URL,
  DEFAULT_SYNC_INTERVAL_MINUTES,
  inferDecisionApi,
  inferMagpieApi,
  parseMagpieYaml,
  resolveGatewayConfig,
  serializeMagpieYaml,
} from "../../src/server/magpie-config.js";

describe("parseMagpieYaml & serializeMagpieYaml", () => {
  it("parses minimal model configuration with default 3-minute sync interval", () => {
    const cfg = parseMagpieYaml("model: claude-sonnet-4-6\n");
    expect(cfg).toEqual({
      model: "claude-sonnet-4-6",
      sync: { intervalMinutes: DEFAULT_SYNC_INTERVAL_MINUTES },
    });
  });

  it("accepts model_name as an alias", () => {
    const cfg = parseMagpieYaml("model_name: gpt-5.2\n");
    expect(cfg.model).toBe("gpt-5.2");
  });

  it("round-trips full Renovate-style configuration with top-level api and sync state", () => {
    const serialized = serializeMagpieYaml({
      model: "claude-sonnet-4-6",
      api: "anthropic-messages",
      sync: {
        intervalMinutes: 5,
        libraryEtag: '"abc123"',
        instructionsActive: "default",
        skills: ["rust-check", "fly-deploy"],
        mcpToolsHash: "deadbeef",
      },
    });
    expect(serialized).not.toContain("checkpoint");
    expect(serialized).not.toContain("gateway:");
    expect(serialized).toContain("model: claude-sonnet-4-6\napi: anthropic-messages\n");

    const parsed = parseMagpieYaml(serialized);
    expect(parsed).toEqual({
      model: "claude-sonnet-4-6",
      api: "anthropic-messages",
      sync: {
        intervalMinutes: 5,
        libraryEtag: '"abc123"',
        instructionsActive: "default",
        skills: ["rust-check", "fly-deploy"],
        mcpToolsHash: "deadbeef",
      },
    });
  });

  it("ignores legacy gateway blocks without throwing and reads top-level api", () => {
    const parsed = parseMagpieYaml(
      [
        "gateway:",
        "  url: http://legacy.invalid:3425",
        "  token: sk-legacy-token",
        "  api: anthropic-messages",
        "model: group/auto",
        "api: openai-completions",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      model: "group/auto",
      api: "openai-completions",
      sync: { intervalMinutes: DEFAULT_SYNC_INTERVAL_MINUTES },
    });

    const resolved = resolveGatewayConfig(parsed, {
      MAGPIE_GATEWAY_URL: "http://magpie-gateway.flycast",
    });
    expect(resolved.baseUrl).toBe("http://magpie-gateway.flycast/v1");
    expect(resolved.api).toBe("openai-completions");
  });

  it("rejects missing, invalid model, or non-positive sync.interval_minutes", () => {
    expect(() => parseMagpieYaml("")).toThrow(/YAML mapping/);
    expect(() => parseMagpieYaml("model: ''\n")).toThrow(/non-empty string/);
    expect(() => parseMagpieYaml("other: 123\n")).toThrow(/non-empty string/);
    expect(() =>
      parseMagpieYaml("model: claude-sonnet-4-6\nsync:\n  interval_minutes: 0\n"),
    ).toThrow(/positive number/);
  });

  it("parses and round-trips allow_users, root decision, and reply debounce/steer settings", () => {
    const raw = [
      "model: claude-sonnet-4-6",
      "allow_users:",
      "  - Alice",
      "  - 123456",
      "decision:",
      "  enabled: true",
      "  api: system-one",
      "  model: jev/system-one",
      "  timeout_ms: 8000",
      "  min_confidence: 0.6",
      "  min_probability: 0.7",
      "  noul_threshold: 0.55",
      "reply:",
      "  debounce_ms: 2500",
      "  in_flight_mode: steer",
      "  steer_rules:",
      "    explicit_trigger_only: true",
      "    same_actor_only: false",
      "    max_steers_per_turn: 4",
    ].join("\n");

    const parsed = parseMagpieYaml(raw);
    expect(parsed.allowUsers).toEqual(["Alice", "123456"]);
    expect(parsed.decision).toEqual({
      enabled: true,
      api: "system-one",
      model: "jev/system-one",
      timeoutMs: 8000,
      minConfidence: 0.6,
      minProbability: 0.7,
      noulThreshold: 0.55,
    });
    expect(parsed.reply).toEqual({
      debounceMs: 2500,
      inFlightMode: "steer",
      steerRules: {
        explicitTriggerOnly: true,
        sameActorOnly: false,
        maxSteersPerTurn: 4,
      },
    });

    const roundTripped = parseMagpieYaml(serializeMagpieYaml(parsed));
    expect(roundTripped).toEqual(parsed);

    const openaiCfg = parseMagpieYaml(
      [
        "model: claude-sonnet-4-6",
        "decision:",
        "  api: openai-responses",
        "  model: gpt-5-mini",
      ].join("\n"),
    );
    expect(openaiCfg.decision).toEqual({
      api: "openai-responses",
      model: "gpt-5-mini",
    });
  });

  it("validates allow_users, decision, reply fields strictly, and rejects legacy reply.triage", () => {
    expect(() =>
      parseMagpieYaml("model: claude-sonnet-4-6\nallow_users: alice\n"),
    ).toThrow(/allow_users/);
    expect(() =>
      parseMagpieYaml("model: claude-sonnet-4-6\nreply:\n  in_flight_mode: invalid\n"),
    ).toThrow(/in_flight_mode/);
    expect(() =>
      parseMagpieYaml("model: claude-sonnet-4-6\nreply:\n  debounce_ms: -1\n"),
    ).toThrow(/debounce_ms/);
    expect(() =>
      parseMagpieYaml("model: claude-sonnet-4-6\nreply:\n  triage:\n    enabled: true\n"),
    ).toThrow(/reply\.triage.*no longer supported/);
    expect(() =>
      parseMagpieYaml("model: claude-sonnet-4-6\ndecision:\n  min_confidence: 1.5\n"),
    ).toThrow(/min_confidence/);
    expect(() =>
      parseMagpieYaml(
        "model: claude-sonnet-4-6\ndecision:\n  api: openai-completions\n  model: gpt-4o-mini\n  noul_threshold: 0.5\n",
      ),
    ).toThrow(/only apply to `api: system-one`/);
  });

  it("infers system-one vs openai-completions decision protocol from model name", () => {
    expect(inferDecisionApi("jev/system-one")).toBe("system-one");
    expect(inferDecisionApi("jev-latest")).toBe("system-one");
    expect(inferDecisionApi("typesafe/system-one")).toBe("system-one");
    expect(inferDecisionApi("gpt-4o-mini")).toBe("openai-completions");
  });
});

describe("resolveGatewayConfig", () => {
  it("defaults to Flycast private URL and infers anthropic-messages for Claude models", () => {
    expect(DEFAULT_MAGPIE_API).toBe("openai-completions");
    expect(inferMagpieApi("claude-sonnet-4-6")).toBe("anthropic-messages");
    expect(inferMagpieApi("group/auto")).toBe("openai-completions");
    const resolved = resolveGatewayConfig(parseMagpieYaml("model: claude-sonnet-4-6\n"), {});
    expect(resolved.api).toBe("anthropic-messages");
    expect(resolved.baseUrl).toBe(DEFAULT_MAGPIE_GATEWAY_URL);
    expect(resolved.modelId).toBe("claude-sonnet-4-6");
  });

  it("uses MAGPIE_GATEWAY_URL from env and ignores legacy gateway.url in YAML", () => {
    const cfg = parseMagpieYaml(
      [
        "gateway:",
        "  url: http://magpie-gateway.internal:3425",
        "  token: sk-magpie-key-from-yaml",
        "model: gpt-4o",
      ].join("\n"),
    );
    const resolved = resolveGatewayConfig(cfg, {
      MAGPIE_GATEWAY_URL: "https://env-gateway.example",
    });
    expect(resolved.api).toBe("openai-completions");
    expect(resolved.baseUrl).toBe("https://env-gateway.example/v1");
  });

  it("respects explicit MAGPIE_GATEWAY_API override and strips duplicate /v1", () => {
    const resolved = resolveGatewayConfig(
      parseMagpieYaml("model: claude-sonnet-4-6\n"),
      {
        MAGPIE_GATEWAY_URL: "https://magpie-gateway.fly.dev/v1",
        MAGPIE_GATEWAY_API: "openai-responses",
        MAGPIE_MODEL_CONTEXT_WINDOW: "128000",
        MAGPIE_MODEL_MAX_TOKENS: "8192",
        MAGPIE_MODEL_REASONING: "false",
      },
    );
    expect(resolved.api).toBe("openai-responses");
    expect(resolved.baseUrl).toBe("https://magpie-gateway.fly.dev/v1");
    expect(resolved.contextWindow).toBe(128000);
    expect(resolved.maxTokens).toBe(8192);
    expect(resolved.reasoning).toBe(false);
  });

  it("infers google-generative-ai for Gemini models and targets the /v1beta base URL", () => {
    expect(inferMagpieApi("gemini-3.1-pro-preview")).toBe("google-generative-ai");
    expect(inferMagpieApi("google/gemini-3.1-pro-preview")).toBe("google-generative-ai");
    expect(inferMagpieApi("gpt-5.2")).toBe("openai-completions");
    expect(inferMagpieApi("anthropic/claude-opus-4-6")).toBe("anthropic-messages");

    const inferred = resolveGatewayConfig(parseMagpieYaml("model: gemini-3.1-pro-preview\n"), {});
    expect(inferred.api).toBe("google-generative-ai");
    expect(inferred.baseUrl).toBe(`${DEFAULT_MAGPIE_GATEWAY_URL}/v1beta`);
  });

  it("lets top-level api explicitly pin the wire protocol regardless of model name and env", () => {
    const explicit = resolveGatewayConfig(
      parseMagpieYaml(
        [
          "model: claude-sonnet-4-6",
          "api: google-generative-ai",
        ].join("\n"),
      ),
      { MAGPIE_GATEWAY_API: "openai-completions" },
    );
    expect(explicit.api).toBe("google-generative-ai");
    expect(explicit.baseUrl).toBe(`${DEFAULT_MAGPIE_GATEWAY_URL}/v1beta`);

    expect(() =>
      parseMagpieYaml("model: claude-sonnet-4-6\napi: gemini\n"),
    ).toThrow(/`api` must be one of/);
  });
});
