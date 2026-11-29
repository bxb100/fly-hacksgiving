import { execFile as execFileCb, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type { BootstrapRailpackResult } from "../shared/protocol.js";

const execFile = promisify(execFileCb);

export interface RailpackCommand {
  readonly cmd?: string;
  readonly customName?: string;
  readonly path?: string;
  readonly name?: string;
  readonly mode?: number;
  readonly src?: string;
  readonly dest?: string;
  readonly image?: string;
}

export interface RailpackStep {
  readonly name: string;
  readonly commands?: readonly RailpackCommand[];
  readonly assets?: Readonly<Record<string, string>>;
  readonly variables?: Readonly<Record<string, string>>;
}

export interface RailpackPlan {
  readonly steps: readonly RailpackStep[];
  readonly deploy?: {
    readonly startCommand?: string;
    readonly variables?: Readonly<Record<string, string>>;
    readonly paths?: readonly string[];
  };
}

export interface CommandRunnerResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ShellRunner = (
  command: string,
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
  },
) => Promise<CommandRunnerResult>;

export interface ExecuteRailpackOptions {
  readonly repoDir: string;
  readonly outDir: string;
  readonly runBuild?: boolean;
  readonly baseEnv?: Record<string, string | undefined>;
  readonly shellRunner?: ShellRunner;
}

function defaultShellRunner(
  command: string,
  options: { readonly cwd: string; readonly env: Record<string, string> },
): Promise<CommandRunnerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-lc", command], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

export function parseRailpackPlan(rawJson: string): RailpackPlan {
  const parsed: unknown = JSON.parse(rawJson);
  if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as RailpackPlan).steps)) {
    throw new Error("Invalid railpack-plan.json: missing `steps` array");
  }
  return parsed as RailpackPlan;
}

function classifyCommand(cmd: RailpackCommand): "exec" | "globalPath" | "file" | "copy" | "unknown" {
  if (typeof cmd.cmd === "string") return "exec";
  if (typeof cmd.path === "string" && typeof cmd.name === "string") return "file";
  if (typeof cmd.path === "string" && cmd.name === undefined) return "globalPath";
  if (typeof cmd.src === "string" && typeof cmd.dest === "string") return "copy";
  return "unknown";
}

function shouldRunStep(stepName: string, runBuild: boolean): boolean {
  const normalized = stepName.trim().toLowerCase();
  if (normalized === "build" && !runBuild) {
    return false;
  }
  return true;
}

function normalizeExecForSprite(cmd: string, isRoot: boolean): string {
  const trimmed = cmd.trim();
  if (!isRoot && /(?:^|\s|&&|;)(?:apt-get|apt)\s+/.test(trimmed) && !trimmed.startsWith("sudo ")) {
    return trimmed.replace(/(apt-get|apt)\s+/g, "sudo DEBIAN_FRONTEND=noninteractive $1 ");
  }
  return trimmed;
}

function escapeShellSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Execute a `railpack-plan.json` natively inside a Fly Sprite microVM without Docker/BuildKit.
 */
