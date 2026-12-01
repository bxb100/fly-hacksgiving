import fs from "node:fs/promises";
import path from "node:path";

import {
  MAGPIE_BUNDLE_DIRNAME,
  MAGPIE_BUNDLE_INSTRUCTIONS_FILENAME,
  MAGPIE_BUNDLE_MANIFEST_FILENAME,
  MAGPIE_BUNDLE_POINTER_FILENAME,
  MAGPIE_BUNDLE_SKILLS_DIRNAME,
  MAGPIE_SKILL_MD_MAX_BYTES,
  coerceMagpieBundleManifest,
  coerceMagpieBundlePointer,
  sha256Hex,
  type MagpieBundleManifest,
} from "../shared/magpie-bundle.js";

const CONTEXT_FILENAMES = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"] as const;
const MAX_CONTEXT_BYTES = 65_536;
const DEFAULT_MAGPIE_INSTRUCTIONS_BYTES = 32_768;

export interface LoadedContextFile {
  readonly relativePath: string;
  readonly content: string;
}

export interface MagpieSyncedSkillMeta {
  readonly name: string;
  readonly note?: string;
  /** Absolute path of the skill directory. */
  readonly path: string;
  /** Absolute path of the skill's `SKILL.md`, `null` when the skill ships none. */
  readonly skillMdPath: string | null;
  readonly skillMdBytes: number;
  /** Expected sha256 of `SKILL.md`; `null` for the legacy (unverified) layout. */
  readonly skillMdSha256: string | null;
}

export interface LoadedMagpieContext {
  readonly instructions?: string;
  readonly skills: readonly MagpieSyncedSkillMeta[];
  /** Immutable bundle digest the context was loaded from; absent for the legacy layout. */
  readonly bundleDigest?: string;
  readonly magpieDir: string;
}

export type MagpieSkillLoadResult =
  | { readonly ok: true; readonly name: string; readonly text: string; readonly truncated: boolean }
  | { readonly ok: false; readonly name: string; readonly error: string };

/**
 * Load repository convention files (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`)
 * from `repoDir`, capped at `maxBytes` total to protect the system prompt budget.
 */
export async function loadContextFiles(
  repoDir: string,
  maxBytes = MAX_CONTEXT_BYTES,
): Promise<readonly LoadedContextFile[]> {
  const results: LoadedContextFile[] = [];
  let remaining = maxBytes;

  for (const filename of CONTEXT_FILENAMES) {
    if (remaining <= 0) break;
    const filePath = path.join(repoDir, filename);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }

    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength <= remaining) {
      results.push({ relativePath: filename, content: raw });
      remaining -= buf.byteLength;
    } else {
      const sliced = buf.subarray(0, remaining).toString("utf8");
      results.push({
        relativePath: filename,
        content: `${sliced}\n\n[Truncated at ${maxBytes} bytes context limit]`,
      });
      remaining = 0;
    }
  }

  return results;
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function truncateBytes(text: string, maxBytes: number, label: string): {
  readonly text: string;
  readonly truncated: boolean;
} {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  return {
    text: `${buf.subarray(0, maxBytes).toString("utf8")}\n\n[Truncated at ${maxBytes} bytes ${label}]`,
    truncated: true,
  };
}

async function readBundleContext(
  magpieDir: string,
  pinnedDigest: string | undefined,
  maxBytes: number,
): Promise<LoadedMagpieContext | null> {
  let bundleDir: string;
  let digest: string;

  if (pinnedDigest) {
    // A pinned digest never consults the live pointer: the task must see exactly the bundle the
    // control plane selected for it.
    digest = pinnedDigest;
    bundleDir = path.join(magpieDir, MAGPIE_BUNDLE_DIRNAME, pinnedDigest);
  } else {
    const pointerRaw = await fs
      .readFile(path.join(magpieDir, MAGPIE_BUNDLE_POINTER_FILENAME), "utf8")
      .catch(() => null);
    if (!pointerRaw) return null;
    let pointer: ReturnType<typeof coerceMagpieBundlePointer> = null;
    try {
      pointer = coerceMagpieBundlePointer(JSON.parse(pointerRaw), magpieDir);
    } catch {
      return null;
    }
    if (!pointer) return null;
    digest = pointer.digest;
    bundleDir = pointer.bundleDir;
  }

  const manifestRaw = await fs
    .readFile(path.join(bundleDir, MAGPIE_BUNDLE_MANIFEST_FILENAME), "utf8")
    .catch(() => null);
  if (!manifestRaw) return null;

  let manifest: MagpieBundleManifest | null = null;
  try {
    manifest = coerceMagpieBundleManifest(JSON.parse(manifestRaw));
  } catch {
    manifest = null;
  }
  if (!manifest || manifest.digest !== digest) return null;

  let instructions: string | undefined;
  if (manifest.instructionsPath) {
    const instructionsPath = path.join(bundleDir, manifest.instructionsPath);
    if (isInside(bundleDir, instructionsPath)) {
      const raw = await fs.readFile(instructionsPath, "utf8").catch(() => null);
      if (raw !== null && manifest.instructionsSha256 === sha256Hex(raw) && raw.trim().length > 0) {
        instructions = truncateBytes(raw.trim(), maxBytes, "instructions limit").text;
      }
    }
  }

  const skills: MagpieSyncedSkillMeta[] = manifest.skills.map((skill) => {
    const skillDir = path.join(bundleDir, skill.dir);
    const skillMdPath = skill.skillMdPath ? path.join(bundleDir, skill.skillMdPath) : null;
    return {
      name: skill.name,
      ...(skill.note ? { note: skill.note } : {}),
      path: skillDir,
      skillMdPath: skillMdPath && isInside(bundleDir, skillMdPath) ? skillMdPath : null,
      skillMdBytes: skill.skillMdBytes,
      skillMdSha256: skill.skillMdSha256,
    };
  });

  return {
    ...(instructions ? { instructions } : {}),
    skills,
    bundleDigest: digest,
    magpieDir,
  };
}

