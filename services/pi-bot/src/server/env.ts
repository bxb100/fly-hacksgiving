import path from "node:path";

import {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAGPIE_GATEWAY_URL,
  DEFAULT_TRIAGE_TIMEOUT_MS,
  type InFlightMode,
  type TriageApiKind,
} from "../shared/magpie-config.js";
import type { AutoPublishMode } from "../shared/protocol.js";
import { DEFAULT_ASSOCIATIONS } from "../shared/triggers.js";
import {
  parseDefaultSkills,
  parseMagpiePolicyMode,
  type MagpiePolicyMode,
} from "./magpie-policy.js";
import {
  parseMagpieBundleFallback,
  type MagpieBundleFallback,
} from "./magpie-bundle.js";

export interface BotEnv {
  readonly port: number;
  readonly dataDir: string;
  readonly runnerBundlePath: string;
  readonly githubAppId: string;
  readonly githubAppPrivateKey: string;
  readonly githubWebhookSecret: string;
  readonly spritesToken: string;
  readonly spritesBaseUrl: string | undefined;
  readonly spritesGithubGatewayUrl: string;
  readonly magpieGatewayUrl: string;
  readonly magpieGatewayKey: string | undefined;
  readonly magpieGatewayApi: string | undefined;
  readonly magpieDefaultModel: string | undefined;
  readonly magpiePolicyMode: MagpiePolicyMode;
  readonly magpieDefaultSkills: readonly string[] | null;
  readonly magpieAgentId: string;
  /** Behaviour when the Magpie library cannot be fetched or validated at task start. */
  readonly magpieBundleFallback: MagpieBundleFallback;
  readonly magpieBundleMaxBytes: number;
  readonly magpieBundleMaxFiles: number;
  readonly magpieBundleMaxFileBytes: number;
  readonly onboardingIncludeToken: boolean;
  readonly syncPollTickSeconds: number;
  readonly botTrigger: string;
  readonly botAutoPublish: AutoPublishMode;
  readonly botAllowBots: boolean;
  readonly botAllowedAssociations: readonly string[];
  readonly botAllowedUsers: readonly string[];
  readonly debounceMs: number;
  readonly inFlightMode: InFlightMode;
  readonly triageEnabled: boolean;
  readonly triageModel: string | undefined;
  readonly triageApi: TriageApiKind | undefined;
  readonly triageTimeoutMs: number;
  readonly taskTimeoutSeconds: number;
  readonly idleTimeoutSeconds: number;
  readonly maxRuntimeSeconds: number;
  readonly spriteMaxRunAfterDisconnect: string;
  readonly railpackRunBuild: boolean;
  readonly concurrency: number;
  readonly jobMaxAttempts: number;
  readonly jobLeaseSeconds: number;
  readonly queueMaxPerRepo: number;
  readonly sessionMaxBytes: number;
  readonly maxTurns: number;
  readonly callbackBaseUrl: string | undefined;
  readonly execMode: "async" | "sync";
  readonly reconcileIntervalSeconds: number;
}

function requireNonEmpty(env: Record<string, string | undefined>, name: string): string {
  const val = env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

function normalizePrivateKey(raw: string): string {
  // Fly secrets often store PEM keys with literal `\n` escapes or base64 encoding.
  const trimmed = raw.trim();
  if (trimmed.includes("-----BEGIN")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  if (decoded.includes("-----BEGIN")) {
    return decoded;
  }
  return trimmed;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  const v = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(v)) return true;
  if (["false", "0", "no", "off"].includes(v)) return false;
  return fallback;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseAutoPublish(raw: string | undefined): AutoPublishMode {
  const v = raw?.trim().toLowerCase();
  if (v === "branch" || v === "none" || v === "pr") return v;
  return "pr";
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseInFlightMode(raw: string | undefined): InFlightMode {
  const v = raw?.trim().toLowerCase();
  return v === "steer" ? "steer" : "rerun";
}

function parseTriageApi(raw: string | undefined): TriageApiKind | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === "system-one" || v === "openai-completions" || v === "openai-responses") {
    return v;
  }
  return undefined;
}

function resolveCallbackBaseUrl(
  env: Record<string, string | undefined>,
): string | undefined {
  const explicit = env.PI_BOT_CALLBACK_URL?.trim();
  if (explicit && explicit.length > 0) {
    return explicit.replace(/\/+$/, "");
  }
  const flyAppName = env.FLY_APP_NAME?.trim();
  if (flyAppName && flyAppName.length > 0) {
    return `https://${flyAppName}.fly.dev`;
  }
  return undefined;
}

function parseExecMode(
  raw: string | undefined,
  callbackBaseUrl: string | undefined,
): "async" | "sync" {
  const v = raw?.trim().toLowerCase();
  if (v === "sync") return "sync";
  if (v === "async") return "async";
  return callbackBaseUrl ? "async" : "sync";
}

export function resolveSpritesGithubGatewayUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.SPRITES_GITHUB_GATEWAY_URL?.trim();
  const base = (explicit && explicit.length > 0
    ? explicit
    : "https://api.sprites.dev/v1/gateway/github"
  ).replace(/\/+$/, "");

  const connId = env.SPRITES_GITHUB_CONNECTION_ID?.trim();
  if (connId && !base.endsWith(`/${connId}`)) {
    return `${base}/${encodeURIComponent(connId)}`;
  }
  return base;
}

