import path from "node:path";

import { ControlDb, type MagpiePolicyRecord } from "./db.js";
import {
  normalizeInstructionsActive,
  normalizeModelId,
  normalizeSkillAllowlist,
} from "./magpie-policy.js";

const USAGE = `Usage: pi-bot-policy <command> [options]

Commands:
  list                              List repositories with centralized policy
  show <owner/repo>                 Show the stored policy record
  set <owner/repo> [options]        Create or replace a repository policy
  audit <owner/repo> [--limit N]    Show recent audit entries

set options:
  --enable | --disable              Enrollment state for the repository
  --model <id>                      Model override (omit to keep the current value)
  --clear-model                     Remove the model override (inherit the global default)
  --skills <a,b,c>                  Skill allowlist; "*" allows every skill, "none" denies all
  --instructions <id>               Preferred Magpie instruction set
  --clear-instructions              Remove the instruction-set preference
  --actor <login>                   Required audit actor (defaults to PI_BOT_POLICY_ACTOR)

Environment:
  DATA_DIR                          Control-plane data directory (default /data)
`;

interface ParsedArgs {
  readonly positionals: string[];
  readonly flags: Map<string, string | true>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { positionals, flags };
}

function requireRepo(positionals: readonly string[]): string {
  const repo = positionals[1]?.trim().toLowerCase();
  if (!repo || !/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(repo)) {
    throw new Error("Expected a repository argument in `owner/repo` form");
  }
  return repo;
}

function stringFlag(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) return undefined;
  if (value === true) throw new Error(`Flag --${name} requires a value`);
  return value;
}

function printPolicy(record: MagpiePolicyRecord): void {
  console.log(JSON.stringify(record, null, 2));
}

function parseSkills(raw: string): readonly string[] | null {
  const trimmed = raw.trim();
  if (trimmed === "*") return null;
  if (trimmed === "none" || trimmed.length === 0) return [];
  return normalizeSkillAllowlist(
    trimmed
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
}

function formatSkills(skills: readonly string[] | null): string {
  if (skills === null) return "*";
  return skills.length > 0 ? skills.join(",") : "none";
}

/** Administrative entry point for control-plane Magpie policy. Requires local DATA_DIR access. */
export function runPolicyCli(argv: readonly string[]): number {
  const { positionals, flags } = parseArgs(argv);
  const command = positionals[0];
  if (!command || command === "help" || flags.has("help")) {
    console.log(USAGE);
    return command ? 0 : 1;
  }

  const dataDir = path.resolve(process.env.DATA_DIR?.trim() || "/data");
  const db = new ControlDb(dataDir, { recoverJobs: false });
  try {
    switch (command) {
      case "list": {
        const records = db.listMagpiePolicies();
        if (records.length === 0) {
          console.log("No centralized Magpie policies stored.");
          return 0;
        }
        for (const record of records) {
          console.log(
            [
              record.repoFullName,
              record.enabled ? "enabled" : "disabled",
              `v${record.version}`,
              `model=${record.modelOverride ?? "(default)"}`,
              `skills=${formatSkills(record.allowedSkills)}`,
              `updatedBy=${record.updatedBy}`,
            ].join("\t"),
          );
        }
        return 0;
      }

      case "show": {
        const repo = requireRepo(positionals);
        const record = db.getMagpiePolicy(repo);
        console.log(
          record
            ? JSON.stringify(record, null, 2)
            : `${repo} has no centralized policy (uses global defaults).`,
        );
        return 0;
      }

      case "audit": {
        const repo = requireRepo(positionals);
        const limitRaw = stringFlag(flags, "limit");
        const parsed = limitRaw ? Number.parseInt(limitRaw, 10) : 20;
        const entries = db.listMagpiePolicyAudit(repo, Number.isFinite(parsed) ? parsed : 20);
        if (entries.length === 0) {
          console.log(`No audit entries for ${repo}.`);
          return 0;
        }
        for (const entry of entries) {
          console.log(
            `#${entry.id} v${entry.version} ${entry.createdAt} ${entry.actor} ` +
              `${entry.before ? "update" : "create"} ` +
              `enabled=${entry.after.enabled} ` +
              `model=${entry.after.modelOverride ?? "(default)"} ` +
              `skills=${formatSkills(entry.after.allowedSkills)}`,
          );
        }
        return 0;
      }

      case "set": {
        const repo = requireRepo(positionals);
        const actor =
          stringFlag(flags, "actor") ?? process.env.PI_BOT_POLICY_ACTOR?.trim() ?? "";
        if (!actor) {
          throw new Error("Policy changes require an audit actor: pass --actor <login>");
        }

        const existing = db.getMagpiePolicy(repo);
        const enabled = flags.has("enable")
          ? true
          : flags.has("disable")
            ? false
            : (existing?.enabled ?? true);

        const modelFlag = stringFlag(flags, "model");
        const modelOverride = flags.has("clear-model")
          ? null
          : modelFlag !== undefined
            ? normalizeModelId(modelFlag)
            : (existing?.modelOverride ?? null);

        const skillsFlag = stringFlag(flags, "skills");
        const allowedSkills =
          skillsFlag !== undefined ? parseSkills(skillsFlag) : (existing?.allowedSkills ?? null);

        const instructionsFlag = stringFlag(flags, "instructions");
        const instructionsActive = flags.has("clear-instructions")
          ? null
          : instructionsFlag !== undefined
            ? normalizeInstructionsActive(instructionsFlag)
            : (existing?.instructionsActive ?? null);

        printPolicy(
          db.upsertMagpiePolicy({
            repoFullName: repo,
            enabled,
            modelOverride,
            allowedSkills,
            instructionsActive,
            updatedBy: actor,
          }),
        );
        return 0;
      }

      default:
        throw new Error(`Unknown command "${command}"`);
    }
  } finally {
    db.close();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]).endsWith("policy-cli.js");

if (invokedDirectly) {
  try {
    process.exitCode = runPolicyCli(process.argv.slice(2));
  } catch (error) {
    console.error(`pi-bot-policy: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