async function readLegacyContext(
  magpieDir: string,
  maxBytes: number,
): Promise<LoadedMagpieContext> {
  let instructions: string | undefined;
  const raw = await fs
    .readFile(path.join(magpieDir, MAGPIE_BUNDLE_INSTRUCTIONS_FILENAME), "utf8")
    .catch(() => null);
  if (raw !== null) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      instructions = truncateBytes(trimmed, maxBytes, "bytes").text;
    }
  }

  let skills: MagpieSyncedSkillMeta[] = [];
  const rawManifest = await fs
    .readFile(path.join(magpieDir, MAGPIE_BUNDLE_MANIFEST_FILENAME), "utf8")
    .catch(() => null);
  if (rawManifest !== null) {
    try {
      const parsed = JSON.parse(rawManifest) as {
        skills?: Array<{ name?: string; note?: string; path?: string }>;
      };
      skills = (parsed.skills ?? [])
        .filter(
          (s): s is { name: string; note?: string; path: string } =>
            typeof s.name === "string" && typeof s.path === "string",
        )
        .map((s) => ({
          name: s.name,
          ...(s.note ? { note: s.note } : {}),
          path: s.path,
          skillMdPath: path.join(s.path, "SKILL.md"),
          skillMdBytes: 0,
          skillMdSha256: null,
        }));
    } catch {
      skills = [];
    }
  }

  return {
    ...(instructions ? { instructions } : {}),
    skills,
    magpieDir,
  };
}

export interface LoadMagpieContextOptions {
  /** Bundle digest pinned in the task payload; wins over the live `current.json` pointer. */
  readonly digest?: string;
  readonly maxBytes?: number;
}

/**
 * Load Magpie global instructions and skill metadata for the system prompt.
 *
 * Only meta information (name, note, `SKILL.md` size/digest) is loaded here — `SKILL.md`
 * bodies are fetched on demand through `loadMagpieSkillInstructions` so a large library does
 * not consume the prompt budget. Bundles written by the control plane are digest-verified; the
 * legacy pre-bundle layout keeps working via `readLegacyContext`.
 */
export async function loadMagpieContext(
  magpieDir: string,
  options: LoadMagpieContextOptions = {},
): Promise<LoadedMagpieContext> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAGPIE_INSTRUCTIONS_BYTES;
  const bundle = await readBundleContext(magpieDir, options.digest, maxBytes).catch(() => null);
  if (bundle) return bundle;
  return await readLegacyContext(magpieDir, maxBytes);
}

export interface LoadMagpieSkillOptions {
  readonly maxBytes?: number;
}

/**
 * Read a single skill's `SKILL.md` on demand.
 *
 * Reads are capped (default 16 KiB), confined to the skill directory, and verified against the
 * sha256 recorded in the bundle manifest so content modified after materialization is rejected
 * instead of silently trusted.
 */
export async function loadMagpieSkillInstructions(
  context: LoadedMagpieContext,
  rawName: string,
  options: LoadMagpieSkillOptions = {},
): Promise<MagpieSkillLoadResult> {
  const name = rawName.trim();
  const skill = context.skills.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
  if (!skill) {
    const known = context.skills.map((candidate) => candidate.name).join(", ") || "none";
    return { ok: false, name, error: `Unknown Magpie skill "${name}" (available: ${known})` };
  }
  if (!skill.skillMdPath) {
    return { ok: false, name: skill.name, error: `Magpie skill "${skill.name}" has no SKILL.md` };
  }
  if (!isInside(context.magpieDir, skill.skillMdPath)) {
    return { ok: false, name: skill.name, error: `Magpie skill "${skill.name}" resolves outside the bundle` };
  }

  const maxBytes = options.maxBytes ?? MAGPIE_SKILL_MD_MAX_BYTES;
  const expectedBytes = skill.skillMdBytes;
  // Bundle-backed entries are verified against their exact size; the legacy layout has no
  // recorded size, so read one byte past the budget to detect truncation.
  const readBytes =
    skill.skillMdSha256 && expectedBytes > 0 ? expectedBytes : Math.min(maxBytes + 1, 1 << 20);

  const handle = await fs.open(skill.skillMdPath, "r").catch(() => null);
  if (!handle) {
    return { ok: false, name: skill.name, error: `Magpie skill "${skill.name}" is missing SKILL.md` };
  }
  let buffer: Buffer;
  try {
    const allocated = Buffer.alloc(readBytes);
    const { bytesRead } = await handle.read(allocated, 0, allocated.byteLength, 0);
    buffer = allocated.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => undefined);
  }

  if (skill.skillMdSha256) {
    if (buffer.byteLength !== expectedBytes || sha256Hex(buffer) !== skill.skillMdSha256) {
      return {
        ok: false,
        name: skill.name,
        error: `Magpie skill "${skill.name}" no longer matches the bundle digest`,
      };
    }
  }

  const truncated = truncateBytes(buffer.toString("utf8"), maxBytes, "SKILL.md limit");
  return { ok: true, name: skill.name, text: truncated.text, truncated: truncated.truncated };
}

export const magpieSkillPaths = {
  instructions: MAGPIE_BUNDLE_INSTRUCTIONS_FILENAME,
  manifest: MAGPIE_BUNDLE_MANIFEST_FILENAME,
  pointer: MAGPIE_BUNDLE_POINTER_FILENAME,
  skillsDir: MAGPIE_BUNDLE_SKILLS_DIRNAME,
} as const;
