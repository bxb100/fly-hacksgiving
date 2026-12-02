import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { executeRailpackPlan, parseRailpackPlan } from "../../src/runner/railpack.js";

describe("Railpack native plan executor", () => {
  it("executes file, globalPath, exec, and local copy steps and exports env.json/env.sh", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-railpack-"));
    const repoDir = path.join(tmpDir, "repo");
    const outDir = path.join(tmpDir, "out");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, "package.json"), '{"name":"demo"}\n', "utf8");

    const plan = parseRailpackPlan(
      JSON.stringify({
        steps: [
          {
            name: "packages:mise",
            assets: {
              "mise.toml": '[tools]\nnode = "24"\n',
            },
            commands: [
              { path: "/tmp/mise-assets", name: "mise.toml" },
              { cmd: "mise install" },
              { path: "/custom/mise/shims" },
            ],
          },
          {
            name: "install",
            variables: {
              CI: "true",
            },
            commands: [
              { cmd: "npm ci" },
              { src: "package.json", dest: "package.copy.json" },
              { image: "ghcr.io/railwayapp/railpack-builder", src: "/app", dest: "/out" },
            ],
          },
          {
            name: "build",
            commands: [{ cmd: "npm run build" }],
          },
        ],
        deploy: {
          paths: ["/app/node_modules/.bin"],
          variables: { NODE_ENV: "production" },
        },
      }),
    );

    const ranCommands: Array<{ cmd: string; pathEnv: string; ci?: string }> = [];
    const result = await executeRailpackPlan(plan, {
      repoDir,
      outDir,
      runBuild: false,
      baseEnv: {
        HOME: tmpDir,
        PATH: "/usr/bin:/bin",
      },
      shellRunner: async (cmd, opts) => {
        ranCommands.push({
          cmd,
          pathEnv: opts.env.PATH ?? "",
          ...(opts.env.CI !== undefined ? { ci: opts.env.CI } : {}),
        });
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    });

    expect(result.executedSteps).toEqual(["packages:mise", "install"]);
    expect(ranCommands.map((c) => c.cmd)).toEqual(["mise install", "npm ci"]);
    expect(ranCommands[1]?.pathEnv).toContain("/custom/mise/shims");
    expect(ranCommands[1]?.ci).toBe("true");

    const copied = await fs.readFile(path.join(repoDir, "package.copy.json"), "utf8");
    expect(copied).toBe('{"name":"demo"}\n');

    const envJson = JSON.parse(await fs.readFile(result.envJsonPath, "utf8")) as Record<
      string,
      string
    >;
    expect(envJson.NODE_ENV).toBe("production");
    expect(envJson.PATH).toContain("/app/node_modules/.bin");

    const envSh = await fs.readFile(result.envShPath, "utf8");
    expect(envSh).toContain("export NODE_ENV='production'");

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
