import path from "node:path";
import { fileURLToPath } from "node:url";

import { ControlDb } from "./db.js";
import { loadBotEnv } from "./env.js";
import { GitHubAppClient } from "./github-app.js";
import { MagpieSyncManager } from "./magpie-sync.js";
import { JobOrchestrator } from "./orchestrator.js";
import { FlySpriteBackend } from "./sprites.js";
import { createWebhookServer, waitForPendingTriage } from "./webhook.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RUNNER_PATH = path.resolve(__dirname, "../runner.mjs");

async function main(): Promise<void> {
  const env = loadBotEnv(process.env, DEFAULT_RUNNER_PATH);
  const db = new ControlDb(env.dataDir, { maxAttempts: env.jobMaxAttempts });
  const github = new GitHubAppClient({
    appId: env.githubAppId,
    privateKeyPem: env.githubAppPrivateKey,
  });
  const sprites = new FlySpriteBackend(env.spritesToken, env.spritesBaseUrl);
  const orchestrator = new JobOrchestrator({
    env,
    db,
    github,
    sprites,
  });
  const magpieSync = new MagpieSyncManager({
    env,
    db,
    github,
    orchestrator,
  });

  // Resume queued/interrupted jobs, reconcile any remotely dispatched Sprite tasks,
  // and start periodic Magpie configuration drift checks.
  orchestrator.kick();
  orchestrator.startReconciler();
  magpieSync.startScheduler();

  const server = createWebhookServer({ env, db, github, orchestrator, magpieSync });
  server.listen(env.port, "::", () => {
    console.log(
      `[pi-bot] Listening on [::]:${env.port} (trigger=${env.botTrigger}, gateway=${env.magpieGatewayUrl}, execMode=${env.execMode}, callback=${env.callbackBaseUrl ?? "disabled"})`,
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[pi-bot] Received ${signal}, shutting down gracefully...`);
    magpieSync.stopScheduler();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await waitForPendingTriage(server);
    await orchestrator.stop();
    db.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error) => {
  console.error("[pi-bot] Fatal error:", error);
  process.exit(1);
});
