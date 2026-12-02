import { describe, expect, it } from "vitest";

import { createMagpieProvider } from "../../src/runner/provider.js";
import type { MagpieApiKind, ResolvedGatewayConfig } from "../../src/shared/protocol.js";

function gatewayConfig(api: MagpieApiKind, baseUrl: string): ResolvedGatewayConfig {
  return {
    providerId: "magpie-gateway",
    modelId: "test-model",
    api,
    baseUrl,
    contextWindow: 200_000,
    maxTokens: 16_384,
    reasoning: true,
  };
}

describe("createMagpieProvider", () => {
  it("registers the requested wire protocol and model base URL", () => {
    for (const [api, baseUrl] of [
      ["anthropic-messages", "http://magpie-gateway.flycast"],
      ["google-generative-ai", "http://magpie-gateway.flycast/v1beta"],
      ["openai-completions", "http://magpie-gateway.flycast/v1"],
      ["openai-responses", "http://magpie-gateway.flycast/v1"],
    ] as const) {
      const provider = createMagpieProvider(gatewayConfig(api, baseUrl), "gateway-key");
      const [model] = provider.getModels();
      expect(model.api).toBe(api);
      expect(model.baseUrl).toBe(baseUrl);
      expect(model.id).toBe("test-model");
    }
  });

  it("keeps gateway-key auth header-less for anthropic/gemini and Bearer for openai-compatible", async () => {
    const resolve = async (api: MagpieApiKind, baseUrl: string) => {
      const provider = createMagpieProvider(gatewayConfig(api, baseUrl), "gateway-key");
      const result = await provider.auth.apiKey.resolve({
        ctx: {},
        signal: new AbortController().signal,
      });
      return result?.auth;
    };

    expect(await resolve("google-generative-ai", "http://magpie-gateway.flycast/v1beta")).toEqual({
      apiKey: "gateway-key",
    });
    expect(await resolve("anthropic-messages", "http://magpie-gateway.flycast")).toEqual({
      apiKey: "gateway-key",
    });
    expect(
      await resolve("openai-completions", "http://magpie-gateway.flycast/v1"),
    ).toEqual({
      apiKey: "gateway-key",
      headers: { Authorization: "Bearer gateway-key" },
    });
    expect(await resolve("openai-responses", "http://magpie-gateway.flycast/v1")).toEqual({
      apiKey: "gateway-key",
      headers: { Authorization: "Bearer gateway-key" },
    });
  });

  it("rejects empty gateway keys", () => {
    expect(() =>
      createMagpieProvider(
        gatewayConfig("google-generative-ai", "http://magpie-gateway.flycast/v1beta"),
        "   ",
      ),
    ).toThrow(/MAGPIE_GATEWAY_KEY/);
  });
});
