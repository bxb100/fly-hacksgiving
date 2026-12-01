import path from "node:path";

import type { MagpieLibrarySnapshot, MagpieRemoteClient } from "../shared/magpie-client.js";
import {
  MAGPIE_BUNDLE_DIRNAME,
  MAGPIE_BUNDLE_INSTRUCTIONS_FILENAME,
  MAGPIE_BUNDLE_KEEP_VERSIONS,
  MAGPIE_BUNDLE_MANIFEST_FILENAME,
  MAGPIE_BUNDLE_POINTER_FILENAME,
  MAGPIE_BUNDLE_SCHEMA_VERSION,
  MAGPIE_BUNDLE_SKILLS_DIRNAME,
  coerceMagpieBundleManifest,
  coerceMagpieBundlePointer,
  isSafeMagpieSkillName,
  normalizeBundleRelativePath,
  sha256Hex,
  type MagpieBundleManifest,
  type MagpieBundlePointer,
  type MagpieBundleSkillEntry,
  type MagpieBundleSource,
} from "../shared/magpie-bundle.js";
import { applySkillAllowlist, type EffectiveMagpiePolicy } from "./magpie-policy.js";
import type { SpriteInstance } from "./sprites.js";

export interface MagpieBundleLimits {
  /** Maximum total bytes of instructions plus selected skill files. */
  readonly maxBytes: number;
  /** Maximum number of files in one bundle. */
  readonly maxFiles: number;
  /** Maximum bytes for a single skill file. */
  readonly maxFileBytes: number;
}

export const DEFAULT_MAGPIE_BUNDLE_LIMITS: MagpieBundleLimits = {
  maxBytes: 16 * 1024 * 1024,
  maxFiles: 512,
  maxFileBytes: 1024 * 1024,
};

/** What a task does when the library cannot be fetched or validated. */
export type MagpieBundleFallback = "last-known-good" | "fail";

export function parseMagpieBundleFallback(raw: string | undefined): MagpieBundleFallback {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === "last-known-good" || normalized === "last_known_good") {
    return "last-known-good";
  }
  if (normalized === "fail" || normalized === "fail-closed") {
    return "fail";
  }
  throw new Error(
    `Unsupported MAGPIE_BUNDLE_FALLBACK "${raw}" (expected "last-known-good" or "fail")`,
  );
}

export type MagpieBundleErrorCode = "invalid_bundle" | "bundle_unavailable";

export class MagpieBundleError extends Error {
  readonly code: MagpieBundleErrorCode;

  constructor(code: MagpieBundleErrorCode, message: string) {
    super(message);
    this.name = "MagpieBundleError";
    this.code = code;
  }
}

export interface ValidatedBundleFile {
  /** Relative to the skill directory, for example `SKILL.md` or `scripts/run.sh`. */
  readonly relPath: string;
  readonly content: Buffer;
  readonly exec: boolean;
}

export interface ValidatedBundleSkill {
  readonly name: string;
  readonly note?: string;
  readonly files: readonly ValidatedBundleFile[];
}

export interface ValidatedBundle {
  readonly instructionsActive: string;
  readonly instructionsText: string;
  readonly skills: readonly ValidatedBundleSkill[];
  readonly missingSkills: readonly string[];
  readonly fileCount: number;
  readonly byteCount: number;
}

function bundleError(message: string): MagpieBundleError {
  return new MagpieBundleError("invalid_bundle", message);
}

/**
 * Validate a Magpie library snapshot before anything is written into a Sprite.
 *
 * Rejects unsafe relative paths, duplicated paths, malformed skill names, and bundles that
 * exceed the configured file/byte budgets. Executable entries are restricted to validated
 * files so a library cannot mark arbitrary paths as 0755.
 */