export async function executeRailpackPlan(
  plan: RailpackPlan,
  options: ExecuteRailpackOptions,
): Promise<BootstrapRailpackResult> {
  const shellRunner = options.shellRunner ?? defaultShellRunner;
  const baseEnv = options.baseEnv ?? process.env;
  const isRoot = typeof process.getuid === "function" ? process.getuid() === 0 : false;

  const extraPaths: string[] = [];
  const accumulatedVars: Record<string, string> = {};
  const initialPath = baseEnv.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const miseShims = path.join(baseEnv.HOME ?? "/root", ".local/share/mise/shims");
  extraPaths.push(miseShims);

  const buildCurrentEnv = (stepVars?: Readonly<Record<string, string>>): Record<string, string> => {
    const cleanBase: Record<string, string> = {};
    for (const [k, v] of Object.entries(baseEnv)) {
      if (typeof v === "string") cleanBase[k] = v;
    }
    const mergedPath = [...new Set([...extraPaths, ...initialPath.split(":")])].join(":");
    return {
      ...cleanBase,
      ...accumulatedVars,
      ...(stepVars ?? {}),
      DEBIAN_FRONTEND: "noninteractive",
      PATH: mergedPath,
    };
  };

  const executedSteps: string[] = [];

  for (const step of plan.steps) {
    if (!shouldRunStep(step.name, options.runBuild ?? false)) {
      continue;
    }

    if (step.variables) {
      Object.assign(accumulatedVars, step.variables);
    }

    for (const cmd of step.commands ?? []) {
      const kind = classifyCommand(cmd);

      if (kind === "globalPath" && cmd.path) {
        extraPaths.unshift(cmd.path);
        continue;
      }

      if (kind === "file" && cmd.path && cmd.name) {
        const content = step.assets?.[cmd.name];
        if (typeof content !== "string") {
          continue;
        }
        const targetDir = path.isAbsolute(cmd.path)
          ? cmd.path
          : path.resolve(options.repoDir, cmd.path);
        const targetFile = path.join(targetDir, cmd.name);
        await fs.mkdir(path.dirname(targetFile), { recursive: true });
        await fs.writeFile(targetFile, content, {
          mode: typeof cmd.mode === "number" ? cmd.mode : 0o644,
        });
        continue;
      }

      if (kind === "copy" && cmd.src && cmd.dest) {
        if (cmd.image) {
          // OCI image copies are not applicable inside a native Sprite VM.
          continue;
        }
        const srcAbs = path.isAbsolute(cmd.src) ? cmd.src : path.resolve(options.repoDir, cmd.src);
        const destAbs = path.isAbsolute(cmd.dest) ? cmd.dest : path.resolve(options.repoDir, cmd.dest);
        if (srcAbs !== destAbs) {
          await fs.mkdir(path.dirname(destAbs), { recursive: true });
          await fs.cp(srcAbs, destAbs, { recursive: true }).catch(() => undefined);
        }
        continue;
      }

      if (kind === "exec" && cmd.cmd) {
        const prepared = normalizeExecForSprite(cmd.cmd, isRoot);
        const result = await shellRunner(prepared, {
          cwd: options.repoDir,
          env: buildCurrentEnv(step.variables),
        });
        if (result.exitCode !== 0) {
          throw new Error(
            `Railpack step "${step.name}" command failed (${result.exitCode}): ${prepared}\n${result.stderr || result.stdout}`,
          );
        }
      }
    }

    executedSteps.push(step.name);
  }

  if (plan.deploy?.paths) {
    for (const p of [...plan.deploy.paths].reverse()) {
      extraPaths.unshift(p);
    }
  }
  if (plan.deploy?.variables) {
    Object.assign(accumulatedVars, plan.deploy.variables);
  }

  await fs.mkdir(options.outDir, { recursive: true });
  const envJsonPath = path.join(options.outDir, "env.json");
  const envShPath = path.join(options.outDir, "env.sh");
  const planPath = path.join(options.outDir, "railpack-plan.json");

  const finalPath = [...new Set([...extraPaths, ...initialPath.split(":")])].join(":");
  const exportedEnv: Record<string, string> = {
    ...accumulatedVars,
    PATH: finalPath,
  };

  await fs.writeFile(envJsonPath, JSON.stringify(exportedEnv, null, 2), "utf8");
  const shLines = [
    "#!/usr/bin/env bash",
    ...Object.entries(exportedEnv).map(([k, v]) => `export ${k}=${escapeShellSingle(v)}`),
    "",
  ];
  await fs.writeFile(envShPath, shLines.join("\n"), { mode: 0o755 });

  return {
    planPath,
    envJsonPath,
    envShPath,
    executedSteps,
  };
}

async function listUntrackedPaths(repoDir: string): Promise<string[]> {
  try {
    const { stdout } = await execFile(
      "git",
      ["status", "--porcelain", "-z", "--untracked-files=normal"],
      { cwd: repoDir, maxBuffer: 16 * 1024 * 1024 },
    );
    const paths: string[] = [];
    for (const token of stdout.split("\0")) {
      if (token.startsWith("?? ") && token.length > 3) {
        paths.push(token.slice(3));
      }
    }
    return paths;
  } catch {
    return [];
  }
}

async function excludePathsInLocalGit(repoDir: string, newPaths: readonly string[]): Promise<void> {
  if (newPaths.length === 0) return;
  const excludePath = path.join(repoDir, ".git", "info", "exclude");
  try {
    await fs.stat(path.join(repoDir, ".git"));
  } catch {
    return;
  }

  await fs.mkdir(path.dirname(excludePath), { recursive: true });
  const existing = await fs.readFile(excludePath, "utf8").catch(() => "");
  const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const toAppend = newPaths
    .map((p) => (p.startsWith("/") ? p : `/${p}`))
    .filter((entry) => !existingLines.has(entry));
  if (toAppend.length === 0) return;

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  const block = `${prefix}# pi-bot railpack bootstrap\n${toAppend.join("\n")}\n`;
  await fs.appendFile(excludePath, block, "utf8");
}

/**
 * Run `railpack prepare` on `repoDir`, save `railpack-plan.json`, and execute it natively.
 */
export async function runRailpackBootstrap(options: {
  readonly repoDir: string;
  readonly outDir: string;
  readonly runBuild?: boolean;
}): Promise<BootstrapRailpackResult> {
  await fs.mkdir(options.outDir, { recursive: true });
  const planPath = path.join(options.outDir, "railpack-plan.json");
  const infoPath = path.join(options.outDir, "railpack-info.json");

  const untrackedBefore = new Set(await listUntrackedPaths(options.repoDir));

  await execFile(
    "railpack",
    ["prepare", options.repoDir, "--plan-out", planPath, "--info-out", infoPath],
    {
      cwd: options.repoDir,
      maxBuffer: 16 * 1024 * 1024,
    },
  );

  const rawPlan = await fs.readFile(planPath, "utf8");
  const plan = parseRailpackPlan(rawPlan);
  const result = await executeRailpackPlan(plan, {
    repoDir: options.repoDir,
    outDir: options.outDir,
    ...(options.runBuild !== undefined ? { runBuild: options.runBuild } : {}),
  });

  const untrackedAfter = await listUntrackedPaths(options.repoDir);
  const newUntracked = untrackedAfter.filter((p) => !untrackedBefore.has(p));
  await excludePathsInLocalGit(options.repoDir, newUntracked);

  return result;
}
