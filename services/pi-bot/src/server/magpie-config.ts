import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import type { MagpieApiKind, ResolvedGatewayConfig } from "../shared/protocol.js";

export type { MagpieApiKind, ResolvedGatewayConfig };

export type InFlightMode = "rerun" | "steer";

export type DecisionApiKind =
  | "system-one"
  | "openai-completions"
  | "openai-responses";

export interface MagpieSteerRules {
  readonly explicitTriggerOnly?: boolean;
  readonly sameActorOnly?: boolean;
  readonly maxSteersPerTurn?: number;
}

export interface MagpieDecisionSection {
  readonly enabled?: boolean;
  readonly api?: DecisionApiKind;
  readonly model?: string;
  readonly url?: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly minConfidence?: number;
  readonly minProbability?: number;
  readonly noulThreshold?: number;
}

export interface MagpieReplySection {
  readonly debounceMs?: number;
  readonly inFlightMode?: InFlightMode;
  readonly steerRules?: MagpieSteerRules;
}

export interface MagpieGatewaySection {
  readonly url?: string;
  readonly token?: string;
  readonly api?: MagpieApiKind;
}

export interface MagpieSyncSection {
  readonly intervalMinutes: number;
  readonly libraryEtag?: string;
  readonly instructionsActive?: string;
  readonly skills?: readonly string[];
  readonly mcpToolsHash?: string;
}

/**
 * Repository configuration stored in `.github/magpie.yaml`.
 * Managed via Renovate-style Onboarding and Sync PRs (never holds Fly Sprite checkpoint IDs).
 */
export interface MagpieRepoConfig {
  readonly gateway?: MagpieGatewaySection;
  readonly model: string;
  readonly allowUsers?: readonly string[];
  readonly decision?: MagpieDecisionSection;
  readonly reply?: MagpieReplySection;
  readonly sync: MagpieSyncSection;
}

export const DEFAULT_SYNC_INTERVAL_MINUTES = 3;
export const DEFAULT_MAGPIE_GATEWAY_URL = "http://magpie-gateway.flycast";
export const DEFAULT_DEBOUNCE_MS = 2500;
export const DEFAULT_MAX_STEERS_PER_TURN = 3;
export const DEFAULT_DECISION_TIMEOUT_MS = 15_000;
export const DEFAULT_DECISION_NOUL_THRESHOLD = 0.5;

/** Repository-relative path of the Magpie repository configuration file. */
export const MAGPIE_CONFIG_PATH = ".github/magpie.yaml";

const VALID_APIS = new Set<MagpieApiKind>([
  "anthropic-messages",
  "google-generative-ai",
  "openai-completions",
  "openai-responses",
]);

const VALID_IN_FLIGHT_MODES = new Set<InFlightMode>(["rerun", "steer"]);

const VALID_DECISION_APIS = new Set<DecisionApiKind>([
  "system-one",
  "openai-completions",
  "openai-responses",
]);

function parseUnitInterval(value: unknown, fieldPath: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${MAGPIE_CONFIG_PATH} \`${fieldPath}\` must be between 0 and 1`);
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse `.github/magpie.yaml` from a repository.
 * Backward compatible with minimal `model: <name>`, while supporting `gateway` and `sync`.
 */
