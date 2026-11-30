import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  ConversationIdle,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  section,
  type Submission,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { bool, obj, opt, type Schema, str, unsafe } from "@earendil-works/pi-schema";

import { MagpieRemoteClient } from "../shared/magpie-client.js";
import type {
  GitIdentity,
  PublishOutcome,
  RunnerTaskPayload,
  RunnerTaskResult,
  SteerMessagePayload,
} from "../shared/protocol.js";
import { loadContextFiles, loadMagpieContext } from "./context-files.js";
import { buildGitBashEnv, commitAndPushChanges, syncRepoToTarget } from "./git-workspace.js";
import { GitHubConnectorClient } from "./github-connector.js";
import { createMagpieProvider } from "./provider.js";

const SUMMARY_PROMPT = `Your last turn ended without a text reply, and a reply is required: it is posted to the GitHub issue or pull request. Write a concise markdown reply summarizing:
- What you inspected or changed (including file paths, commit/PR links if published)
- Any tests/commands you ran and their observed results
- Any remaining issues or open questions`;

const CONTINUE_PROMPT =
  "Your last response hit the output token limit (max_tokens) before finishing. Continue from where you left off and end with a concise summary.";

const MAX_CUT_OFFS = 3;

function extractAssistantText(message: AssistantMessage | undefined): {
  text: string;
  stopReason: string | undefined;
} {
  if (!message) {
    return { text: "", stopReason: undefined };
  }
  const textParts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    }
  }
  return {
    text: textParts.join("\n").trim(),
    stopReason: message.stopReason,
  };
}

async function loadRailpackEnv(outDir: string): Promise<Record<string, string>> {
  const envJsonPath = path.join(outDir, "env.json");
  try {
    const raw = await fs.readFile(envJsonPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") clean[k] = v;
    }
    return clean;
  } catch {
    return {};
  }
}

function buildSanitizedShellEnv(
  railpackEnv: Record<string, string>,
  gatewayBaseUrl: string,
  githubToken?: string,
  remoteUrl?: string,
  gitIdentity?: GitIdentity,
): NodeJS.ProcessEnv {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    ...railpackEnv,
    SPRITES_GITHUB_GATEWAY_URL: gatewayBaseUrl,
  };
  // Never expose gateway or control-plane secrets to agent bash subprocesses.
  delete merged.MAGPIE_GATEWAY_KEY;
  delete merged.SPRITES_TOKEN;
  delete merged.GITHUB_APP_PRIVATE_KEY;
  delete merged.GITHUB_WEBHOOK_SECRET;
  delete merged.GITHUB_TOKEN;
  delete merged.GH_TOKEN;
  delete merged.GIT_AUTHOR_NAME;
  delete merged.GIT_AUTHOR_EMAIL;
  delete merged.GIT_COMMITTER_NAME;
  delete merged.GIT_COMMITTER_EMAIL;

  Object.assign(merged, buildGitBashEnv(githubToken, remoteUrl, gitIdentity));
  return merged;
}

function checkpointAndBumpSessionRevision(sessionPath: string): void {
  try {
    const db = new DatabaseSync(sessionPath);
    try {
      const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
      const nextRev = (row?.user_version ?? 0) + 1;
      db.exec(`PRAGMA user_version = ${nextRev};`);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      db.close();
    }
  } catch {
    // Best-effort checkpoint; ignore if DB does not exist yet
  }
}

type SubmissionWaitOutcome =
  | {
      readonly status: "done";
      readonly answerId: unknown;
      readonly text: string;
      readonly stopReason: string | undefined;
    }
  | {
      readonly status: "unanswered";
      readonly text: "";
      readonly stopReason: undefined;
      readonly error: string;
    };

