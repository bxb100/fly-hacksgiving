import fs from "node:fs/promises";
import path from "node:path";

import type {
  BootstrapRailpackPayload,
  MaterializePayload,
  RunnerTaskPayload,
} from "../shared/protocol.js";
import { executeAgentTask } from "./agent.js";
import { cloneBaseRepo } from "./git-workspace.js";
import { runRailpackBootstrap } from "./railpack.js";

async function readJsonFile<T>(filePath: string): Promise<T> {
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw) as T;
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

async function main(): Promise<void> {
  const [subcommand, payloadPath, outputPath] = process.argv.slice(2);
  if (!subcommand || !payloadPath) {
    console.error("Usage: runner.mjs <materialize|bootstrap-railpack|run-task> <payload.json> [output.json]");
    process.exit(2);
  }

  if (subcommand === "materialize") {
    const payload = await readJsonFile<MaterializePayload>(payloadPath);
    const githubToken = process.env.GITHUB_TOKEN ?? "";
    const result = await cloneBaseRepo({
      owner: payload.owner,
      repo: payload.repo,
      ref: payload.ref,
      destDir: payload.destDir,
      ...(githubToken ? { token: githubToken } : {}),
      ...(payload.remoteUrl ? { remoteUrl: payload.remoteUrl } : {}),
      ...(payload.gitIdentity ? { gitIdentity: payload.gitIdentity } : {}),
    });
    if (outputPath) {
      await writeJsonFile(outputPath, result);
    } else {
      console.log(JSON.stringify(result));
    }
    return;
  }

  if (subcommand === "bootstrap-railpack") {
    const payload = await readJsonFile<BootstrapRailpackPayload>(payloadPath);
    const result = await runRailpackBootstrap({
      repoDir: payload.repoDir,
      outDir: payload.outDir,
      ...(payload.runBuild !== undefined ? { runBuild: payload.runBuild } : {}),
    });
    if (outputPath) {
      await writeJsonFile(outputPath, result);
    } else {
      console.log(JSON.stringify(result));
    }
    return;
  }

  if (subcommand === "run-task") {
    const payload = await readJsonFile<RunnerTaskPayload>(payloadPath);
    const apiKey = process.env.MAGPIE_GATEWAY_KEY ?? "";
    const githubToken = process.env.GITHUB_TOKEN ?? "";
    try {
      const result = await executeAgentTask(payload, {
        magpieGatewayKey: apiKey,
        ...(githubToken ? { githubToken } : {}),
      });
      await writeJsonFile(payload.outputPath, result);
      if (!result.success) {
        process.exitCode = 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await writeJsonFile(payload.outputPath, {
        success: false,
        response: message,
        error: message,
      });
      process.exitCode = 1;
    }
    return;
  }

  console.error(`Unknown runner subcommand: ${subcommand}`);
  process.exit(2);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
