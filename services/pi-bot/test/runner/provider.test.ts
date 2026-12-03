import { normalizeContext, type StreamOptions } from "@earendil-works/pi-ai";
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

  it("forwards options.sessionId as x-session-id across all supported APIs", async () => {
    async function captureHeaders(
      api: MagpieApiKind,
      baseUrl: string,
      options?: Partial<StreamOptions>,
    ): Promise<Headers> {
      let capturedHeaders = new Headers();
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const merged = new Headers(input instanceof Request ? input.headers : undefined);
        if (init?.headers) {
          new Headers(init.headers).forEach((val, key) => {
            merged.set(key, val);
          });
        }
        capturedHeaders = merged;
        return new Response(JSON.stringify({ error: { message: "mock-stop" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }) as NonNullable<StreamOptions["fetch"]>;

      const provider = createMagpieProvider(gatewayConfig(api, baseUrl), "gateway-key");
      const [model] = provider.getModels();
      const ctx = normalizeContext({
        systemPrompt: "You are helpful.",
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      });
      const stream = provider.streamSimple(model!, ctx, {
        apiKey: "gateway-key",
        sessionId: "sess-kv-affinity-123",
        fetch: mockFetch,
        maxRetries: 0,
        ...options,
      });
      await stream.result().catch(() => undefined);
      return capturedHeaders;
    }

    for (const [api, baseUrl] of [
      ["openai-completions", "http://magpie-gateway.flycast/v1"],
      ["openai-responses", "http://magpie-gateway.flycast/v1"],
      ["anthropic-messages", "http://magpie-gateway.flycast"],
      ["google-generative-ai", "http://magpie-gateway.flycast/v1beta"],
    ] as const) {
      const headers = await captureHeaders(api, baseUrl);
      expect(headers.get("x-session-id")).toBe("sess-kv-affinity-123");
    }

    // Opt-out when cacheRetention is "none" (e.g. compaction calls).
    const noCacheHeaders = await captureHeaders(
      "openai-completions",
      "http://magpie-gateway.flycast/v1",
      { cacheRetention: "none" },
    );
    expect(noCacheHeaders.get("x-session-id")).toBeNull();

    // Caller headers override injected x-session-id.
    const overridden = await captureHeaders(
      "google-generative-ai",
      "http://magpie-gateway.flycast/v1beta",
      { headers: { "x-session-id": "custom-override" } },
    );
    expect(overridden.get("x-session-id")).toBe("custom-override");
  });
});
