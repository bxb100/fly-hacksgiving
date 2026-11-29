import fs from "node:fs/promises";
import path from "node:path";

const CONTEXT_FILENAMES = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"] as const;
const MAX_CONTEXT_BYTES = 65_536;

export interface LoadedContextFile {
  readonly relativePath: string;
  readonly content: string;
}

export interface MagpieSyncedSkillMeta {
  readonly name: string;
  readonly note?: string;
  readonly path: string;
}

export interface LoadedMagpieContext {
  readonly instructions?: string;
  readonly skills: readonly MagpieSyncedSkillMeta[];
}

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

/**
 * Load Magpie global instructions (`AGENTS.md`) and synced skill manifest
 * written into the Sprite's `/opt/pi-bot/magpie/` directory.
 */
export async function loadMagpieContext(
  magpieDir: string,
  maxBytes = 32_768,
): Promise<LoadedMagpieContext> {
  let instructions: string | undefined;
  try {
    const raw = await fs.readFile(path.join(magpieDir, "AGENTS.md"), "utf8");
    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength > maxBytes) {
      instructions = `${buf.subarray(0, maxBytes).toString("utf8")}\n\n[Truncated at ${maxBytes} bytes]`;
    } else if (raw.trim().length > 0) {
      instructions = raw.trim();
    }
  } catch {
    instructions = undefined;
  }

  let skills: MagpieSyncedSkillMeta[] = [];
  try {
    const rawManifest = await fs.readFile(path.join(magpieDir, "manifest.json"), "utf8");
    const parsed = JSON.parse(rawManifest) as {
      skills?: Array<{ name?: string; note?: string; path?: string }>;
    };
    skills = (parsed.skills ?? [])
      .filter((s): s is { name: string; note?: string; path: string } =>
        typeof s.name === "string" && typeof s.path === "string",
      )
      .map((s) => ({
        name: s.name,
        ...(s.note ? { note: s.note } : {}),
        path: s.path,
      }));
  } catch {
    skills = [];
  }

  return {
    ...(instructions ? { instructions } : {}),
    skills,
  };
}