export function parseMagpieYaml(raw: string): MagpieRepoConfig {
  const parsed: unknown = parseYaml(raw);
  if (!isPlainRecord(parsed)) {
    throw new Error(`${MAGPIE_CONFIG_PATH} must be a YAML mapping with a \`model\` field`);
  }

  const rawModel = parsed.model ?? parsed.model_name;
  if (typeof rawModel !== "string" || rawModel.trim().length === 0) {
    throw new Error(`${MAGPIE_CONFIG_PATH} must define a non-empty string \`model\` field`);
  }

  let gateway: MagpieGatewaySection | undefined;
  if (parsed.gateway !== undefined) {
    if (!isPlainRecord(parsed.gateway)) {
      throw new Error(`${MAGPIE_CONFIG_PATH} \`gateway\` must be a mapping`);
    }
    const url =
      typeof parsed.gateway.url === "string" && parsed.gateway.url.trim().length > 0
        ? parsed.gateway.url.trim()
        : undefined;
    const token =
      typeof parsed.gateway.token === "string" && parsed.gateway.token.trim().length > 0
        ? parsed.gateway.token.trim()
        : undefined;
    let api: MagpieApiKind | undefined;
    if (parsed.gateway.api !== undefined) {
      if (
        typeof parsed.gateway.api !== "string" ||
        !VALID_APIS.has(parsed.gateway.api.trim() as MagpieApiKind)
      ) {
        throw new Error(
          `${MAGPIE_CONFIG_PATH} gateway.api must be one of: ${Array.from(VALID_APIS).join(", ")}`,
        );
      }
      api = parsed.gateway.api.trim() as MagpieApiKind;
    }
    if (url || token || api) {
      gateway = {
        ...(url ? { url } : {}),
        ...(token ? { token } : {}),
        ...(api ? { api } : {}),
      };
    }
  }

  let intervalMinutes = DEFAULT_SYNC_INTERVAL_MINUTES;
  let libraryEtag: string | undefined;
  let instructionsActive: string | undefined;
  let skills: string[] | undefined;
  let mcpToolsHash: string | undefined;

  if (parsed.sync !== undefined) {
    if (!isPlainRecord(parsed.sync)) {
      throw new Error(`${MAGPIE_CONFIG_PATH} \`sync\` must be a mapping`);
    }
    if (parsed.sync.interval_minutes !== undefined) {
      const val = parsed.sync.interval_minutes;
      if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
        throw new Error(`${MAGPIE_CONFIG_PATH} \`sync.interval_minutes\` must be a positive number`);
      }
      intervalMinutes = Math.round(val);
    }
    if (typeof parsed.sync.library_etag === "string" && parsed.sync.library_etag.trim().length > 0) {
      libraryEtag = parsed.sync.library_etag.trim();
    }
    if (
      typeof parsed.sync.instructions_active === "string" &&
      parsed.sync.instructions_active.trim().length > 0
    ) {
      instructionsActive = parsed.sync.instructions_active.trim();
    }
    if (Array.isArray(parsed.sync.skills)) {
      skills = parsed.sync.skills
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim());
    }
    if (typeof parsed.sync.mcp_tools_hash === "string" && parsed.sync.mcp_tools_hash.trim().length > 0) {
      mcpToolsHash = parsed.sync.mcp_tools_hash.trim();
    }
  }

  const sync: MagpieSyncSection = {
    intervalMinutes,
    ...(libraryEtag ? { libraryEtag } : {}),
    ...(instructionsActive ? { instructionsActive } : {}),
    ...(skills ? { skills } : {}),
    ...(mcpToolsHash ? { mcpToolsHash } : {}),
  };

  let allowUsers: string[] | undefined;
  if (parsed.allow_users !== undefined) {
    if (!Array.isArray(parsed.allow_users)) {
      throw new Error(`${MAGPIE_CONFIG_PATH} \`allow_users\` must be an array of GitHub logins or numeric IDs`);
    }
    const normalized: string[] = [];
    for (const entry of parsed.allow_users) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        normalized.push(entry.trim());
      } else if (typeof entry === "number" && Number.isInteger(entry) && entry > 0) {
        normalized.push(String(entry));
      } else {
        throw new Error(
          `${MAGPIE_CONFIG_PATH} \`allow_users\` entries must be non-empty strings or positive integers`,
        );
      }
    }
    allowUsers = normalized;
  }

  let decision: MagpieDecisionSection | undefined;
  if (parsed.decision !== undefined) {
    if (!isPlainRecord(parsed.decision)) {
      throw new Error(`${MAGPIE_CONFIG_PATH} \`decision\` must be a mapping`);
    }
    const dec = parsed.decision;
    let enabled: boolean | undefined;
    if (dec.enabled !== undefined) {
      if (typeof dec.enabled !== "boolean") {
        throw new Error(`${MAGPIE_CONFIG_PATH} \`decision.enabled\` must be a boolean`);
      }
      enabled = dec.enabled;
    }
    let api: DecisionApiKind | undefined;
    if (dec.api !== undefined) {
      if (typeof dec.api !== "string" || !VALID_DECISION_APIS.has(dec.api.trim() as DecisionApiKind)) {
        throw new Error(
          `${MAGPIE_CONFIG_PATH} \`decision.api\` must be one of: ${Array.from(VALID_DECISION_APIS).join(", ")}`,
        );
      }
      api = dec.api.trim() as DecisionApiKind;
    }
    const model =
      typeof dec.model === "string" && dec.model.trim().length > 0 ? dec.model.trim() : undefined;
    const url =
      typeof dec.url === "string" && dec.url.trim().length > 0 ? dec.url.trim() : undefined;
    const token =
      typeof dec.token === "string" && dec.token.trim().length > 0 ? dec.token.trim() : undefined;
    let timeoutMs: number | undefined;
    if (dec.timeout_ms !== undefined) {
      if (typeof dec.timeout_ms !== "number" || !Number.isFinite(dec.timeout_ms) || dec.timeout_ms <= 0) {
        throw new Error(`${MAGPIE_CONFIG_PATH} \`decision.timeout_ms\` must be a positive number`);
      }
      timeoutMs = Math.round(dec.timeout_ms);
    }
    const minConfidence = parseUnitInterval(dec.min_confidence, "decision.min_confidence");
    const minProbability = parseUnitInterval(dec.min_probability, "decision.min_probability");
    const noulThreshold = parseUnitInterval(dec.noul_threshold, "decision.noul_threshold");

    if (
      (api === "openai-completions" || api === "openai-responses") &&
      (minConfidence !== undefined ||
        minProbability !== undefined ||
        noulThreshold !== undefined)
    ) {
      throw new Error(
        `${MAGPIE_CONFIG_PATH} \`decision.min_confidence\`, \`min_probability\`, and \`noul_threshold\` only apply to \`api: system-one\``,
      );
    }

    if (
      enabled !== undefined ||
      api !== undefined ||
      model !== undefined ||
      url !== undefined ||
      token !== undefined ||
      timeoutMs !== undefined ||
      minConfidence !== undefined ||
      minProbability !== undefined ||
      noulThreshold !== undefined
    ) {
      decision = {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(api !== undefined ? { api } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(token !== undefined ? { token } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(minConfidence !== undefined ? { minConfidence } : {}),
        ...(minProbability !== undefined ? { minProbability } : {}),
        ...(noulThreshold !== undefined ? { noulThreshold } : {}),
      };
    }
  }

  let reply: MagpieReplySection | undefined;
  if (parsed.reply !== undefined) {
    if (!isPlainRecord(parsed.reply)) {
      throw new Error(`${MAGPIE_CONFIG_PATH} \`reply\` must be a mapping`);
    }
    if (parsed.reply.triage !== undefined) {
      throw new Error(
        `${MAGPIE_CONFIG_PATH} \`reply.triage\` is no longer supported; move it to top-level \`decision\``,
      );
    }

    let debounceMs: number | undefined;
    if (parsed.reply.debounce_ms !== undefined) {
      const val = parsed.reply.debounce_ms;
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
        throw new Error(`${MAGPIE_CONFIG_PATH} \`reply.debounce_ms\` must be a non-negative number`);
      }
      debounceMs = Math.round(val);
    }

    let inFlightMode: InFlightMode | undefined;
    if (parsed.reply.in_flight_mode !== undefined) {
      if (
        typeof parsed.reply.in_flight_mode !== "string" ||
        !VALID_IN_FLIGHT_MODES.has(parsed.reply.in_flight_mode.trim() as InFlightMode)
      ) {
        throw new Error(
          `${MAGPIE_CONFIG_PATH} \`reply.in_flight_mode\` must be one of: ${Array.from(VALID_IN_FLIGHT_MODES).join(", ")}`,
        );
      }
      inFlightMode = parsed.reply.in_flight_mode.trim() as InFlightMode;
    }

    let steerRules: MagpieSteerRules | undefined;
    if (parsed.reply.steer_rules !== undefined) {
      if (!isPlainRecord(parsed.reply.steer_rules)) {
        throw new Error(`${MAGPIE_CONFIG_PATH} \`reply.steer_rules\` must be a mapping`);
      }
      const sr = parsed.reply.steer_rules;
      let explicitTriggerOnly: boolean | undefined;
      if (sr.explicit_trigger_only !== undefined) {
        if (typeof sr.explicit_trigger_only !== "boolean") {
          throw new Error(`${MAGPIE_CONFIG_PATH} \`reply.steer_rules.explicit_trigger_only\` must be a boolean`);
        }
        explicitTriggerOnly = sr.explicit_trigger_only;
      }
      let sameActorOnly: boolean | undefined;
      if (sr.same_actor_only !== undefined) {
        if (typeof sr.same_actor_only !== "boolean") {
          throw new Error(`${MAGPIE_CONFIG_PATH} \`reply.steer_rules.same_actor_only\` must be a boolean`);
        }
        sameActorOnly = sr.same_actor_only;
      }
      let maxSteersPerTurn: number | undefined;
      if (sr.max_steers_per_turn !== undefined) {
        if (typeof sr.max_steers_per_turn !== "number" || !Number.isFinite(sr.max_steers_per_turn) || sr.max_steers_per_turn <= 0) {
          throw new Error(`${MAGPIE_CONFIG_PATH} \`reply.steer_rules.max_steers_per_turn\` must be a positive number`);
        }
        maxSteersPerTurn = Math.round(sr.max_steers_per_turn);
      }
      if (
        explicitTriggerOnly !== undefined ||
        sameActorOnly !== undefined ||
        maxSteersPerTurn !== undefined
      ) {
        steerRules = {
          ...(explicitTriggerOnly !== undefined ? { explicitTriggerOnly } : {}),
          ...(sameActorOnly !== undefined ? { sameActorOnly } : {}),
          ...(maxSteersPerTurn !== undefined ? { maxSteersPerTurn } : {}),
        };
      }
    }

    if (
      debounceMs !== undefined ||
      inFlightMode !== undefined ||
      steerRules !== undefined
    ) {
      reply = {
        ...(debounceMs !== undefined ? { debounceMs } : {}),
        ...(inFlightMode !== undefined ? { inFlightMode } : {}),
        ...(steerRules !== undefined ? { steerRules } : {}),
      };
    }
  }

  return {
    ...(gateway ? { gateway } : {}),
    model: rawModel.trim(),
    ...(allowUsers !== undefined ? { allowUsers } : {}),
    ...(decision !== undefined ? { decision } : {}),
    ...(reply !== undefined ? { reply } : {}),
    sync,
  };
}