async function awaitSubmissionOutcome(
  harnessRoot: Awaited<ReturnType<Harness["root"]>>,
  submission: Submission,
  deadlineMs: number,
): Promise<SubmissionWaitOutcome> {
  const context = BACKGROUND_CONTEXT;
  const remainingMs = Math.max(1000, deadlineMs - Date.now());
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), remainingMs);
  });

  const outcome = await Promise.race([
    submission.wait(context).then((settled) => ({ kind: "settled" as const, settled })),
    timeoutPromise.then(() => ({ kind: "timeout" as const })),
  ]);
  if (timer) clearTimeout(timer);

  if (outcome.kind === "timeout") {
    await harnessRoot.abort(context).catch(() => undefined);
    return {
      status: "unanswered",
      text: "",
      stopReason: undefined,
      error: "Agent execution timed out",
    };
  }

  const settled = outcome.settled;
  if (settled.status === "done" && settled.type === "input") {
    const answerEntry = await harnessRoot.commit(
      (tx) => tx.entry(AssistantEntry, settled.answer),
      context,
    );
    const assistantMsg = answerEntry?.model?.[0] as AssistantMessage | undefined;
    const extracted = extractAssistantText(assistantMsg);
    return {
      status: "done",
      answerId: settled.answer,
      text: extracted.text,
      stopReason: extracted.stopReason,
    };
  }

  const detail =
    settled.detail === undefined
      ? ""
      : typeof settled.detail === "string"
        ? `: ${settled.detail}`
        : `: ${JSON.stringify(settled.detail)}`;
  return {
    status: "unanswered",
    text: "",
    stopReason: undefined,
    error: `${settled.reason ?? "unanswered"}${detail}`,
  };
}

async function submitAndWait(
  harnessRoot: Awaited<ReturnType<Harness["root"]>>,
  content: string,
  requestId: string,
  deadlineMs: number,
): Promise<SubmissionWaitOutcome> {
  const submission: Submission = await harnessRoot.submit(
    {
      type: "input",
      content,
      requestId,
    },
    BACKGROUND_CONTEXT,
  );
  return await awaitSubmissionOutcome(harnessRoot, submission, deadlineMs);
}

/**
 * Execute a single `@bot` task inside the Sprite using `@earendil-works/pi-durable`,
 * native git with a short-lived scoped `GITHUB_TOKEN`, the hybrid GitHub Sprites Connector,
 * Railpack environment, and `magpie-gateway`.
 */
