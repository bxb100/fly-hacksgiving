import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAGPIE_GATEWAY_URL,
  DEFAULT_SYNC_INTERVAL_MINUTES,
  inferMagpieApi,
  parseMagpieYaml,
  resolveGatewayConfig,
  resolveGatewayToken,
  serializeMagpieYaml,
} from "../src/shared/magpie-config.js";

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

  it("round-trips full Renovate-style configuration with gateway token and sync state", () => {
    const serialized = serializeMagpieYaml({
      gateway: {
        url: "http://magpie-gateway.flycast",
        token: "sk-magpie-key-repo",
        api: "anthropic-messages",
      },
      model: "claude-sonnet-4-6",
      sync: {
        intervalMinutes: 5,
        libraryEtag: '"abc123"',
        instructionsActive: "default",
        skills: ["rust-check", "fly-deploy"],
        mcpToolsHash: "deadbeef",
      },
    });
    expect(serialized).not.toContain("checkpoint");

    const parsed = parseMagpieYaml(serialized);
    expect(parsed).toEqual({
      gateway: {
        url: "http://magpie-gateway.flycast",
        token: "sk-magpie-key-repo",
        api: "anthropic-messages",
      },
      model: "claude-sonnet-4-6",
      sync: {
        intervalMinutes: 5,
        libraryEtag: '"abc123"',
        instructionsActive: "default",
        skills: ["rust-check", "fly-deploy"],
        mcpToolsHash: "deadbeef",
      },
    });
  });

  it("rejects missing, invalid model, or non-positive sync.interval_minutes", () => {
    expect(() => parseMagpieYaml("")).toThrow(/YAML mapping/);
    expect(() => parseMagpieYaml("model: ''\n")).toThrow(/non-empty string/);
    expect(() => parseMagpieYaml("other: 123\n")).toThrow(/non-empty string/);
    expect(() =>
      parseMagpieYaml("model: claude-sonnet-4-6\nsync:\n  interval_minutes: 0\n"),
    ).toThrow(/positive number/);
  });
});

describe("resolveGatewayConfig & resolveGatewayToken", () => {
  it("defaults to Flycast private URL and infers anthropic-messages for Claude models", () => {
    expect(inferMagpieApi("claude-sonnet-4-6")).toBe("anthropic-messages");
    const resolved = resolveGatewayConfig(parseMagpieYaml("model: claude-sonnet-4-6\n"), {});
    expect(resolved.api).toBe("anthropic-messages");
    expect(resolved.baseUrl).toBe(DEFAULT_MAGPIE_GATEWAY_URL);
    expect(resolved.modelId).toBe("claude-sonnet-4-6");
  });

  it("prefers gateway settings and token from .github/magpie.yaml over env fallbacks", () => {
    const cfg = parseMagpieYaml(
      [
        "gateway:",
        "  url: http://magpie-gateway.internal:3425",
        "  token: sk-magpie-key-from-yaml",
        "model: gpt-4o",
      ].join("\n"),
    );
    const resolved = resolveGatewayConfig(cfg, {
      MAGPIE_GATEWAY_URL: "https://fallback.example",
    });
    expect(resolved.api).toBe("openai-completions");
    expect(resolved.baseUrl).toBe("http://magpie-gateway.internal:3425/v1");
    expect(
      resolveGatewayToken(cfg, { MAGPIE_GATEWAY_KEY: "sk-magpie-key-from-env" }),
    ).toBe("sk-magpie-key-from-yaml");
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
});