/**
 * Serialize `.github/magpie.yaml` deterministically for Onboarding and Sync PRs.
 */
export function serializeMagpieYaml(config: MagpieRepoConfig): string {
  const doc: Record<string, unknown> = {};

  if (config.gateway && (config.gateway.url || config.gateway.token || config.gateway.api)) {
    const gw: Record<string, string> = {};
    if (config.gateway.url) gw.url = config.gateway.url;
    if (config.gateway.token) gw.token = config.gateway.token;
    if (config.gateway.api) gw.api = config.gateway.api;
    doc.gateway = gw;
  }

  doc.model = config.model;

  if (config.allowUsers !== undefined) {
    doc.allow_users = [...config.allowUsers];
  }

  if (config.decision) {
    const decObj: Record<string, unknown> = {};
    if (config.decision.enabled !== undefined) decObj.enabled = config.decision.enabled;
    if (config.decision.api !== undefined) decObj.api = config.decision.api;
    if (config.decision.model !== undefined) decObj.model = config.decision.model;
    if (config.decision.url !== undefined) decObj.url = config.decision.url;
    if (config.decision.token !== undefined) decObj.token = config.decision.token;
    if (config.decision.timeoutMs !== undefined) decObj.timeout_ms = config.decision.timeoutMs;
    if (config.decision.minConfidence !== undefined) {
      decObj.min_confidence = config.decision.minConfidence;
    }
    if (config.decision.minProbability !== undefined) {
      decObj.min_probability = config.decision.minProbability;
    }
    if (config.decision.noulThreshold !== undefined) {
      decObj.noul_threshold = config.decision.noulThreshold;
    }
    if (Object.keys(decObj).length > 0) {
      doc.decision = decObj;
    }
  }

  if (config.reply) {
    const replyObj: Record<string, unknown> = {};
    if (config.reply.debounceMs !== undefined) replyObj.debounce_ms = config.reply.debounceMs;
    if (config.reply.inFlightMode !== undefined) replyObj.in_flight_mode = config.reply.inFlightMode;
    if (config.reply.steerRules) {
      const srObj: Record<string, unknown> = {};
      if (config.reply.steerRules.explicitTriggerOnly !== undefined) {
        srObj.explicit_trigger_only = config.reply.steerRules.explicitTriggerOnly;
      }
      if (config.reply.steerRules.sameActorOnly !== undefined) {
        srObj.same_actor_only = config.reply.steerRules.sameActorOnly;
      }
      if (config.reply.steerRules.maxSteersPerTurn !== undefined) {
        srObj.max_steers_per_turn = config.reply.steerRules.maxSteersPerTurn;
      }
      if (Object.keys(srObj).length > 0) {
        replyObj.steer_rules = srObj;
      }
    }
    if (Object.keys(replyObj).length > 0) {
      doc.reply = replyObj;
    }
  }

  const syncObj: Record<string, unknown> = {
    interval_minutes: config.sync.intervalMinutes,
  };
  if (config.sync.libraryEtag) syncObj.library_etag = config.sync.libraryEtag;
  if (config.sync.instructionsActive) syncObj.instructions_active = config.sync.instructionsActive;
  if (config.sync.skills) syncObj.skills = [...config.sync.skills];
  if (config.sync.mcpToolsHash) syncObj.mcp_tools_hash = config.sync.mcpToolsHash;
  doc.sync = syncObj;

  return stringifyYaml(doc);
}

