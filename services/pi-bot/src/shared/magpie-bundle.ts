import { createHash } from "node:crypto";

/** Version of the on-disk bundle layout; bump when the manifest/pointer shape changes. */
export const MAGPIE_BUNDLE_SCHEMA_VERSION = 1;

export const MAGPIE_BUNDLE_POINTER_FILENAME = "current.json";
export const MAGPIE_BUNDLE_MANIFEST_FILENAME = "manifest.json";
export const MAGPIE_BUNDLE_INSTRUCTIONS_FILENAME = "AGENTS.md";
export const MAGPIE_BUNDLE_SKILLS_DIRNAME = "skills";
export const MAGPIE_BUNDLE_DIRNAME = "bundles";

/** Maximum number of materialized bundles kept per Sprite (current plus prior versions). */
export const MAGPIE_BUNDLE_KEEP_VERSIONS = 3;

/** Byte cap applied when a skill's `SKILL.md` is loaded on demand by the runner. */
export const MAGPIE_SKILL_MD_MAX_BYTES = 16_384;

export const MAGPIE_BUNDLE_DIGEST_RE = /^[0-9a-f]{16}$/;

export type MagpieBundleSource = "fresh" | "cached" | "last-known-good" | "empty";

export type MagpieBundlePolicyMode = "legacy" | "centralized";

/**
 * Everything about the effective policy that must be reproducible from a bundle.
 * `allowedSkills: null` inherits every library skill; `[]` denies every skill.
 */
export interface MagpieBundlePolicyStamp {
  readonly mode: MagpieBundlePolicyMode;
  readonly version: number;
  readonly fingerprint: string;
  readonly allowedSkills: readonly string[] | null;
}

export interface MagpieBundleSkillEntry {
  readonly name: string;
  readonly note?: string;
  /** Bundle-relative skill directory, always `skills/<name>`. */
  readonly dir: string;
  /** Bundle-relative `SKILL.md` path, `null` when the skill ships none. */
  readonly skillMdPath: string | null;
  readonly skillMdBytes: number;
  readonly skillMdSha256: string | null;
  /** Validated bundle-relative file paths owned by this skill. */
  readonly files: readonly string[];
  /** Subset of `files` materialized with mode 0755. */
  readonly exec: readonly string[];
}

export interface MagpieBundleManifest {
  readonly schemaVersion: number;
  /** Content digest of policy + library selection; also the bundle directory name. */
  readonly digest: string;
  readonly etag: string;
  readonly instructionsActive: string;
  readonly instructionsPath: string | null;
  readonly instructionsBytes: number;
  readonly instructionsSha256: string | null;
  readonly skills: readonly MagpieBundleSkillEntry[];
  readonly missingSkills: readonly string[];
  readonly policy: MagpieBundlePolicyStamp;
  readonly fetchedAt: string;
  readonly source: MagpieBundleSource;
}

export interface MagpieBundlePointer {
  readonly schemaVersion: number;
  readonly digest: string;
  /** Absolute Sprite path of the active bundle directory. */
  readonly bundleDir: string;
  readonly etag: string;
  readonly fetchedAt: string;
  readonly policyFingerprint: string;
  readonly policyVersion: number;
  readonly source: MagpieBundleSource;
  readonly createdAt: string;
}

const MAX_PATH_BYTES = 512;
const MAX_PATH_SEGMENTS = 16;
const MAX_SEGMENT_BYTES = 128;

/**
 * Normalize a library-supplied relative path, rejecting absolute paths, `.`/`..` segments,
 * backslashes, NUL bytes, and over-long segments.
 */
export function normalizeBundleRelativePath(raw: string): string | null {
  if (raw.length === 0 || raw.length > MAX_PATH_BYTES) return null;
  if (raw.includes("\\") || raw.includes("\0")) return null;
  if (raw.startsWith("/") || raw.endsWith("/")) return null;
  const segments = raw.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) return null;
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return null;
    if (Buffer.byteLength(segment) > MAX_SEGMENT_BYTES) return null;
  }
  return segments.join("/");
}

export function isSafeMagpieSkillName(raw: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw);
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function coercePolicyStamp(value: unknown): MagpieBundlePolicyStamp | null {
  if (!isRecord(value)) return null;
  const mode = value.mode;
  if (mode !== "legacy" && mode !== "centralized") return null;
  if (!isFiniteInt(value.version)) return null;
  if (typeof value.fingerprint !== "string") return null;
  const allowedSkills = value.allowedSkills;
  let skills: readonly string[] | null;
  if (allowedSkills === null) {
    skills = null;
  } else if (Array.isArray(allowedSkills) && allowedSkills.every((v) => typeof v === "string")) {
    skills = allowedSkills as string[];
  } else {
    return null;
  }
  return {
    mode,
    version: value.version,
    fingerprint: value.fingerprint,
    allowedSkills: skills,
  };
}

