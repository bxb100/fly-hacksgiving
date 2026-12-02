import { MagpieRemoteClient } from "../shared/magpie-client.js";
import {
  DEFAULT_SYNC_INTERVAL_MINUTES,
  MAGPIE_CONFIG_PATH,
  inferMagpieApi,
  type MagpieRepoConfig,
  parseMagpieYaml,
  resolveGatewayConfig,
  resolveGatewayToken,
  serializeMagpieYaml,
} from "./magpie-config.js";
import { isAuthorizedAuthor } from "./triggers.js";
import type { ControlDb, RepoOnboardingRecord } from "./db.js";
import type { BotEnv } from "./env.js";
import type { GitHubAppClient } from "./github-app.js";
import type { JobOrchestrator } from "./orchestrator.js";

export const ONBOARDING_BRANCH = "pi-bot/configure-magpie";
export const MAGPIE_SYNC_BRANCH = "pi-bot/magpie-sync";
export const RECHECK_MARKER = "<!-- pi-bot:onboarding-recheck -->";
export const RECHECK_BOX_UNCHECKED =
  "- [ ] <!-- pi-bot:recheck --> Recheck this repository and reopen the Configure Magpie PR";
export const RECHECK_BOX_CHECKED_RE = /^-\s+\[[xX]\]\s+<!--\s*pi-bot:recheck\s*-->/m;

export interface MagpieSyncManagerDeps {
  readonly env: BotEnv;
  readonly db: ControlDb;
  readonly github: GitHubAppClient;
  readonly orchestrator: JobOrchestrator;
  readonly fetchImpl?: typeof fetch;
  readonly log?: (msg: string) => void;
}

function buildRecheckCommentBody(): string {
  return [
    RECHECK_MARKER,
    "The **Configure Magpie** onboarding PR was closed without merging, so automatic Magpie onboarding and configuration sync checks are now paused for this repository.",
    "",
    "Check the box below whenever you want `pi-bot` to recheck this repository and open a new onboarding PR:",
    "",
    RECHECK_BOX_UNCHECKED,
  ].join("\n");
}

function buildOnboardingPrBody(config: MagpieRepoConfig): string {
  const skillLines =
    config.sync.skills && config.sync.skills.length > 0
      ? config.sync.skills.map((s) => `- \`${s}\``).join("\n")
      : "_None currently shared_";

  return [
    `Welcome to \`pi-bot\`! This Renovate-style onboarding PR initializes \`${MAGPIE_CONFIG_PATH}\` for this repository.`,
    "",
    "### Configuration Summary",
    `- **Model**: \`${config.model}\``,
    `- **Protocol**: \`${config.gateway?.api ?? inferMagpieApi(config.model)}\` (override via \`gateway.api\`)`,
    `- **Gateway URL**: \`${config.gateway?.url ?? "(bot default)"}\``,
    `- **Sync interval**: every \`${config.sync.intervalMinutes}\` minute(s)`,
    `- **Magpie Library ETag**: \`${config.sync.libraryEtag ?? "(not fetched)"}\``,
    "",
    "### Synced Magpie Skills",
    skillLines,
    "",
    "> **Note**: Merging this PR enables periodic Magpie drift checks and builds the initial Fly Sprite base checkpoint.",
    "> Closing this PR without merging disables automatic checks for this repository until you check the recheck box on the closed PR.",
  ].join("\n");
}

function diffLists(
  prev: readonly string[],
  next: readonly string[],
): { added: string[]; removed: string[] } {
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  return {
    added: next.filter((s) => !prevSet.has(s)),
    removed: prev.filter((s) => !nextSet.has(s)),
  };
}