/** Infer the wire protocol from a model identifier when no explicit API override is set. */
export function inferMagpieApi(modelId: string): MagpieApiKind {
  const normalized = modelId.trim().toLowerCase();
  if (normalized.startsWith("claude") || normalized.includes("/claude")) {
    return "anthropic-messages";
  }
  if (normalized.startsWith("gemini") || normalized.includes("/gemini")) {
    return "google-generative-ai";
  }
  return "openai-completions";
}

/** Infer the decision model wire protocol from a model identifier. */
export function inferDecisionApi(modelId: string): DecisionApiKind {
  const normalized = modelId.trim().toLowerCase();
  if (
    normalized.startsWith("jev") ||
    normalized.includes("/jev") ||
    normalized.includes("system-one") ||
    normalized.includes("systemone")
  ) {
    return "system-one";
  }
  return "openai-completions";
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  return fallback;
}

export function normalizeGatewayRootUrl(rawUrl: string): string {
  const stripped = rawUrl.trim().replace(/\/+$/, "");
  return stripped.endsWith("/v1") ? stripped.slice(0, -3) : stripped;
}

export function resolveGatewayToken(
  repoConfig: MagpieRepoConfig,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return repoConfig.gateway?.token?.trim() || env.MAGPIE_GATEWAY_KEY?.trim() || undefined;
}