export function loadBotEnv(
  env: Record<string, string | undefined> = process.env,
  defaultRunnerPath = path.resolve(process.cwd(), "dist/runner.mjs"),
): BotEnv {
  const port = parsePositiveInt(env.PORT, 8080);
  const idleTimeoutSeconds = parsePositiveInt(
    env.BOT_IDLE_TIMEOUT_SECONDS,
    parsePositiveInt(env.BOT_TASK_TIMEOUT_SECONDS, 300),
  );
  const maxRuntimeSeconds = parseNonNegativeInt(env.BOT_MAX_RUNTIME_SECONDS, 0);
  const spriteMaxRunAfterDisconnect =
    env.BOT_SPRITE_MAX_RUN_AFTER_DISCONNECT?.trim() ||
    (maxRuntimeSeconds > 0 ? `${maxRuntimeSeconds + 120}s` : "24h");
  const associations = parseCsvList(env.BOT_ALLOWED_ASSOCIATIONS);
  const callbackBaseUrl = resolveCallbackBaseUrl(env);

  return {
    port,
    dataDir: path.resolve(env.DATA_DIR?.trim() || "/data"),
    runnerBundlePath: path.resolve(env.PI_BOT_RUNNER_PATH?.trim() || defaultRunnerPath),
    githubAppId: requireNonEmpty(env, "GITHUB_APP_ID"),
    githubAppPrivateKey: normalizePrivateKey(requireNonEmpty(env, "GITHUB_APP_PRIVATE_KEY")),
    githubWebhookSecret: requireNonEmpty(env, "GITHUB_WEBHOOK_SECRET"),
    spritesToken: requireNonEmpty(env, "SPRITES_TOKEN"),
    spritesBaseUrl: env.SPRITES_API_URL?.trim() || undefined,
    spritesGithubGatewayUrl: resolveSpritesGithubGatewayUrl(env),
    magpieGatewayUrl: (env.MAGPIE_GATEWAY_URL?.trim() || DEFAULT_MAGPIE_GATEWAY_URL).replace(
      /\/+$/,
      "",
    ),
    magpieGatewayKey: env.MAGPIE_GATEWAY_KEY?.trim() || undefined,
    magpieGatewayApi: env.MAGPIE_GATEWAY_API?.trim() || undefined,
    magpieDefaultModel: env.MAGPIE_DEFAULT_MODEL?.trim() || undefined,
    magpiePolicyMode: parseMagpiePolicyMode(env.MAGPIE_POLICY_MODE),
    magpieDefaultSkills: parseDefaultSkills(env.MAGPIE_DEFAULT_SKILLS),
    magpieAgentId: env.MAGPIE_AGENT_ID?.trim() || "pi",
    magpieBundleFallback: parseMagpieBundleFallback(env.MAGPIE_BUNDLE_FALLBACK),
    magpieBundleMaxBytes: parsePositiveInt(env.MAGPIE_BUNDLE_MAX_BYTES, 16 * 1024 * 1024),
    magpieBundleMaxFiles: parsePositiveInt(env.MAGPIE_BUNDLE_MAX_FILES, 512),
    magpieBundleMaxFileBytes: parsePositiveInt(env.MAGPIE_BUNDLE_MAX_FILE_BYTES, 1024 * 1024),
    onboardingIncludeToken: parseBool(env.BOT_ONBOARDING_INCLUDE_TOKEN, true),
    syncPollTickSeconds: parsePositiveInt(env.PI_BOT_SYNC_TICK_SECONDS, 30),
    botTrigger: env.BOT_TRIGGER?.trim() || "/pi",
    botAutoPublish: parseAutoPublish(env.BOT_AUTO_PUBLISH),
    botAllowBots: parseBool(env.BOT_ALLOW_BOTS, false),
    botAllowedAssociations:
      associations.length > 0 ? associations : [...DEFAULT_ASSOCIATIONS],
    botAllowedUsers: parseCsvList(env.BOT_ALLOWED_USERS),
    debounceMs: parseNonNegativeInt(env.PI_BOT_DEBOUNCE_MS, DEFAULT_DEBOUNCE_MS),
    inFlightMode: parseInFlightMode(env.PI_BOT_IN_FLIGHT_MODE),
    triageEnabled: parseBool(env.PI_BOT_TRIAGE_ENABLED, true),
    triageModel: env.PI_BOT_TRIAGE_MODEL?.trim() || undefined,
    triageApi: parseTriageApi(env.PI_BOT_TRIAGE_API),
    triageTimeoutMs: parsePositiveInt(env.PI_BOT_TRIAGE_TIMEOUT_MS, DEFAULT_TRIAGE_TIMEOUT_MS),
    taskTimeoutSeconds: idleTimeoutSeconds,
    idleTimeoutSeconds,
    maxRuntimeSeconds,
    spriteMaxRunAfterDisconnect,
    railpackRunBuild: parseBool(env.RAILPACK_RUN_BUILD, false),
    concurrency: parsePositiveInt(env.PI_BOT_CONCURRENCY, 2),
    jobMaxAttempts: parsePositiveInt(env.PI_BOT_JOB_MAX_ATTEMPTS, 3),
    jobLeaseSeconds: parsePositiveInt(env.PI_BOT_LEASE_SECONDS, 900),
    queueMaxPerRepo: parsePositiveInt(env.PI_BOT_QUEUE_MAX_PER_REPO, 10),
    sessionMaxBytes: parsePositiveInt(env.PI_BOT_SESSION_MAX_BYTES, 64 * 1024 * 1024),
    maxTurns: parsePositiveInt(env.BOT_MAX_TURNS, 200),
    callbackBaseUrl,
    execMode: parseExecMode(env.PI_BOT_EXEC_MODE, callbackBaseUrl),
    reconcileIntervalSeconds: parsePositiveInt(env.PI_BOT_RECONCILE_INTERVAL_SECONDS, 60),
  };
}