function coerceSkillEntry(value: unknown): MagpieBundleSkillEntry | null {
  if (!isRecord(value)) return null;
  const name = value.name;
  if (typeof name !== "string" || !isSafeMagpieSkillName(name)) return null;
  const expectedDir = `${MAGPIE_BUNDLE_SKILLS_DIRNAME}/${name}`;
  if (value.dir !== expectedDir) return null;
  if (!isOptionalString(value.note)) return null;

  const skillMdPath = value.skillMdPath;
  if (skillMdPath !== null && skillMdPath !== `${expectedDir}/SKILL.md`) return null;
  if (!isFiniteInt(value.skillMdBytes)) return null;
  const skillMdSha256 = value.skillMdSha256;
  if (skillMdSha256 !== null && !/^[0-9a-f]{64}$/.test(String(skillMdSha256))) return null;

  const rawFiles = value.files;
  if (!Array.isArray(rawFiles)) return null;
  const files: string[] = [];
  for (const item of rawFiles) {
    if (typeof item !== "string") return null;
    const normalized = normalizeBundleRelativePath(item);
    if (!normalized || !normalized.startsWith(`${expectedDir}/`)) return null;
    files.push(normalized);
  }
  if (new Set(files).size !== files.length) return null;

  const rawExec = value.exec ?? [];
  if (!Array.isArray(rawExec)) return null;
  const exec: string[] = [];
  for (const item of rawExec) {
    if (typeof item !== "string" || !files.includes(item)) return null;
    exec.push(item);
  }

  return {
    name,
    ...(value.note ? { note: value.note as string } : {}),
    dir: expectedDir,
    skillMdPath,
    skillMdBytes: value.skillMdBytes,
    skillMdSha256: skillMdSha256 as string | null,
    files,
    exec,
  };
}

/** Parse and validate a bundle manifest read from a Sprite; returns `null` when untrusted. */
export function coerceMagpieBundleManifest(value: unknown): MagpieBundleManifest | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== MAGPIE_BUNDLE_SCHEMA_VERSION) return null;
  if (typeof value.digest !== "string" || !MAGPIE_BUNDLE_DIGEST_RE.test(value.digest)) return null;
  if (typeof value.etag !== "string") return null;
  if (typeof value.instructionsActive !== "string") return null;
  if (
    value.instructionsPath !== null &&
    value.instructionsPath !== MAGPIE_BUNDLE_INSTRUCTIONS_FILENAME
  ) {
    return null;
  }
  if (!isFiniteInt(value.instructionsBytes)) return null;
  const instructionsSha256 = value.instructionsSha256;
  if (instructionsSha256 !== null && !/^[0-9a-f]{64}$/.test(String(instructionsSha256))) {
    return null;
  }
  if (value.instructionsPath === null && instructionsSha256 !== null) return null;

  const policy = coercePolicyStamp(value.policy);
  if (!policy) return null;

  if (
    !Array.isArray(value.missingSkills) ||
    !value.missingSkills.every((v) => typeof v === "string")
  ) {
    return null;
  }

  if (!Array.isArray(value.skills)) return null;
  const skills: MagpieBundleSkillEntry[] = [];
  for (const item of value.skills) {
    const skill = coerceSkillEntry(item);
    if (!skill) return null;
    skills.push(skill);
  }
  if (new Set(skills.map((s) => s.name.toLowerCase())).size !== skills.length) return null;

  if (typeof value.fetchedAt !== "string" || Number.isNaN(Date.parse(value.fetchedAt))) {
    return null;
  }
  const source = value.source;
  if (
    source !== "fresh" &&
    source !== "cached" &&
    source !== "last-known-good" &&
    source !== "empty"
  ) {
    return null;
  }

  return {
    schemaVersion: MAGPIE_BUNDLE_SCHEMA_VERSION,
    digest: value.digest,
    etag: value.etag,
    instructionsActive: value.instructionsActive,
    instructionsPath: value.instructionsPath,
    instructionsBytes: value.instructionsBytes,
    instructionsSha256: instructionsSha256 as string | null,
    skills,
    missingSkills: value.missingSkills as string[],
    policy,
    fetchedAt: value.fetchedAt,
    source,
  };
}

/**
 * Parse and validate a bundle pointer. The bundle directory must stay inside
 * `<magpieDir>/bundles/<digest>` so a tampered pointer cannot redirect reads.
 */
export function coerceMagpieBundlePointer(
  value: unknown,
  magpieDir: string,
): MagpieBundlePointer | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== MAGPIE_BUNDLE_SCHEMA_VERSION) return null;
  if (typeof value.digest !== "string" || !MAGPIE_BUNDLE_DIGEST_RE.test(value.digest)) return null;
  if (typeof value.bundleDir !== "string") return null;
  const expectedDir = `${magpieDir.replace(/\/+$/, "")}/${MAGPIE_BUNDLE_DIRNAME}/${value.digest}`;
  if (value.bundleDir !== expectedDir) return null;
  if (typeof value.etag !== "string") return null;
  if (typeof value.fetchedAt !== "string" || Number.isNaN(Date.parse(value.fetchedAt))) {
    return null;
  }
  if (typeof value.policyFingerprint !== "string") return null;
  if (!isFiniteInt(value.policyVersion)) return null;
  if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt))) {
    return null;
  }
  const source = value.source;
  if (
    source !== "fresh" &&
    source !== "cached" &&
    source !== "last-known-good" &&
    source !== "empty"
  ) {
    return null;
  }
  return {
    schemaVersion: MAGPIE_BUNDLE_SCHEMA_VERSION,
    digest: value.digest,
    bundleDir: value.bundleDir,
    etag: value.etag,
    fetchedAt: value.fetchedAt,
    policyFingerprint: value.policyFingerprint,
    policyVersion: value.policyVersion,
    source,
    createdAt: value.createdAt,
  };
}
