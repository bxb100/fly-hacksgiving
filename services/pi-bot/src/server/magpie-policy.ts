import { createHash } from "node:crypto";

import type { MagpieLibrarySnapshot, MagpieSkillBundle } from "../shared/magpie-client.js";
import { MAGPIE_CONFIG_PATH, type MagpieRepoConfig } from "../shared/magpie-config.js";
import type { MagpiePolicyRecord } from "./db.js";

/** `legacy` keeps PR-gated `.github/magpie.yaml`; `centralized` uses control-plane policy only. */
export type MagpiePolicyMode = "legacy" | "centralized";

/** Last-resort model when neither policy nor `MAGPIE_DEFAULT_MODEL` selects one. */
export const FALLBACK_DEFAULT_MODEL = "claude-sonnet-4-6";

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const INSTRUCTIONS_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MAX_ALLOWED_SKILLS = 100;

export interface MagpiePolicyDefaults {
  readonly mode: MagpiePolicyMode;
  readonly defaultModel: string | undefined;
  /** `null` inherits every library skill (legacy parity); `[]` denies every skill. */
  readonly defaultSkills: readonly string[] | null;
}

export interface MagpiePolicyInput {
  readonly repoFullName: string;
  /** Parsed `.github/magpie.yaml`. Ignored entirely in centralized mode. */
  readonly legacyConfig?: MagpieRepoConfig;
  readonly record?: MagpiePolicyRecord;
}

export interface EffectiveMagpiePolicy {
  readonly repoFullName: string;
  readonly mode: MagpiePolicyMode;
  readonly enabled: boolean;
  readonly model: string;
  readonly instructionsActive: string | null;
  readonly allowedSkills: readonly string[] | null;
  readonly version: number;
  /** Stable digest of everything that must invalidate a Sprite base checkpoint. */
  readonly fingerprint: string;
}

export type MagpiePolicyErrorCode = "missing_repository_config" | "invalid_policy";

export class MagpiePolicyError extends Error {
  readonly code: MagpiePolicyErrorCode;

  constructor(code: MagpiePolicyErrorCode, message: string) {
    super(message);
    this.name = "MagpiePolicyError";
    this.code = code;
  }
}

export function parseMagpiePolicyMode(raw: string | undefined): MagpiePolicyMode {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === "legacy") return "legacy";
  if (normalized === "centralized") return "centralized";
  throw new Error(
    `Unsupported MAGPIE_POLICY_MODE "${raw}" (expected "legacy" or "centralized")`,
  );
}

/**
 * Parse `MAGPIE_DEFAULT_SKILLS`.
 * Unset or `*` inherits every library skill; any other value is an explicit allowlist.
 */
export function parseDefaultSkills(raw: string | undefined): readonly string[] | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === "*") return null;
  return trimmed
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function normalizeModelId(raw: string): string {
  const model = raw.trim();
  if (!MODEL_PATTERN.test(model) || model.includes("://")) {
    throw new MagpiePolicyError(
      "invalid_policy",
      `Invalid Magpie model "${raw}" (expected a single model identifier, not a URL or command)`,
    );
  }
  return model;
}

export function normalizeSkillAllowlist(raw: readonly string[]): string[] {
  if (raw.length > MAX_ALLOWED_SKILLS) {
    throw new MagpiePolicyError(
      "invalid_policy",
      `Magpie skill allowlist exceeds ${MAX_ALLOWED_SKILLS} entries`,
    );
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    const name = item.trim();
    if (!SKILL_NAME_PATTERN.test(name)) {
      throw new MagpiePolicyError(
        "invalid_policy",
        `Invalid Magpie skill name "${item}" (expected letters, digits, ".", "_" or "-")`,
      );
    }
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(name);
  }
  return normalized;
}

export function normalizeInstructionsActive(raw: string): string {
  const id = raw.trim();
  if (!INSTRUCTIONS_ID_PATTERN.test(id)) {
    throw new MagpiePolicyError("invalid_policy", `Invalid Magpie instruction set "${raw}"`);
  }
  return id;
}