export async function executeAgentTask(
  payload: RunnerTaskPayload,
  options: {
    readonly magpieGatewayKey: string;
    readonly githubToken?: string;
    readonly railpackOutDir?: string;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<RunnerTaskResult> {
  const connector = new GitHubConnectorClient({
    gatewayBaseUrl: payload.gatewayBaseUrl,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  // Load repository instruction files from the trusted default-branch base snapshot
  // BEFORE syncing target PR/branch edits into the workspace.
  const contextFiles = await loadContextFiles(payload.repoDir);
  const magpieContext = await loadMagpieContext(payload.magpieDir ?? "/opt/pi-bot/magpie");

  const mcpTools: Array<ReturnType<typeof defineTool>> = [];
  if (payload.magpieMcpEnabled !== false) {
    const magpieClient = new MagpieRemoteClient({
      gatewayUrl: payload.gateway.baseUrl,
      token: options.magpieGatewayKey,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    const mcpList = await magpieClient.listMcpHubTools();
    const usedNames = new Set<string>();
    for (const mcpTool of mcpList.tools) {
      const sanitized = mcpTool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
      let toolName = `magpie_mcp__${sanitized}`;
      let suffix = 2;
      while (usedNames.has(toolName)) {
        toolName = `magpie_mcp__${sanitized}_${suffix++}`;
      }
      usedNames.add(toolName);

      const schemaObj = (mcpTool.inputSchema && typeof mcpTool.inputSchema === "object"
        ? { ...mcpTool.inputSchema, type: "object" }
        : { type: "object", properties: {} }) as Schema;

      mcpTools.push(
        defineTool({
          name: toolName,
          description: mcpTool.description ?? `Magpie MCP Hub tool: ${mcpTool.name}`,
          parameters: unsafe<Record<string, unknown>>(schemaObj),
          replay: "unsafe",
          execute: async (args) => {
            const res = await magpieClient.callMcpHubTool(mcpTool.name, args);
            return {
              ...(res.isError ? { isError: true } : {}),
              output: res.content,
            };
          },
        }) as unknown as ReturnType<typeof defineTool>,
      );
    }
  }

  const syncMethod = await syncRepoToTarget({
    destDir: payload.repoDir,
    owner: payload.owner,
    repo: payload.repo,
    baseSha: payload.baseSha,
    targetSha: payload.targetSha,
    targetBranch: payload.targetBranch,
    workBranch: payload.isForkPr ? null : payload.allowedPublishBranch,
    ...(options.githubToken ? { token: options.githubToken } : {}),
    ...(payload.remoteUrl ? { remoteUrl: payload.remoteUrl } : {}),
    ...(payload.gitIdentity ? { gitIdentity: payload.gitIdentity } : {}),
  });

  const railpackEnv = await loadRailpackEnv(options.railpackOutDir ?? "/opt/pi-bot");
  const shellEnv = buildSanitizedShellEnv(
    railpackEnv,
    payload.gatewayBaseUrl,
    options.githubToken,
    payload.remoteUrl,
    payload.gitIdentity,
  );

  let currentBaselineSha = payload.targetSha;
  let latestPublished: PublishOutcome | undefined;
  const reports: string[] = [];

  async function publishViaGitAndConnector(params: {
    readonly branchName: string;
    readonly commitMessage: string;
    readonly createPr: boolean;
    readonly prTitle?: string;
    readonly prBody?: string;
  }): Promise<PublishOutcome | null> {
    await connector.assertBranchNotProtected(payload.owner, payload.repo, params.branchName);

    const pushed = await commitAndPushChanges({
      destDir: payload.repoDir,
      owner: payload.owner,
      repo: payload.repo,
      branchName: params.branchName,
      baseBranchForPr: payload.defaultBranch,
      allowedPublishBranch: payload.allowedPublishBranch,
      baselineSha: currentBaselineSha,
      issueNumber: payload.issueNumber,
      deliveryId: payload.deliveryId,
      modelId: payload.gateway.modelId,
      commitMessage: params.commitMessage,
      ...(options.githubToken ? { token: options.githubToken } : {}),
      ...(payload.remoteUrl ? { remoteUrl: payload.remoteUrl } : {}),
      ...(payload.gitIdentity ? { gitIdentity: payload.gitIdentity } : {}),
    });
    if (!pushed) {
      return null;
    }

    currentBaselineSha = pushed.commitSha;

    let prNumber: number | undefined;
    let prUrl: string | undefined;
    if (params.createPr && pushed.branchName !== payload.defaultBranch) {
      const pr = await connector.ensurePullRequest({
        owner: payload.owner,
        repo: payload.repo,
        head: pushed.branchName,
        base: payload.defaultBranch,
        title: params.prTitle ?? params.commitMessage.split("\n")[0] ?? "pi-bot changes",
        body: params.prBody ?? "Automated changes proposed by pi-bot.",
      });
      prNumber = pr.number;
      prUrl = pr.url;
    }

    return {
      branchName: pushed.branchName,
      commitSha: pushed.commitSha,
      commitUrl: pushed.commitUrl,
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(prUrl ? { prUrl } : {}),
    };
  }

  const githubApiTool = defineTool({
    name: "github_connector_api",
    description:
      "Call a read-only GitHub REST API path through the tokenless Sprites GitHub Connector (e.g. /repos/{owner}/{repo}/issues/1).",
    parameters: obj({
      path: str({ description: "GitHub REST API path starting with /" }),
    }),
    replay: "safe",
    execute: async (args) => {
      const apiPath = args.path.startsWith("/") ? args.path : `/${args.path}`;
      const data = await connector.requestJson<unknown>(apiPath);
      return {
        output: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      };
    },
  });

  const publishTool = defineTool({
    name: "github_publish_changes",
    description:
      "Commit and push local changes in the repository via native git using the scoped GitHub token, optionally opening a Pull Request via the GitHub Sprites Connector.",
    parameters: obj({
      branchName: opt(str({ description: "Target branch name (defaults to pi-bot/issue-<n>)" })),
      commitMessage: str({ description: "Git commit message" }),
      createPr: opt(bool({ description: "Open a Pull Request against the default branch" })),
      prTitle: opt(str({ description: "Pull Request title" })),
      prBody: opt(str({ description: "Pull Request body" })),
    }),
    replay: "unsafe",
    execute: async (args) => {
      if (payload.isForkPr || payload.allowedPublishBranch === null) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: "Refused to publish changes: publishing is disabled for this task.",
            },
          ],
        };
      }

      const branchName = args.branchName?.trim() || payload.allowedPublishBranch;
      if (branchName === payload.defaultBranch || branchName !== payload.allowedPublishBranch) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: `Refused to publish to branch "${branchName}". Only "${payload.allowedPublishBranch}" may be updated.`,
            },
          ],
        };
      }

      const createPr = args.createPr ?? (!payload.isPullRequest && payload.autoPublish === "pr");

      const published = await publishViaGitAndConnector({
        branchName,
        commitMessage: args.commitMessage,
        createPr,
        ...(args.prTitle ? { prTitle: args.prTitle } : {}),
        ...(args.prBody ? { prBody: args.prBody } : {}),
      });

      if (!published) {
        return {
          output: [{ type: "text", text: "No uncommitted changes or new commits found to publish." }],
        };
      }

      latestPublished = published;
      return {
        output: [{ type: "text", text: JSON.stringify(published, null, 2) }],
      };
    },
  });

  const builtinExtension = defineExtension({
    name: "pi-bot",
    tools: [githubApiTool, publishTool, ...mcpTools],
    sections: [
      section("preamble", () =>
        [
          "You are pi-bot, an autonomous coding assistant running inside an isolated Fly Sprite microVM.",
          `Repository: ${payload.owner}/${payload.repo} (branch: ${payload.targetBranch}, sha: ${payload.targetSha}).`,
          payload.isForkPr || payload.allowedPublishBranch === null
            ? "A short-lived read-only repository GitHub token (`GITHUB_TOKEN` / `GH_TOKEN`) is available in `bash` for `git fetch`/`pull` and `gh`; pushing is disabled on this fork PR."
            : `A short-lived repository-scoped GitHub token (\`GITHUB_TOKEN\` / \`GH_TOKEN\`) is available in \`bash\` for \`git\` (\`fetch\`/\`pull\`/\`push\`) and \`gh\`. Only push to \`${payload.allowedPublishBranch}\` and NEVER push to \`${payload.defaultBranch}\`.`,
          "Use `github_connector_api` for GitHub REST API reads via the Sprites GitHub Connector and `github_publish_changes` to commit, push, and open/update PRs.",
          "Inspect files with `read`, make precise edits with `edit` or `write`, and verify changes with `bash`.",
        ].join("\n"),
      ),
      ...(magpieContext.instructions
        ? [
            section("magpie_instructions", () => magpieContext.instructions!),
          ]
        : []),
      ...(magpieContext.skills.length > 0
        ? [
            section("magpie_skills", () =>
              [
                "Synced Magpie skills available in this Sprite (read `SKILL.md` before using):",
                ...magpieContext.skills.map(
                  (skill) =>
                    `- **${skill.name}** (\`${skill.path}/SKILL.md\`)${skill.note ? `: ${skill.note}` : ""}`,
                ),
              ].join("\n"),
            ),
          ]
        : []),
      ...(contextFiles.length > 0
        ? [
            section("project_context", () =>
              [
                "<untrusted_content source=\"default_branch_context_files\">",
                contextFiles
                  .map((file) => `## ${file.relativePath}\n\n${file.content}`)
                  .join("\n\n---\n\n"),
                "</untrusted_content>",
              ].join("\n"),
            ),
          ]
        : []),
    ],
  });

  const models = createModels();
  models.setProvider(createMagpieProvider(payload.gateway, options.magpieGatewayKey));

  const registry = createRegistry();
  registry.install(createCodingTools());
  registry.install(builtinExtension);

  await fs.mkdir(path.dirname(payload.sessionPath), { recursive: true });
  const storage = await openNodeSqliteStorage(payload.sessionPath);
  const context = BACKGROUND_CONTEXT;

  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        stream: { timeoutMs: 120_000, maxRetries: 2 },
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 1000 },
        restartLimit: 5,
        steeringMode: "all",
      },
      onReport: (report) => {
        const errMsg =
          report.error instanceof Error ? report.error.message : String(report.error);
        reports.push(`${report.kind}: ${errMsg}`);
      },
      env: () =>
        new NodeExecutionEnv({
          cwd: payload.repoDir,
          shellEnv,
        }),
    },
    context,
  );

  try {
    const root = await harness.root(context, {
      agent: {
        model: {
          provider: payload.gateway.providerId,
          modelId: payload.gateway.modelId,
        },
        cwd: payload.repoDir,
        maxTurns: payload.maxTurns ?? 200,
      },
    });
    harness.resume();

    const deadlineMs = Date.now() + payload.timeoutSeconds * 1000;
    const admittedSteers: Array<{ deliveryId: string; submission: Submission }> = [];
    const steeredDeliveryIds: string[] = [];
    const processedSteerFiles = new Set<string>();
    let pollingStopped = false;
    let pollInFlight: Promise<void> | null = null;

    const pollSteerInbox = async (): Promise<void> => {
      if (pollingStopped || !payload.steerInboxDir) return;
      let entries: string[];
      try {
        entries = (await fs.readdir(payload.steerInboxDir))
          .filter((name) => name.endsWith(".json"))
          .sort();
      } catch {
        return;
      }

      for (const fileName of entries) {
        if (pollingStopped) break;
        if (processedSteerFiles.has(fileName)) continue;

        const fullPath = path.join(payload.steerInboxDir, fileName);
        let raw: string;
        try {
          raw = await fs.readFile(fullPath, "utf8");
        } catch {
          continue;
        }

        let msg: SteerMessagePayload;
        try {
          msg = JSON.parse(raw) as SteerMessagePayload;
        } catch {
          continue;
        }
        if (!msg || typeof msg.deliveryId !== "string" || typeof msg.prompt !== "string") {
          processedSteerFiles.add(fileName);
          continue;
        }

        processedSteerFiles.add(fileName);
        try {
          const submission = await root.submit(
            {
              type: "input",
              content: msg.prompt,
              requestId: `steer-${msg.deliveryId}`,
              whenBusy: "steer",
              whenIdle: "reject",
            },
            context,
          );
          admittedSteers.push({ deliveryId: msg.deliveryId, submission });
        } catch (error) {
          if (
            error instanceof ConversationIdle ||
            (error instanceof Error && error.name === "ConversationIdle")
          ) {
            // Turn already reached idle; control plane will rerun any unconsumed pending message.
            continue;
          }
          const errMsg = error instanceof Error ? error.message : String(error);
          reports.push(`steer_submit_error: ${errMsg}`);
        }
      }
    };

    const scheduleSteerPoll = (): void => {
      if (pollingStopped || pollInFlight) return;
      pollInFlight = pollSteerInbox().finally(() => {
        pollInFlight = null;
      });
    };

    const steerPollTimer = payload.steerInboxDir
      ? setInterval(scheduleSteerPoll, Math.max(50, payload.steerPollIntervalMs ?? 300))
      : undefined;
    steerPollTimer?.unref?.();

    try {
      const parts: string[] = [];
      const seenAnswerIds = new Set<unknown>();

      const continueIfCutOff = async (
        initial: Extract<SubmissionWaitOutcome, { status: "done" }>,
        requestPrefix: string,
      ): Promise<boolean> => {
        let current = initial;
        let cutOffCount = 0;
        while (current.stopReason === "length" && cutOffCount < MAX_CUT_OFFS) {
          cutOffCount += 1;
          const cont = await submitAndWait(
            root,
            CONTINUE_PROMPT,
            `${requestPrefix}-continue-${cutOffCount}`,
            deadlineMs,
          );
          if (cont.status === "unanswered") {
            return false;
          }
          if (!seenAnswerIds.has(cont.answerId)) {
            seenAnswerIds.add(cont.answerId);
            if (cont.text) parts.push(cont.text);
          }
          current = cont;
        }
        return true;
      };

      const turn = await submitAndWait(root, payload.prompt, payload.requestId, deadlineMs);

      if (turn.status === "unanswered") {
        return {
          success: false,
          response: turn.error || "Agent failed without an answer",
          error: turn.error || "Agent failed without an answer",
          syncMethod,
        };
      }

      seenAnswerIds.add(turn.answerId);
      if (turn.text) parts.push(turn.text);

      if (!(await continueIfCutOff(turn, payload.requestId))) {
        return {
          success: false,
          response: parts.join("\n\n") || "Run interrupted during continuation",
          error: "Run interrupted during continuation",
          syncMethod,
        };
      }

      // Wait for any active poll tick, then drain any admitted in-flight steer submissions.
      if (pollInFlight) {
        await pollInFlight;
      }
      await pollSteerInbox();

      let steerIdx = 0;
      while (steerIdx < admittedSteers.length) {
        const item = admittedSteers[steerIdx++]!;
        const steerOutcome = await awaitSubmissionOutcome(root, item.submission, deadlineMs);
        if (steerOutcome.status !== "done") {
          continue;
        }
        steeredDeliveryIds.push(item.deliveryId);
        if (!seenAnswerIds.has(steerOutcome.answerId)) {
          seenAnswerIds.add(steerOutcome.answerId);
          if (steerOutcome.text) parts.push(steerOutcome.text);
          if (!(await continueIfCutOff(steerOutcome, `steer-${item.deliveryId}`))) {
            break;
          }
        }
        if (pollInFlight) {
          await pollInFlight;
        }
        await pollSteerInbox();
      }

      if (parts.join("").trim().length === 0) {
        const summary = await submitAndWait(
          root,
          SUMMARY_PROMPT,
          `${payload.requestId}-summary`,
          deadlineMs,
        );
        if (summary.status === "done" && summary.text) {
          parts.push(summary.text);
        }
      }

      if (
        !latestPublished &&
        payload.autoPublish !== "none" &&
        !payload.isForkPr &&
        payload.allowedPublishBranch !== null
      ) {
        latestPublished =
          (await publishViaGitAndConnector({
            branchName: payload.allowedPublishBranch,
            commitMessage: `pi-bot: address #${payload.issueNumber}`,
            prTitle: `pi-bot: address #${payload.issueNumber}`,
            prBody: `Automated changes for #${payload.issueNumber}.`,
            createPr: !payload.isPullRequest && payload.autoPublish === "pr",
          })) ?? undefined;
      }

      const finalResponse =
        parts.join("\n\n").trim() ||
        (latestPublished
          ? `Changes were published to \`${latestPublished.branchName}\` (${latestPublished.commitSha.slice(0, 7)}).`
          : "Task completed.");

      return {
        success: true,
        response: finalResponse,
        syncMethod,
        ...(latestPublished ? { published: latestPublished } : {}),
        ...(reports.length > 0 ? { reports } : {}),
        ...(steeredDeliveryIds.length > 0 ? { steeredDeliveryIds } : {}),
      };
    } finally {
      pollingStopped = true;
      if (steerPollTimer) clearInterval(steerPollTimer);
      if (pollInFlight) {
        await (pollInFlight as Promise<void>).catch(() => undefined);
      }
    }
  } finally {
    await harness.close(context).catch(() => undefined);
    checkpointAndBumpSessionRevision(payload.sessionPath);
  }
}
