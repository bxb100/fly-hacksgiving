import type { Model, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";

import type { MagpieApiKind, ResolvedGatewayConfig } from "../shared/protocol.js";

const API_FACTORIES: Readonly<Record<MagpieApiKind, () => ProviderStreams>> = {
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
};

function attachSessionIdHeader<TOptions extends StreamOptions | undefined>(
  options: TOptions,
): TOptions {
  const sessionId = options?.sessionId?.trim();
  if (!sessionId || options?.cacheRetention === "none") {
    return options;
  }
  return {
    ...options,
    headers: {
      "x-session-id": sessionId,
      ...options?.headers,
    },
  } as TOptions;
}

function withSessionIdHeader(base: ProviderStreams): ProviderStreams {
  return {
    ...base,
    stream: (model, context, options) =>
      base.stream(model, context, attachSessionIdHeader(options)),
    streamSimple: (model, context, options) =>
      base.streamSimple(model, context, attachSessionIdHeader(options)),
  };
}

/**
 * Create a `pi-ai` provider wired to `magpie-gateway`.
 * The gateway key is resolved in-memory and never written to Sprite disk files.
 */
export function createMagpieProvider(
  config: ResolvedGatewayConfig,
  apiKey: string,
): Provider<MagpieApiKind> {
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error("MAGPIE_GATEWAY_KEY is required to call magpie-gateway");
  }

  const trimmedKey = apiKey.trim();
  const model: Model<MagpieApiKind> = {
    id: config.modelId,
    name: config.modelId,
    api: config.api,
    provider: config.providerId,
    baseUrl: config.baseUrl,
    reasoning: config.reasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
  };

  return createProvider<MagpieApiKind>({
    id: config.providerId,
    name: "Magpie Gateway",
    baseUrl: config.baseUrl,
    auth: {
      apiKey: {
        name: "Magpie Gateway Key",
        resolve: async ({ credential }) => {
          const effectiveKey = credential?.key ?? trimmedKey;
          return {
            auth: {
              apiKey: effectiveKey,
              // Anthropic (`x-api-key`) and Gemini (`x-goog-api-key`) clients convey the
              // key natively; OpenAI-compatible protocols need the Bearer header.
              ...(config.api === "anthropic-messages" || config.api === "google-generative-ai"
                ? {}
                : { headers: { Authorization: `Bearer ${effectiveKey}` } }),
            },
            source: "MAGPIE_GATEWAY_KEY",
          };
        },
      },
    },
    models: [model],
    api: {
      [config.api]: withSessionIdHeader(API_FACTORIES[config.api]()),
    },
  });
}