/**
 * Resolve the gateway URL, wire protocol, and model parameters for `magpie-gateway`.
 */
export function resolveGatewayConfig(
  repoConfig: MagpieRepoConfig,
  env: Record<string, string | undefined> = process.env,
): ResolvedGatewayConfig {
  const rawGatewayUrl =
    repoConfig.gateway?.url ?? env.MAGPIE_GATEWAY_URL ?? DEFAULT_MAGPIE_GATEWAY_URL;
  const rootUrl = normalizeGatewayRootUrl(rawGatewayUrl);

  const explicitApi = repoConfig.gateway?.api ?? env.MAGPIE_GATEWAY_API?.trim();
  let api: MagpieApiKind;
  if (explicitApi) {
    if (!VALID_APIS.has(explicitApi as MagpieApiKind)) {
      throw new Error(
        `Unsupported MAGPIE_GATEWAY_API "${explicitApi}" (expected one of: ${Array.from(VALID_APIS).join(", ")})`,
      );
    }
    api = explicitApi as MagpieApiKind;
  } else {
    api = inferMagpieApi(repoConfig.model);
  }

  // `anthropic-messages` targets the gateway root (`/v1/messages`), OpenAI-compatible
  // protocols target `/v1`, and the Gemini protocol targets `/v1beta` because `pi-ai`
  // treats the model base URL as version-inclusive (it stops appending an API version).
  const baseUrl =
    api === "anthropic-messages"
      ? rootUrl
      : api === "google-generative-ai"
        ? `${rootUrl}/v1beta`
        : `${rootUrl}/v1`;

  return {
    providerId: "magpie-gateway",
    modelId: repoConfig.model,
    api,
    baseUrl,
    contextWindow: parsePositiveInt(env.MAGPIE_MODEL_CONTEXT_WINDOW, 200_000),
    maxTokens: parsePositiveInt(env.MAGPIE_MODEL_MAX_TOKENS, 16_384),
    reasoning: parseBoolean(env.MAGPIE_MODEL_REASONING, true),
  };
}