function fingerprintOf(policy: Omit<EffectiveMagpiePolicy, "fingerprint">): string {
  const payload = JSON.stringify({
    mode: policy.mode,
    enabled: policy.enabled,
    model: policy.model,
    instructionsActive: policy.instructionsActive,
    allowedSkills: policy.allowedSkills === null ? null : [...policy.allowedSkills].sort(),
    version: policy.version,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * Resolve the effective policy for a repository.
 *
 * Centralized mode never reads gateway URLs, tokens, or models from repository content: those
 * come from bot environment settings and the control-plane record only. Legacy mode preserves the
 * current `.github/magpie.yaml` behaviour during migration.
 */
export function resolveMagpiePolicy(
  defaults: MagpiePolicyDefaults,
  input: MagpiePolicyInput,
): EffectiveMagpiePolicy {
  if (defaults.mode === "legacy") {
    if (!input.legacyConfig) {
      throw new MagpiePolicyError(
        "missing_repository_config",
        `Repository is missing \`${MAGPIE_CONFIG_PATH}\` (merge the Configure Magpie onboarding PR first).`,
      );
    }
    const legacy = input.legacyConfig;
    const base = {
      repoFullName: input.repoFullName,
      mode: "legacy" as const,
      enabled: true,
      model: normalizeModelId(legacy.model),
      instructionsActive: legacy.sync.instructionsActive ?? null,
      allowedSkills:
        legacy.sync.skills === undefined ? null : normalizeSkillAllowlist(legacy.sync.skills),
      version: 0,
    };
    return { ...base, fingerprint: fingerprintOf(base) };
  }

  const record = input.record;
  const base = {
    repoFullName: input.repoFullName,
    mode: "centralized" as const,
    enabled: record?.enabled ?? true,
    model: normalizeModelId(
      record?.modelOverride ?? defaults.defaultModel ?? FALLBACK_DEFAULT_MODEL,
    ),
    instructionsActive: record?.instructionsActive ?? null,
    allowedSkills:
      record === undefined
        ? defaults.defaultSkills === null
          ? null
          : normalizeSkillAllowlist(defaults.defaultSkills)
        : record.allowedSkills === null
          ? null
          : normalizeSkillAllowlist(record.allowedSkills),
    version: record?.version ?? 0,
  };
  return { ...base, fingerprint: fingerprintOf(base) };
}

/** Gateway resolution input for `resolveGatewayConfig`; carries no repository-supplied secrets. */
export function toGatewayRepoConfig(policy: EffectiveMagpiePolicy): MagpieRepoConfig {
  return {
    model: policy.model,
    sync: {
      intervalMinutes: 3,
      ...(policy.instructionsActive ? { instructionsActive: policy.instructionsActive } : {}),
      ...(policy.allowedSkills ? { skills: [...policy.allowedSkills] } : {}),
    },
  };
}

export interface LibraryPolicySelection {
  readonly skills: readonly MagpieSkillBundle[];
  /** Allowlisted names that the library does not currently provide. */
  readonly missing: readonly string[];
}

/** Enforce the allowlist before any library file is written into a Sprite. */
export function applySkillAllowlist(
  snapshot: Pick<MagpieLibrarySnapshot, "skills">,
  allowedSkills: readonly string[] | null,
): LibraryPolicySelection {
  if (allowedSkills === null) {
    return { skills: snapshot.skills, missing: [] };
  }
  const allowed = new Set(allowedSkills.map((name) => name.toLowerCase()));
  const present = new Set<string>();
  const skills: MagpieSkillBundle[] = [];
  for (const skill of snapshot.skills) {
    const key = skill.name.toLowerCase();
    if (allowed.has(key)) {
      skills.push(skill);
      present.add(key);
    }
  }
  const missing = [...allowed].filter((name) => !present.has(name)).sort();
  return { skills, missing };
}