function buildSyncPrBody(
  prev: MagpieRepoConfig,
  next: MagpieRepoConfig,
  mcpToolCount: number,
): string {
  const skillDiff = diffLists(prev.sync.skills ?? [], next.sync.skills ?? []);
  const lines = [
    "Detected configuration changes on the configured `magpie-gateway` Library/MCP Hub.",
    "",
    "### Summary of Changes",
    `- **Library ETag**: \`${prev.sync.libraryEtag ?? "(none)"}\` -> \`${next.sync.libraryEtag ?? "(none)"}\``,
    `- **Active Instructions**: \`${prev.sync.instructionsActive ?? "(none)"}\` -> \`${next.sync.instructionsActive ?? "(none)"}\``,
    `- **MCP Hub Tools**: \`${mcpToolCount}\` tool(s) (\`${next.sync.mcpToolsHash ?? "(none)"}\`)`,
  ];

  if (skillDiff.added.length > 0) {
    lines.push(`- **Added Skills**: ${skillDiff.added.map((s) => `\`${s}\``).join(", ")}`);
  }
  if (skillDiff.removed.length > 0) {
    lines.push(`- **Removed Skills**: ${skillDiff.removed.map((s) => `\`${s}\``).join(", ")}`);
  }

  lines.push(
    "",
    "Merge this PR to approve the updated Magpie configuration and refresh this repository's Fly Sprite base checkpoint.",
  );
  return lines.join("\n");
}

/**
 * Manages Renovate-style `.github/magpie.yaml` onboarding PRs, periodic Magpie Library/MCP drift
 * checks (`interval_minutes`, default 3), PR-merge base checkpoint refreshes, and
 * close/checkbox recheck opt-out handling.
 */
export class MagpieSyncManager {
  private readonly deps: MagpieSyncManagerDeps;
  private readonly logFn: (msg: string) => void;
  private timer: NodeJS.Timeout | undefined;
  private tickRunning = false;

  constructor(deps: MagpieSyncManagerDeps) {
    this.deps = deps;
    this.logFn = deps.log ?? ((msg) => console.log(msg));
  }

  startScheduler(): void {
    if (this.timer) return;
    const intervalMs = Math.max(5, this.deps.env.syncPollTickSeconds) * 1000;
    this.timer = setInterval(() => {
      void this.runPeriodicTick();
    }, intervalMs);
    this.timer.unref?.();
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private makeClient(gatewayUrl: string, token: string): MagpieRemoteClient {
    return new MagpieRemoteClient({
      gatewayUrl,
      token,
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
    });
  }

  private async buildInitialConfig(): Promise<MagpieRepoConfig> {
    const gatewayUrl = this.deps.env.magpieGatewayUrl;
    const gatewayToken = this.deps.env.magpieGatewayKey;

    let model = this.deps.env.magpieDefaultModel ?? "claude-sonnet-4-6";
    let libraryEtag: string | undefined;
    let instructionsActive: string | undefined;
    let skills: string[] | undefined;
    let mcpToolsHash: string | undefined;

    if (gatewayToken) {
      const client = this.makeClient(gatewayUrl, gatewayToken);
      const pickedModel = await client
        .fetchDefaultModel(this.deps.env.magpieAgentId)
        .catch(() => null);
      if (!this.deps.env.magpieDefaultModel && pickedModel) {
        model = pickedModel;
      }

      const lib = await client.fetchLibrary().catch(() => null);
      if (lib && !lib.notModified) {
        libraryEtag = lib.snapshot.etag;
        if (lib.snapshot.instructionsActive) {
          instructionsActive = lib.snapshot.instructionsActive;
        }
        skills = lib.snapshot.skills.map((s) => s.name);
      }

      const mcp = await client.listMcpHubTools().catch(() => ({ tools: [], hash: "" }));
      if (mcp.hash) {
        mcpToolsHash = mcp.hash;
      }
    }

    return {
      gateway: {
        url: gatewayUrl,
        ...(this.deps.env.onboardingIncludeToken && gatewayToken
          ? { token: gatewayToken }
          : {}),
      },
      model,
      sync: {
        intervalMinutes: DEFAULT_SYNC_INTERVAL_MINUTES,
        ...(libraryEtag ? { libraryEtag } : {}),
        ...(instructionsActive ? { instructionsActive } : {}),
        ...(skills ? { skills } : {}),
        ...(mcpToolsHash ? { mcpToolsHash } : {}),
      },
    };
  }

  /**
   * Handle a push to a repository's default branch.
   * If `.github/magpie.yaml` is missing and the repository is not ignored, open a
   * Renovate-style `Configure Magpie` onboarding PR.
   */
  async handleDefaultBranchPush(params: {
    readonly installationId: number;
    readonly owner: string;
    readonly repo: string;
    readonly defaultBranch: string;
  }): Promise<{ action: "active" | "onboarded" | "ignored"; prNumber?: number }> {
    const repoFullName = `${params.owner}/${params.repo}`;
    const existing = this.deps.db.getRepoOnboarding(repoFullName);

    const rawConfig = await this.deps.github.getFileContent(
      params.installationId,
      params.owner,
      params.repo,
      MAGPIE_CONFIG_PATH,
      params.defaultBranch,
    );

    if (rawConfig !== null) {
      const parsed = parseMagpieYaml(rawConfig);
      this.deps.db.upsertRepoOnboarding({
        repoFullName,
        installationId: params.installationId,
        owner: params.owner,
        repo: params.repo,
        defaultBranch: params.defaultBranch,
        status: "active",
        checkIntervalMinutes: parsed.sync.intervalMinutes,
      });
      return { action: "active" };
    }

    if (existing?.status === "ignored") {
      return { action: "ignored" };
    }

    const initialConfig = await this.buildInitialConfig();
    const yamlContent = serializeMagpieYaml(initialConfig);

    await this.deps.github.upsertBranchFile(
      params.installationId,
      params.owner,
      params.repo,
      {
        baseBranch: params.defaultBranch,
        branchName: ONBOARDING_BRANCH,
        filePath: MAGPIE_CONFIG_PATH,
        content: yamlContent,
        commitMessage: "chore: configure Magpie for pi-bot",
        resetBranchToBase: true,
      },
    );

    const pr = await this.deps.github.openOrUpdatePullRequest(
      params.installationId,
      params.owner,
      params.repo,
      {
        head: ONBOARDING_BRANCH,
        base: params.defaultBranch,
        title: "Configure Magpie",
        body: buildOnboardingPrBody(initialConfig),
      },
    );

    this.deps.db.upsertRepoOnboarding({
      repoFullName,
      installationId: params.installationId,
      owner: params.owner,
      repo: params.repo,
      defaultBranch: params.defaultBranch,
      status: "open",
      onboardingPrNumber: pr.number,
      checkIntervalMinutes: initialConfig.sync.intervalMinutes,
      lastCheckedAt: new Date().toISOString(),
    });

    return { action: "onboarded", prNumber: pr.number };
  }

  /**
   * Handle PR close/merge events:
   * - Closed onboarding PR (unmerged) -> mark repo ignored + post checkbox recheck comment.
   * - Merged PR on default branch -> enqueue `refresh_snapshot` to rebuild base checkpoint.
   */
  async handlePullRequestClosed(params: {
    readonly installationId: number;
    readonly owner: string;
    readonly repo: string;
    readonly defaultBranch: string;
    readonly prNumber: number;
    readonly headRef: string;
    readonly baseRef: string;
    readonly merged: boolean;
    readonly mergeCommitSha: string;
  }): Promise<{ action: "ignored" | "refresh_enqueued" | "noop" }> {
    const repoFullName = `${params.owner}/${params.repo}`;

    if (params.headRef === ONBOARDING_BRANCH && !params.merged) {
      const commentId = await this.deps.github.createComment(
        params.installationId,
        params.owner,
        params.repo,
        params.prNumber,
        buildRecheckCommentBody(),
      );
      this.deps.db.upsertRepoOnboarding({
        repoFullName,
        installationId: params.installationId,
        owner: params.owner,
        repo: params.repo,
        defaultBranch: params.defaultBranch,
        status: "ignored",
        onboardingPrNumber: params.prNumber,
        recheckCommentId: commentId ?? null,
      });
      return { action: "ignored" };
    }

    if (params.merged && params.baseRef === params.defaultBranch) {
      const rawConfig = await this.deps.github.getFileContent(
        params.installationId,
        params.owner,
        params.repo,
        MAGPIE_CONFIG_PATH,
        params.defaultBranch,
      );
      if (rawConfig === null) {
        return { action: "noop" };
      }

      const parsed = parseMagpieYaml(rawConfig);
      this.deps.db.upsertRepoOnboarding({
        repoFullName,
        installationId: params.installationId,
        owner: params.owner,
        repo: params.repo,
        defaultBranch: params.defaultBranch,
        status: "active",
        checkIntervalMinutes: parsed.sync.intervalMinutes,
        ...(params.headRef === MAGPIE_SYNC_BRANCH ? { syncPrNumber: null } : {}),
        ...(params.headRef === ONBOARDING_BRANCH ? { onboardingPrNumber: params.prNumber } : {}),
      });

      const targetSha =
        params.mergeCommitSha ||
        (await this.deps.github.getCommitSha(
          params.installationId,
          params.owner,
          params.repo,
          params.defaultBranch,
        ));

      const enqueued = this.deps.db.enqueueJob({
        kind: "refresh_snapshot",
        deliveryId: `merge-${params.prNumber}-${targetSha.slice(0, 12)}`,
        installationId: params.installationId,
        owner: params.owner,
        repo: params.repo,
        repoFullName,
        defaultBranch: params.defaultBranch,
        targetSha,
        reason: `PR #${params.prNumber} merged (${params.headRef})`,
      });
      if (enqueued.enqueued) {
        this.deps.orchestrator.kick();
      }
      return { action: "refresh_enqueued" };
    }

    return { action: "noop" };
  }

  /**
   * Handle `issue_comment.edited` on a closed onboarding PR when an authorized user
   * ticks the `<!-- pi-bot:recheck -->` checkbox.
   */
  async handleRecheckCommentEdited(params: {
    readonly installationId: number;
    readonly owner: string;
    readonly repo: string;
    readonly defaultBranch: string;
    readonly commentId: number;
    readonly commentBody: string;
    readonly actor: string;
    readonly actorType?: string;
    readonly actorAssociation?: string;
  }): Promise<{ action: "rechecked" | "ignored" }> {
    if (
      !params.commentBody.includes(RECHECK_MARKER) ||
      !RECHECK_BOX_CHECKED_RE.test(params.commentBody)
    ) {
      return { action: "ignored" };
    }

    const authorized = isAuthorizedAuthor(
      params.actor,
      params.actorType,
      params.actorAssociation,
      {
        allowedAssociations: this.deps.env.botAllowedAssociations,
        allowedUsers: this.deps.env.botAllowedUsers,
        allowBots: this.deps.env.botAllowBots,
      },
    );
    if (!authorized) {
      return { action: "ignored" };
    }

    const resetBody = params.commentBody.replace(
      RECHECK_BOX_CHECKED_RE,
      "- [ ] <!-- pi-bot:recheck -->",
    );
    await this.deps.github
      .updateComment(
        params.installationId,
        params.owner,
        params.repo,
        params.commentId,
        resetBody,
      )
      .catch(() => undefined);

    const repoFullName = `${params.owner}/${params.repo}`;
    this.deps.db.upsertRepoOnboarding({
      repoFullName,
      installationId: params.installationId,
      owner: params.owner,
      repo: params.repo,
      defaultBranch: params.defaultBranch,
      status: "open",
    });

    await this.handleDefaultBranchPush({
      installationId: params.installationId,
      owner: params.owner,
      repo: params.repo,
      defaultBranch: params.defaultBranch,
    });
    return { action: "rechecked" };
  }

  /**
   * Check a single active repository for Magpie Library / MCP Hub changes.
   * When drift is detected, open/update a Renovate-style Sync PR without modifying
   * the Fly Sprite base checkpoint until the user merges the PR.
   */
  async checkRepoDrift(
    record: RepoOnboardingRecord,
  ): Promise<{ drifted: boolean; prNumber?: number }> {
    const nowIso = new Date().toISOString();
    const rawConfig = await this.deps.github.getFileContent(
      record.installationId,
      record.owner,
      record.repo,
      MAGPIE_CONFIG_PATH,
      record.defaultBranch,
    );

    if (rawConfig === null) {
      this.deps.db.upsertRepoOnboarding({
        ...record,
        status: "open",
        lastCheckedAt: nowIso,
      });
      return { drifted: false };
    }

    const currentConfig = parseMagpieYaml(rawConfig);
    this.deps.db.upsertRepoOnboarding({
      ...record,
      checkIntervalMinutes: currentConfig.sync.intervalMinutes,
      lastCheckedAt: nowIso,
    });

    const resolvedGateway = resolveGatewayConfig(currentConfig, {
      MAGPIE_GATEWAY_URL: this.deps.env.magpieGatewayUrl,
      MAGPIE_GATEWAY_API: this.deps.env.magpieGatewayApi,
    });
    const token = resolveGatewayToken(currentConfig, {
      MAGPIE_GATEWAY_KEY: this.deps.env.magpieGatewayKey,
    });
    if (!token) {
      return { drifted: false };
    }

    const client = this.makeClient(resolvedGateway.baseUrl, token);
    const libRes = await client.fetchLibrary(currentConfig.sync.libraryEtag);
    const mcpRes = await client.listMcpHubTools();

    const prevMcpHash = currentConfig.sync.mcpToolsHash ?? "";
    const mcpDrifted = mcpRes.hash !== prevMcpHash;
    if (libRes.notModified && !mcpDrifted) {
      return { drifted: false };
    }

    const nextSkills = libRes.notModified
      ? currentConfig.sync.skills
      : libRes.snapshot.skills.map((s) => s.name);
    const nextInstructionsActive = libRes.notModified
      ? currentConfig.sync.instructionsActive
      : libRes.snapshot.instructionsActive;
    const nextEtag = libRes.notModified
      ? currentConfig.sync.libraryEtag
      : libRes.snapshot.etag;

    if (
      nextEtag === currentConfig.sync.libraryEtag &&
      nextInstructionsActive === currentConfig.sync.instructionsActive &&
      JSON.stringify(nextSkills ?? []) === JSON.stringify(currentConfig.sync.skills ?? []) &&
      !mcpDrifted
    ) {
      return { drifted: false };
    }

    const nextConfig: MagpieRepoConfig = {
      ...(currentConfig.gateway ? { gateway: currentConfig.gateway } : {}),
      model: currentConfig.model,
      ...(currentConfig.allowUsers ? { allowUsers: currentConfig.allowUsers } : {}),
      ...(currentConfig.decision ? { decision: currentConfig.decision } : {}),
      ...(currentConfig.reply ? { reply: currentConfig.reply } : {}),
      sync: {
        intervalMinutes: currentConfig.sync.intervalMinutes,
        ...(nextEtag ? { libraryEtag: nextEtag } : {}),
        ...(nextInstructionsActive ? { instructionsActive: nextInstructionsActive } : {}),
        ...(nextSkills ? { skills: nextSkills } : {}),
        ...(mcpRes.hash ? { mcpToolsHash: mcpRes.hash } : {}),
      },
    };

    const nextYaml = serializeMagpieYaml(nextConfig);
    await this.deps.github.upsertBranchFile(
      record.installationId,
      record.owner,
      record.repo,
      {
        baseBranch: record.defaultBranch,
        branchName: MAGPIE_SYNC_BRANCH,
        filePath: MAGPIE_CONFIG_PATH,
        content: nextYaml,
        commitMessage: "chore: sync Magpie configuration",
        resetBranchToBase: true,
      },
    );

    const pr = await this.deps.github.openOrUpdatePullRequest(
      record.installationId,
      record.owner,
      record.repo,
      {
        head: MAGPIE_SYNC_BRANCH,
        base: record.defaultBranch,
        title: "Update Magpie configuration",
        body: buildSyncPrBody(currentConfig, nextConfig, mcpRes.tools.length),
      },
    );

    this.deps.db.upsertRepoOnboarding({
      ...record,
      checkIntervalMinutes: currentConfig.sync.intervalMinutes,
      syncPrNumber: pr.number,
      lastCheckedAt: nowIso,
    });

    return { drifted: true, prNumber: pr.number };
  }

  async runPeriodicTick(): Promise<void> {
    if (this.tickRunning) return;
    this.tickRunning = true;
    try {
      const dueRepos = this.deps.db.listDueReposForMagpieCheck();
      for (const repo of dueRepos) {
        try {
          await this.checkRepoDrift(repo);
        } catch (error) {
          this.logFn(
            JSON.stringify({
              ts: new Date().toISOString(),
              service: "pi-bot",
              event: "magpie_sync_check_error",
              repo: repo.repoFullName,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
    } finally {
      this.tickRunning = false;
    }
  }
}