export function validateLibraryBundle(
  snapshot: Pick<
    MagpieLibrarySnapshot,
    "etag" | "instructionsActive" | "instructionsText" | "skills"
  >,
  allowedSkills: readonly string[] | null,
  limits: MagpieBundleLimits = DEFAULT_MAGPIE_BUNDLE_LIMITS,
): ValidatedBundle {
  const selection = applySkillAllowlist(snapshot, allowedSkills);
  const instructionsText = snapshot.instructionsText.trim();

  let fileCount = 0;
  let byteCount = 0;
  const accountFor = (bytes: number): void => {
    fileCount += 1;
    byteCount += bytes;
    if (fileCount > limits.maxFiles) {
      throw bundleError(`Magpie bundle exceeds ${limits.maxFiles} files`);
    }
    if (byteCount > limits.maxBytes) {
      throw bundleError(`Magpie bundle exceeds ${limits.maxBytes} bytes`);
    }
  };

  if (instructionsText.length > 0) accountFor(Buffer.byteLength(instructionsText));

  const skills: ValidatedBundleSkill[] = [];
  const seen = new Set<string>();
  for (const skill of selection.skills) {
    const name = skill.name.trim();
    if (!isSafeMagpieSkillName(name)) {
      throw bundleError(`Invalid Magpie skill name "${skill.name}"`);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const execPaths = new Set<string>();
    for (const raw of skill.exec) {
      const normalized = normalizeBundleRelativePath(raw.replace(/^\.\//, ""));
      if (normalized) execPaths.add(normalized);
    }

    const files: ValidatedBundleFile[] = [];
    const paths = new Set<string>();
    for (const [rawPath, content] of Object.entries(skill.files)) {
      const relPath = normalizeBundleRelativePath(rawPath);
      if (!relPath) {
        throw bundleError(
          `Rejected unsafe Magpie skill path "${rawPath}" in skill "${name}"`,
        );
      }
      if (paths.has(relPath)) {
        throw bundleError(`Duplicate Magpie skill path "${relPath}" in skill "${name}"`);
      }
      paths.add(relPath);
      if (content.byteLength > limits.maxFileBytes) {
        throw bundleError(
          `Magpie skill file "${name}/${relPath}" exceeds ${limits.maxFileBytes} bytes`,
        );
      }
      accountFor(content.byteLength);
      files.push({ relPath, content, exec: execPaths.has(relPath) });
    }
    files.sort((a, b) => a.relPath.localeCompare(b.relPath));
    skills.push({ name, ...(skill.note ? { note: skill.note } : {}), files });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));

  return {
    instructionsActive: snapshot.instructionsActive,
    instructionsText,
    skills,
    missingSkills: selection.missing,
    fileCount,
    byteCount,
  };
}

/** Stable digest over policy, library revision, and the validated file contents. */
export function computeBundleDigest(
  bundle: ValidatedBundle,
  policy: EffectiveMagpiePolicy,
  etag: string,
): string {
  const payload = {
    schemaVersion: MAGPIE_BUNDLE_SCHEMA_VERSION,
    policyFingerprint: policy.fingerprint,
    etag,
    instructionsActive: bundle.instructionsActive,
    instructionsSha256:
      bundle.instructionsText.length > 0 ? sha256Hex(bundle.instructionsText) : null,
    skills: bundle.skills.map((skill) => ({
      name: skill.name,
      note: skill.note ?? null,
      files: skill.files.map((file) => ({
        path: file.relPath,
        sha256: sha256Hex(file.content),
        exec: file.exec,
      })),
    })),
    missingSkills: [...bundle.missingSkills].sort(),
  };
  return sha256Hex(JSON.stringify(payload)).slice(0, 16);
}

function skillEntry(skill: ValidatedBundleSkill): MagpieBundleSkillEntry {
  const dir = `${MAGPIE_BUNDLE_SKILLS_DIRNAME}/${skill.name}`;
  const files = skill.files.map((file) => `${dir}/${file.relPath}`);
  const skillMd = skill.files.find((file) => file.relPath === "SKILL.md");
  return {
    name: skill.name,
    ...(skill.note ? { note: skill.note } : {}),
    dir,
    skillMdPath: skillMd ? `${dir}/SKILL.md` : null,
    skillMdBytes: skillMd ? skillMd.content.byteLength : 0,
    skillMdSha256: skillMd ? sha256Hex(skillMd.content) : null,
    files,
    exec: skill.files.filter((file) => file.exec).map((file) => `${dir}/${file.relPath}`),
  };
}

function buildManifest(params: {
  readonly bundle: ValidatedBundle;
  readonly policy: EffectiveMagpiePolicy;
  readonly etag: string;
  readonly digest: string;
  readonly fetchedAt: string;
  readonly source: MagpieBundleSource;
}): MagpieBundleManifest {
  const hasInstructions = params.bundle.instructionsText.length > 0;
  return {
    schemaVersion: MAGPIE_BUNDLE_SCHEMA_VERSION,
    digest: params.digest,
    etag: params.etag,
    instructionsActive: params.bundle.instructionsActive,
    instructionsPath: hasInstructions ? MAGPIE_BUNDLE_INSTRUCTIONS_FILENAME : null,
    instructionsBytes: hasInstructions ? Buffer.byteLength(params.bundle.instructionsText) : 0,
    instructionsSha256: hasInstructions ? sha256Hex(params.bundle.instructionsText) : null,
    skills: params.bundle.skills.map(skillEntry),
    missingSkills: [...params.bundle.missingSkills],
    policy: {
      mode: params.policy.mode,
      version: params.policy.version,
      fingerprint: params.policy.fingerprint,
      allowedSkills:
        params.policy.allowedSkills === null ? null : [...params.policy.allowedSkills],
    },
    fetchedAt: params.fetchedAt,
    source: params.source,
  };
}

interface BundleFileEntry {
  readonly path: string;
  readonly mode: number;
  readonly content: Buffer;
}

function bundleFileEntries(
  manifest: MagpieBundleManifest,
  bundle: ValidatedBundle,
): BundleFileEntry[] {
  const entries: BundleFileEntry[] = [];
  if (manifest.instructionsPath && bundle.instructionsText.length > 0) {
    entries.push({
      path: MAGPIE_BUNDLE_INSTRUCTIONS_FILENAME,
      mode: 0o644,
      content: Buffer.from(bundle.instructionsText, "utf8"),
    });
  }
  for (const skill of bundle.skills) {
    for (const file of skill.files) {
      entries.push({
        path: `${MAGPIE_BUNDLE_SKILLS_DIRNAME}/${skill.name}/${file.relPath}`,
        mode: file.exec ? 0o755 : 0o644,
        content: file.content,
      });
    }
  }
  entries.push({
    path: MAGPIE_BUNDLE_MANIFEST_FILENAME,
    mode: 0o644,
    content: Buffer.from(JSON.stringify(manifest, null, 2), "utf8"),
  });
  return entries;
}

export interface ActiveMagpieBundle {
  readonly pointer: MagpieBundlePointer;
  readonly manifest: MagpieBundleManifest;
}

/**
 * Read the active bundle pointer plus its manifest. Any inconsistency (missing directory,
 * manifest digest mismatch, unparsable JSON) is reported as "no usable cache" so callers fall
 * back to a fresh fetch instead of serving questionable content.
 */
export async function readActiveMagpieBundle(
  sprite: Pick<SpriteInstance, "readFile">,
  magpieDir: string,
): Promise<ActiveMagpieBundle | null> {
  const pointerRaw = await sprite
    .readFile(`${magpieDir}/${MAGPIE_BUNDLE_POINTER_FILENAME}`)
    .catch(() => null);
  if (!pointerRaw) return null;

  let pointerJson: unknown;
  try {
    pointerJson = JSON.parse(pointerRaw.toString("utf8"));
  } catch {
    return null;
  }
  const pointer = coerceMagpieBundlePointer(pointerJson, magpieDir);
  if (!pointer) return null;

  const manifestRaw = await sprite
    .readFile(`${pointer.bundleDir}/${MAGPIE_BUNDLE_MANIFEST_FILENAME}`)
    .catch(() => null);
  if (!manifestRaw) return null;

  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(manifestRaw.toString("utf8"));
  } catch {
    return null;
  }
  const manifest = coerceMagpieBundleManifest(manifestJson);
  if (!manifest || manifest.digest !== pointer.digest) return null;
  if (manifest.policy.fingerprint !== pointer.policyFingerprint) return null;

  return { pointer, manifest };
}

async function execChecked(sprite: Pick<SpriteInstance, "exec">, command: string): Promise<void> {
  const result = await sprite.exec(command);
  if (result.exitCode !== 0) {
    throw new MagpieBundleError(
      "bundle_unavailable",
      `Sprite bundle command failed (${result.exitCode}): ${result.stderr || result.stdout || command}`,
    );
  }
}

let stagingCounter = 0;

function uniqueSuffix(): string {
  stagingCounter += 1;
  return `${process.pid}-${Date.now().toString(36)}-${stagingCounter}`;
}

export interface MaterializeBundleParams {
  readonly sprite: SpriteInstance;
  readonly magpieDir: string;
  readonly bundle: ValidatedBundle;
  readonly policy: EffectiveMagpiePolicy;
  readonly etag: string;
  readonly fetchedAt: string;
  readonly source?: MagpieBundleSource;
}

/**
 * Write an immutable, content-addressed bundle and atomically switch `current.json` to it.
 *
 * Files are written into a staging directory first, so a failed transfer or write leaves the
 * previously active bundle untouched. Prior versions are pruned only after the new pointer is
 * live, and `current.json` is replaced with a rename so a reader never sees a half-written
 * pointer.
 */
export async function materializeMagpieBundle(
  params: MaterializeBundleParams,
): Promise<{ pointer: MagpieBundlePointer; manifest: MagpieBundleManifest }> {
  const magpieDir = params.magpieDir.replace(/\/+$/, "");
  const bundlesDir = `${magpieDir}/${MAGPIE_BUNDLE_DIRNAME}`;
  const digest = computeBundleDigest(params.bundle, params.policy, params.etag);
  const manifest = buildManifest({
    bundle: params.bundle,
    policy: params.policy,
    etag: params.etag,
    digest,
    fetchedAt: params.fetchedAt,
    source: params.source ?? "fresh",
  });

  const suffix = uniqueSuffix();
  const stagingDir = `${bundlesDir}/.staging-${digest}-${suffix}`;
  const finalDir = `${bundlesDir}/${digest}`;
  const pointerTmpPath = `${magpieDir}/.current.json.${suffix}.tmp`;

  await execChecked(
    params.sprite,
    ["set -euo pipefail", `rm -rf '${stagingDir}'`, `mkdir -p '${stagingDir}'`].join("\n"),
  );
  try {
    // The manifest is written last: a staging directory without it is never a valid bundle.
    for (const entry of bundleFileEntries(manifest, params.bundle)) {
      await params.sprite.writeFile(`${stagingDir}/${entry.path}`, entry.content, entry.mode);
    }
    await execChecked(
      params.sprite,
      ["set -euo pipefail", `rm -rf '${finalDir}'`, `mv '${stagingDir}' '${finalDir}'`].join("\n"),
    );
  } catch (error) {
    await params.sprite.exec(`rm -rf '${stagingDir}'`).catch(() => undefined);
    throw error;
  }

  const pointer: MagpieBundlePointer = {
    schemaVersion: MAGPIE_BUNDLE_SCHEMA_VERSION,
    digest,
    bundleDir: finalDir,
    etag: params.etag,
    fetchedAt: params.fetchedAt,
    policyFingerprint: params.policy.fingerprint,
    policyVersion: params.policy.version,
    source: params.source ?? "fresh",
    createdAt: new Date().toISOString(),
  };

  await params.sprite.writeFile(pointerTmpPath, JSON.stringify(pointer, null, 2), 0o644);
  try {
    await execChecked(
      params.sprite,
      [
        "set -euo pipefail",
        `mv -f '${pointerTmpPath}' '${magpieDir}/${MAGPIE_BUNDLE_POINTER_FILENAME}'`,
      ].join("\n"),
    );
  } catch (error) {
    await params.sprite.exec(`rm -f '${pointerTmpPath}'`).catch(() => undefined);
    throw error;
  }

  await pruneBundles(params.sprite, bundlesDir, digest);
  return { pointer, manifest };
}

/**
 * Bound the number of retained bundles. The current bundle is never removed, and pruning is
 * best-effort: a failed `ls`/`rm` only costs disk space.
 */
export async function pruneBundles(
  sprite: Pick<SpriteInstance, "exec">,
  bundlesDir: string,
  currentDigest: string,
): Promise<void> {
  await sprite
    .exec(`find '${bundlesDir}' -maxdepth 1 -name '.staging-*' -mmin +60 -exec rm -rf {} +`)
    .catch(() => undefined);

  const listing = await sprite
    .exec(`ls -1dt -- '${bundlesDir}'/*/ 2>/dev/null || true`)
    .catch(() => null);
  if (!listing || listing.exitCode !== 0) return;

  const names = listing.stdout
    .split("\n")
    .map((line) => line.trim().replace(/\/+$/, ""))
    .filter((line) => line.length > 0)
    .map((line) => path.posix.basename(line))
    .filter((name) => name.length > 0 && !name.startsWith(".") && name !== currentDigest);

  const removable = names.slice(Math.max(1, MAGPIE_BUNDLE_KEEP_VERSIONS - 1));
  for (const name of removable.reverse()) {
    await sprite.exec(`rm -rf '${bundlesDir}/${name}'`).catch(() => undefined);
  }
}

function staleSecondsOf(fetchedAt: string, now: Date): number {
  const fetchedMs = Date.parse(fetchedAt);
  if (Number.isNaN(fetchedMs)) return 0;
  return Math.max(0, Math.round((now.getTime() - fetchedMs) / 1000));
}

export interface MagpieBundleState {
  readonly digest: string;
  readonly bundleDir: string;
  readonly etag: string;
  readonly instructionsActive: string;
  readonly fetchedAt: string;
  readonly source: MagpieBundleSource;
  readonly skills: readonly string[];
  readonly missingSkills: readonly string[];
  readonly policyFingerprint: string;
  readonly policyVersion: number;
  readonly staleSeconds?: number;
}

function stateOf(
  active: ActiveMagpieBundle,
  source: MagpieBundleSource,
  staleSeconds?: number,
): MagpieBundleState {
  return {
    digest: active.manifest.digest,
    bundleDir: active.pointer.bundleDir,
    etag: active.manifest.etag,
    instructionsActive: active.manifest.instructionsActive,
    fetchedAt: active.manifest.fetchedAt,
    source,
    skills: active.manifest.skills.map((skill) => skill.name),
    missingSkills: [...active.manifest.missingSkills],
    policyFingerprint: active.manifest.policy.fingerprint,
    policyVersion: active.manifest.policy.version,
    ...(staleSeconds !== undefined ? { staleSeconds } : {}),
  };
}

export interface EnsureMagpieBundleParams {
  readonly sprite: SpriteInstance;
  readonly magpieDir: string;
  readonly policy: EffectiveMagpiePolicy;
  /** Omitted when no gateway credential is available; an empty bundle is materialized instead. */
  readonly client?: Pick<MagpieRemoteClient, "fetchLibrary">;
  readonly fallback?: MagpieBundleFallback;
  readonly limits?: MagpieBundleLimits;
  readonly logEvent?: (event: string, fields: Record<string, unknown>) => void;
  /** Injectable clock for tests. */
  readonly now?: () => Date;
}

/**
 * Ensure the Sprite exposes an immutable Magpie bundle for this task.
 *
 * - Reuses the active bundle when the library answers `304 Not Modified` for its ETag.
 * - Materializes a new content-addressed bundle and atomically switches `current.json` otherwise.
 * - On fetch/validation/write failure keeps the last-known-good bundle when it was built under
 *   the same policy fingerprint. A policy change is never satisfied by a stale bundle because
 *   that would bypass a tightened allowlist, so the task either runs without central content
 *   (degraded, logged) or fails when `fallback` is `fail`.
 */
export async function ensureMagpieBundle(
  params: EnsureMagpieBundleParams,
): Promise<MagpieBundleState> {
  const magpieDir = params.magpieDir.replace(/\/+$/, "");
  const fallback = params.fallback ?? "last-known-good";
  const limits = params.limits ?? DEFAULT_MAGPIE_BUNDLE_LIMITS;
  const now = params.now ?? (() => new Date());
  const log = params.logEvent ?? (() => undefined);

  const active = await readActiveMagpieBundle(params.sprite, magpieDir).catch(() => null);
  const policyMatches = active?.manifest.policy.fingerprint === params.policy.fingerprint;
  const reusable = active && policyMatches ? active : null;

  const materializeEmpty = async (): Promise<MagpieBundleState> => {
    if (reusable && reusable.manifest.etag === "" && reusable.pointer.etag === "") {
      return stateOf(reusable, "cached");
    }
    const bundle: ValidatedBundle = {
      instructionsActive: params.policy.instructionsActive ?? "",
      instructionsText: "",
      skills: [],
      missingSkills: [],
      fileCount: 0,
      byteCount: 0,
    };
    const written = await materializeMagpieBundle({
      sprite: params.sprite,
      magpieDir,
      bundle,
      policy: params.policy,
      etag: "",
      fetchedAt: now().toISOString(),
      source: "empty",
    });
    return stateOf({ pointer: written.pointer, manifest: written.manifest }, "empty");
  };

  if (!params.client) {
    return await materializeEmpty();
  }

  try {
    const notModifiedEtag = reusable?.manifest.etag ?? "";
    const result = await params.client.fetchLibrary(notModifiedEtag || undefined);
    if (result.notModified) {
      if (!reusable) {
        throw new MagpieBundleError(
          "bundle_unavailable",
          "Magpie library answered 304 without a cached bundle for this repository",
        );
      }
      return stateOf(reusable, "cached");
    }

    const snapshot = result.snapshot;
    const bundle = validateLibraryBundle(snapshot, params.policy.allowedSkills, limits);
    const expectedDigest = computeBundleDigest(bundle, params.policy, snapshot.etag);
    if (active && active.manifest.digest === expectedDigest) {
      return stateOf(active, "cached");
    }

    const written = await materializeMagpieBundle({
      sprite: params.sprite,
      magpieDir,
      bundle,
      policy: params.policy,
      etag: snapshot.etag,
      fetchedAt: now().toISOString(),
    });
    log("magpie_bundle_materialized", {
      digest: written.pointer.digest,
      previousDigest: active?.pointer.digest ?? null,
      etag: snapshot.etag,
      policyVersion: params.policy.version,
      skills: written.manifest.skills.length,
      missingSkills: written.manifest.missingSkills,
      bytes: bundle.byteCount,
      files: bundle.fileCount,
    });
    return stateOf({ pointer: written.pointer, manifest: written.manifest }, "fresh");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A failed write is retried next task; a failed fetch falls back to the active bundle only
    // when it was produced under the same policy fingerprint.
    if (reusable && fallback === "last-known-good") {
      const staleSeconds = staleSecondsOf(reusable.manifest.fetchedAt, now());
      log("magpie_bundle_last_known_good", {
        digest: reusable.pointer.digest,
        etag: reusable.manifest.etag,
        staleSeconds,
        policyVersion: params.policy.version,
        reason: message,
      });
      return stateOf(reusable, "last-known-good", staleSeconds);
    }
    if (fallback === "last-known-good") {
      // No bundle was ever built for this policy, so there is nothing to fall back to. Match the
      // historical behaviour and run without central instructions/skills, but say so loudly so a
      // silent empty library never looks like a successful sync.
      log("magpie_bundle_degraded", {
        policyVersion: params.policy.version,
        previousDigest: active?.pointer.digest ?? null,
        policyMatched: Boolean(policyMatches),
        reason: message,
      });
      return await materializeEmpty();
    }
    log("magpie_bundle_unavailable", {
      policyVersion: params.policy.version,
      fallback,
      previousDigest: active?.pointer.digest ?? null,
      policyMatched: Boolean(policyMatches),
      reason: message,
    });
    if (error instanceof MagpieBundleError) throw error;
    throw new MagpieBundleError("bundle_unavailable", message);
  }
}
