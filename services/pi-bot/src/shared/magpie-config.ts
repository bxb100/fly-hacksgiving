import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export type MagpieApiKind =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses";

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
  readonly sync: MagpieSyncSection;
}

/** Resolved Magpie Gateway endpoint and model metadata for a run. */
export interface ResolvedGatewayConfig {
  readonly providerId: string;
  readonly modelId: string;
  readonly api: MagpieApiKind;
  readonly baseUrl: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly reasoning: boolean;
}

export const DEFAULT_SYNC_INTERVAL_MINUTES = 3;
export const DEFAULT_MAGPIE_GATEWAY_URL = "http://magpie-gateway.flycast";

/** Repository-relative path of the Magpie repository configuration file. */
export const MAGPIE_CONFIG_PATH = ".github/magpie.yaml";

const VALID_APIS = new Set<MagpieApiKind>([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
]);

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

  return {
    ...(gateway ? { gateway } : {}),
    model: rawModel.trim(),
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

  const baseUrl = api === "anthropic-messages" ? rootUrl : `${rootUrl}/v1`;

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
