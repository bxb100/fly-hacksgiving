import http from "node:http";

import {
  MAGPIE_CONFIG_PATH,
  type MagpieRepoConfig,
  parseMagpieYaml,
} from "./magpie-config.js";
import { parseGithubPermissionsMap } from "../shared/protocol.js";
import {
  extractMentionPrompt,
  isAuthorizedAuthor,
  isResetSessionCommand,
} from "./triggers.js";
import type { ControlDb, MentionJobPayload } from "./db.js";
import {
  classifyMessageSlowPath,
  findProgrammaticPermissionApproval,
  resolveRepoDecisionConfig,
} from "./decision.js";
import type { BotEnv } from "./env.js";
import {
  type GitHubAppClient,
  reactionTargetOf,
  verifyWebhookSignature,
} from "./github-app.js";
import { type MagpieSyncManager, RECHECK_MARKER } from "./magpie-sync.js";
import type {
  ExplicitRequestDispatchResult,
  JobOrchestrator,
} from "./orchestrator.js";

interface WebhookUser {
  readonly id?: number;
  readonly login: string;
  readonly type?: string;
}

interface WebhookRepo {
  readonly name: string;
  readonly full_name: string;
  readonly default_branch?: string;
  readonly owner: { readonly login: string };
}

interface WebhookPayload {
  readonly action?: string;
  readonly ref?: string;
  readonly after?: string;
  readonly installation?: { readonly id: number };
  readonly repository?: WebhookRepo;
  readonly sender?: WebhookUser;
  readonly issue?: {
    readonly number: number;
    readonly title: string;
    readonly body: string | null;
    readonly user: WebhookUser;
    readonly author_association?: string;
    readonly pull_request?: unknown;
  };
  readonly pull_request?: {
    readonly number: number;
    readonly title: string;
    readonly body: string | null;
    readonly user: WebhookUser;
    readonly author_association?: string;
    readonly merged?: boolean;
    readonly merge_commit_sha?: string | null;
    readonly head?: { readonly ref?: string; readonly sha?: string };
    readonly base?: { readonly ref?: string; readonly sha?: string };
  };
  readonly comment?: {
    readonly id: number;
    readonly body: string | null;
    readonly user: WebhookUser;
    readonly author_association?: string;
    readonly path?: string;
    readonly line?: number;
    readonly original_line?: number;
    readonly diff_hunk?: string;
  };
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        req.destroy(new Error("Webhook payload exceeds maximum allowed size"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

export type WebhookEvaluation =
  | { readonly kind: "job"; readonly job: MentionJobPayload }
  | { readonly kind: "ignored"; readonly reason: string };

export interface ExtractedWebhookMessage {
  readonly deliveryId: string;
  readonly installationId: number;
  readonly repo: WebhookRepo;
  readonly defaultBranch: string;
  readonly issueNumber: number;
  readonly isPullRequest: boolean;
  readonly title: string;
  readonly issueBody: string;
  readonly actor: string;
  readonly actorId?: number;
  readonly actorType?: string;
  readonly actorAssociation?: string;
  readonly rawBody: string;
  readonly triggerItemType: "issue" | "issue_comment" | "pr_review_comment";
  readonly triggerCommentId?: number;
  readonly reviewCommentPath?: string;
  readonly reviewCommentLine?: number;
  readonly reviewCommentDiffHunk?: string;
}

function unauthorizedReason(user: WebhookUser, authorAssociation: string | undefined): string {
  return `unauthorized_author (user=${user.login}, type=${user.type ?? "unknown"}, assoc=${authorAssociation ?? "NONE"})`;
}

export function extractWebhookMessage(
  eventName: string,
  deliveryId: string,
  payload: WebhookPayload,
): { readonly kind: "message"; readonly message: ExtractedWebhookMessage } | { readonly kind: "ignored"; readonly reason: string } {
  const installationId = payload.installation?.id;
  const repo = payload.repository;
  if (!installationId || !repo) {
    return { kind: "ignored", reason: "missing_installation_or_repository" };
  }
  const defaultBranch = repo.default_branch ?? "main";

  if (eventName === "issues" && payload.action === "opened" && payload.issue) {
    return {
      kind: "message",
      message: {
        deliveryId,
        installationId,
        repo,
        defaultBranch,
        issueNumber: payload.issue.number,
        isPullRequest: Boolean(payload.issue.pull_request),
        title: payload.issue.title,
        issueBody: payload.issue.body ?? "",
        actor: payload.issue.user.login,
        ...(payload.issue.user.id !== undefined ? { actorId: payload.issue.user.id } : {}),
        ...(payload.issue.user.type ? { actorType: payload.issue.user.type } : {}),
        ...(payload.issue.author_association
          ? { actorAssociation: payload.issue.author_association }
          : {}),
        rawBody: payload.issue.body ?? "",
        triggerItemType: "issue",
      },
    };
  }

  if (eventName === "pull_request" && payload.action === "opened" && payload.pull_request) {
    return {
      kind: "message",
      message: {
        deliveryId,
        installationId,
        repo,
        defaultBranch,
        issueNumber: payload.pull_request.number,
        isPullRequest: true,
        title: payload.pull_request.title,
        issueBody: payload.pull_request.body ?? "",
        actor: payload.pull_request.user.login,
        ...(payload.pull_request.user.id !== undefined
          ? { actorId: payload.pull_request.user.id }
          : {}),
        ...(payload.pull_request.user.type ? { actorType: payload.pull_request.user.type } : {}),
        ...(payload.pull_request.author_association
          ? { actorAssociation: payload.pull_request.author_association }
          : {}),
        rawBody: payload.pull_request.body ?? "",
        triggerItemType: "issue",
      },
    };
  }

  if (
    eventName === "issue_comment" &&
    payload.action === "created" &&
    payload.issue &&
    payload.comment
  ) {
    return {
      kind: "message",
      message: {
        deliveryId,
        installationId,
        repo,
        defaultBranch,
        issueNumber: payload.issue.number,
        isPullRequest: Boolean(payload.issue.pull_request),
        title: payload.issue.title,
        issueBody: payload.issue.body ?? "",
        actor: payload.comment.user.login,
        ...(payload.comment.user.id !== undefined ? { actorId: payload.comment.user.id } : {}),
        ...(payload.comment.user.type ? { actorType: payload.comment.user.type } : {}),
        ...(payload.comment.author_association
          ? { actorAssociation: payload.comment.author_association }
          : {}),
        rawBody: payload.comment.body ?? "",
        triggerItemType: "issue_comment",
        triggerCommentId: payload.comment.id,
      },
    };
  }

  if (
    eventName === "pull_request_review_comment" &&
    payload.action === "created" &&
    payload.pull_request &&
    payload.comment
  ) {
    const line = payload.comment.line ?? payload.comment.original_line;
    return {
      kind: "message",
      message: {
        deliveryId,
        installationId,
        repo,
        defaultBranch,
        issueNumber: payload.pull_request.number,
        isPullRequest: true,
        title: payload.pull_request.title,
        issueBody: payload.pull_request.body ?? "",
        actor: payload.comment.user.login,
        ...(payload.comment.user.id !== undefined ? { actorId: payload.comment.user.id } : {}),
        ...(payload.comment.user.type ? { actorType: payload.comment.user.type } : {}),
        ...(payload.comment.author_association
          ? { actorAssociation: payload.comment.author_association }
          : {}),
        rawBody: payload.comment.body ?? "",
        triggerItemType: "pr_review_comment",
        triggerCommentId: payload.comment.id,
        ...(payload.comment.path ? { reviewCommentPath: payload.comment.path } : {}),
        ...(line !== undefined ? { reviewCommentLine: line } : {}),
        ...(payload.comment.diff_hunk
          ? { reviewCommentDiffHunk: payload.comment.diff_hunk }
          : {}),
      },
    };
  }

  return {
    kind: "ignored",
    reason: `unsupported_event_or_action (${eventName}.${payload.action ?? "none"})`,
  };
}

function messageToJobPayload(
  msg: ExtractedWebhookMessage,
  userPrompt: string,
  viaTrigger: boolean,
): MentionJobPayload {
  return {
    kind: "mention",
    deliveryId: msg.deliveryId,
    installationId: msg.installationId,
    owner: msg.repo.owner.login,
    repo: msg.repo.name,
    repoFullName: msg.repo.full_name,
    issueNumber: msg.issueNumber,
    isPullRequest: msg.isPullRequest,
    title: msg.title,
    issueBody: msg.issueBody,
    actor: msg.actor,
    ...(msg.actorId !== undefined ? { actorId: msg.actorId } : {}),
    userPrompt,
    viaTrigger,
    triggerItemType: msg.triggerItemType,
    ...(msg.triggerCommentId !== undefined ? { triggerCommentId: msg.triggerCommentId } : {}),
    ...(msg.reviewCommentPath ? { reviewCommentPath: msg.reviewCommentPath } : {}),
    ...(msg.reviewCommentLine !== undefined ? { reviewCommentLine: msg.reviewCommentLine } : {}),
    ...(msg.reviewCommentDiffHunk
      ? { reviewCommentDiffHunk: msg.reviewCommentDiffHunk }
      : {}),
  };
}

export function evaluateWebhookJob(
  eventName: string,
  deliveryId: string,
  payload: WebhookPayload,
  env: BotEnv,
): WebhookEvaluation {
  const extracted = extractWebhookMessage(eventName, deliveryId, payload);
  if (extracted.kind === "ignored") {
    return extracted;
  }
  const msg = extracted.message;
  const authPolicy = {
    allowedAssociations: env.botAllowedAssociations,
    allowedUsers: env.botAllowedUsers,
    allowBots: env.botAllowBots,
  };

  if (
    !isAuthorizedAuthor(msg.actor, msg.actorType, msg.actorAssociation, authPolicy, {
      ...(msg.actorId !== undefined ? { authorId: msg.actorId } : {}),
      repoOwner: msg.repo.owner.login,
    })
  ) {
    return {
      kind: "ignored",
      reason: `unauthorized_author (user=${msg.actor}, type=${msg.actorType ?? "unknown"}, assoc=${msg.actorAssociation ?? "NONE"})`,
    };
  }

  if (isResetSessionCommand(msg.rawBody, env.botTrigger)) {
    return { kind: "ignored", reason: "reset_command" };
  }

  const prompt = extractMentionPrompt(msg.rawBody, env.botTrigger);
  if (!prompt) {
    return { kind: "ignored", reason: `trigger_not_matched (expected=${env.botTrigger})` };
  }

  return {
    kind: "job",
    job: messageToJobPayload(msg, prompt, true),
  };
}

export function extractJobFromWebhook(
  eventName: string,
  deliveryId: string,
  payload: WebhookPayload,
  env: BotEnv,
): MentionJobPayload | null {
  const evaluation = evaluateWebhookJob(eventName, deliveryId, payload, env);
  return evaluation.kind === "job" ? evaluation.job : null;
}

const pendingTriageMap = new WeakMap<http.Server, Set<Promise<void>>>();

export async function waitForPendingTriage(server: http.Server): Promise<void> {
  const pending = pendingTriageMap.get(server);
  if (!pending || pending.size === 0) return;
  await Promise.allSettled([...pending]);
}

const CONFIG_CACHE_TTL_MS = 30_000;

export function createWebhookServer(deps: {
  readonly env: BotEnv;
  readonly db: ControlDb;
  readonly orchestrator: JobOrchestrator;
  readonly github?: Partial<
    Pick<
      GitHubAppClient,
      "addReaction" | "deleteReaction" | "getFileContent" | "listRecentIssueComments"
    >
  >;
  readonly magpieSync?: MagpieSyncManager;
  readonly fetchImpl?: typeof fetch;
  readonly classifyMessage?: typeof classifyMessageSlowPath;
  readonly log?: (message: string) => void;
}): http.Server {
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const classify = deps.classifyMessage ?? classifyMessageSlowPath;
  const repoConfigCache = new Map<
    string,
    { readonly config: MagpieRepoConfig | undefined; readonly expiresAt: number }
  >();
  const pendingTriage = new Set<Promise<void>>();

  const loadRepoConfig = async (
    installationId: number,
    repo: WebhookRepo,
    defaultBranch: string,
  ): Promise<MagpieRepoConfig | undefined> => {
    if (typeof deps.github?.getFileContent !== "function") {
      return undefined;
    }
    const cacheKey = `${repo.full_name.toLowerCase()}@${defaultBranch}`;
    const cached = repoConfigCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.config;
    }
    try {
      const raw = await deps.github.getFileContent(
        installationId,
        repo.owner.login,
        repo.name,
        MAGPIE_CONFIG_PATH,
        defaultBranch,
      );
      const parsed = raw !== null ? parseMagpieYaml(raw) : undefined;
      repoConfigCache.set(cacheKey, {
        config: parsed,
        expiresAt: Date.now() + CONFIG_CACHE_TTL_MS,
      });
      return parsed;
    } catch {
      return undefined;
    }
  };

  const dispatchExplicit = async (
    jobPayload: MentionJobPayload,
    repoConfig: MagpieRepoConfig | undefined,
    rawBody: string,
  ): Promise<ExplicitRequestDispatchResult> => {
    const maybeOrchestrator = deps.orchestrator as unknown as {
      handleExplicitRequest?: (
        payload: MentionJobPayload,
        options?: { readonly repoConfig?: MagpieRepoConfig; readonly rawBody?: string },
      ) => Promise<ExplicitRequestDispatchResult>;
      kick: () => void;
    };
    if (typeof maybeOrchestrator.handleExplicitRequest === "function") {
      return await maybeOrchestrator.handleExplicitRequest(jobPayload, {
        ...(repoConfig ? { repoConfig } : {}),
        rawBody,
      });
    }
    deps.db.insertThreadMessage({
      payload: jobPayload,
      rawBody,
      level: "explicit_request",
      status: "pending",
    });
    const debounceMs = repoConfig?.reply?.debounceMs ?? deps.env.debounceMs;
    const queued = deps.db.upsertOrMergeMentionJob(jobPayload, { debounceMs });
    if (queued.enqueued) {
      maybeOrchestrator.kick();
    }
    return {
      enqueued: queued.enqueued,
      merged: queued.merged,
      steered: false,
      jobId: queued.id,
    };
  };

  const addEyesBestEffort = async (
    job: MentionJobPayload,
    eventLabel: string,
    deliveryId: string,
    targetLabel: string,
  ): Promise<number | undefined> => {
    if (typeof deps.github?.addReaction !== "function") {
      return undefined;
    }
    return await deps.github
      .addReaction(job.installationId, job.owner, job.repo, reactionTargetOf(job), "eyes")
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        log(
          `[pi-bot] webhook reaction warning: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} error=${msg}`,
        );
        return undefined;
      });
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const urlPath = (req.url ?? "/").split("?")[0];

    if (method === "GET" && urlPath === "/healthz") {
      writeJson(res, 200, { ok: true, service: "pi-bot" });
      return;
    }

    if (method === "POST" && urlPath === "/internal/task-complete") {
      let rawBody: Buffer;
      try {
        rawBody = await readRequestBody(req);
      } catch {
        writeJson(res, 413, { error: "Payload too large" });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        writeJson(res, 400, { error: "Invalid JSON payload" });
        return;
      }

      const body = parsed as Record<string, unknown> | null;
      if (
        !body ||
        typeof body.jobId !== "number" ||
        !Number.isInteger(body.jobId) ||
        typeof body.attempt !== "number" ||
        !Number.isInteger(body.attempt) ||
        typeof body.deliveryId !== "string" ||
        body.deliveryId.length === 0
      ) {
        writeJson(res, 400, { error: "Invalid task completion payload" });
        return;
      }

      const authHeader = req.headers.authorization;
      const authStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;
      const bearerMatch = authStr?.match(/^Bearer\s+(.+)$/i);
      const bearerToken = bearerMatch?.[1]?.trim();

      const result = await deps.orchestrator.handleTaskCompleteCallback(
        {
          jobId: body.jobId,
          attempt: body.attempt,
          deliveryId: body.deliveryId,
          exitCode: typeof body.exitCode === "number" ? body.exitCode : 0,
        },
        bearerToken,
      );

      if (!result.ok) {
        log(
          `[pi-bot] task callback rejected: status=${result.statusCode} jobId=${body.jobId} attempt=${body.attempt} reason=${result.error}`,
        );
        writeJson(res, result.statusCode, { error: result.error });
        return;
      }

      log(
        `[pi-bot] task callback handled: jobId=${body.jobId} attempt=${body.attempt} status=${result.status} outcome=${result.outcome ?? "unknown"}`,
      );
      writeJson(res, 200, result);
      return;
    }

    if (method === "POST" && urlPath === "/internal/refresh-github-token") {
      let rawBody: Buffer;
      try {
        rawBody = await readRequestBody(req);
      } catch {
        writeJson(res, 413, { error: "Payload too large" });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        writeJson(res, 400, { error: "Invalid JSON payload" });
        return;
      }

      const body = parsed as Record<string, unknown> | null;
      if (
        !body ||
        typeof body.jobId !== "number" ||
        !Number.isInteger(body.jobId) ||
        typeof body.attempt !== "number" ||
        !Number.isInteger(body.attempt) ||
        typeof body.deliveryId !== "string" ||
        body.deliveryId.length === 0
      ) {
        writeJson(res, 400, { error: "Invalid token refresh payload" });
        return;
      }

      const authHeader = req.headers.authorization;
      const authStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;
      const bearerMatch = authStr?.match(/^Bearer\s+(.+)$/i);
      const bearerToken = bearerMatch?.[1]?.trim();

      const result = await deps.orchestrator.handleRefreshGithubToken(
        {
          jobId: body.jobId,
          attempt: body.attempt,
          deliveryId: body.deliveryId,
        },
        bearerToken,
      );

      if (!result.ok) {
        log(
          `[pi-bot] token refresh rejected: status=${result.statusCode} jobId=${body.jobId} attempt=${body.attempt} reason=${result.error}`,
        );
        writeJson(res, result.statusCode, { error: result.error });
        return;
      }

      log(
        `[pi-bot] token refresh handled: jobId=${body.jobId} attempt=${body.attempt}`,
      );
      writeJson(res, 200, result);
      return;
    }

    if (method === "POST" && urlPath === "/internal/request-github-token-permissions") {
      let rawBody: Buffer;
      try {
        rawBody = await readRequestBody(req);
      } catch {
        writeJson(res, 413, { error: "Payload too large" });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        writeJson(res, 400, { error: "Invalid JSON payload" });
        return;
      }

      const body = parsed as Record<string, unknown> | null;
      const permissions = body ? parseGithubPermissionsMap(body.permissions) : null;
      const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
      if (
        !body ||
        typeof body.jobId !== "number" ||
        !Number.isInteger(body.jobId) ||
        typeof body.attempt !== "number" ||
        !Number.isInteger(body.attempt) ||
        typeof body.deliveryId !== "string" ||
        body.deliveryId.length === 0 ||
        !permissions ||
        reason.length === 0 ||
        reason.length > 2000
      ) {
        writeJson(res, 400, { error: "Invalid token permission request payload" });
        return;
      }

      const authHeader = req.headers.authorization;
      const authStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;
      const bearerMatch = authStr?.match(/^Bearer\s+(.+)$/i);
      const bearerToken = bearerMatch?.[1]?.trim();

      const result = await deps.orchestrator.handleRequestGithubTokenPermissions(
        {
          jobId: body.jobId,
          attempt: body.attempt,
          deliveryId: body.deliveryId,
          permissions,
          reason,
        },
        bearerToken,
      );

      if (!result.ok) {
        log(
          `[pi-bot] token permission request rejected: status=${result.statusCode} jobId=${body.jobId} attempt=${body.attempt} reason=${result.error}`,
        );
        writeJson(res, result.statusCode, { error: result.error });
        return;
      }

      log(
        `[pi-bot] token permission request handled: jobId=${body.jobId} attempt=${body.attempt} approved=${result.approved}${result.approved ? ` via=${result.via}` : ""}`,
      );
      writeJson(res, 200, result);
      return;
    }

    if (method === "POST" && urlPath === "/webhook") {
      let rawBody: Buffer;
      try {
        rawBody = await readRequestBody(req);
      } catch {
        log("[pi-bot] webhook rejected: status=413 reason=payload_too_large");
        writeJson(res, 413, { error: "Payload too large" });
        return;
      }

      const eventHeader = req.headers["x-github-event"];
      const deliveryHeader = req.headers["x-github-delivery"];
      const eventName = Array.isArray(eventHeader) ? eventHeader[0] : eventHeader;
      const deliveryId =
        (Array.isArray(deliveryHeader) ? deliveryHeader[0] : deliveryHeader) ??
        `anon-${Date.now()}`;

      const sig = req.headers["x-hub-signature-256"];
      const sigStr = Array.isArray(sig) ? sig[0] : sig;
      if (!verifyWebhookSignature(deps.env.githubWebhookSecret, rawBody, sigStr)) {
        log(
          `[pi-bot] webhook rejected: status=401 reason=invalid_signature event=${eventName ?? "unknown"} delivery=${deliveryId}`,
        );
        writeJson(res, 401, { error: "Invalid webhook signature" });
        return;
      }

      if (!eventName) {
        log(`[pi-bot] webhook rejected: status=400 reason=missing_event_header delivery=${deliveryId}`);
        writeJson(res, 400, { error: "Missing X-GitHub-Event header" });
        return;
      }

      let payload: WebhookPayload;
      try {
        payload = JSON.parse(rawBody.toString("utf8")) as WebhookPayload;
      } catch {
        log(
          `[pi-bot] webhook rejected: status=400 reason=invalid_json event=${eventName} delivery=${deliveryId}`,
        );
        writeJson(res, 400, { error: "Invalid JSON payload" });
        return;
      }

      const repoLabel = payload.repository?.full_name ?? "unknown";
      const actionLabel = payload.action ? `.${payload.action}` : "";
      const eventLabel = `${eventName}${actionLabel}`;
      const issueNum = payload.issue?.number ?? payload.pull_request?.number;
      const targetLabel = issueNum !== undefined ? `${repoLabel}#${issueNum}` : repoLabel;

      // 1. Default-branch push: trigger Renovate-style onboarding PR if `.github/magpie.yaml` is missing.
      if (eventName === "push" && payload.repository && payload.installation?.id) {
        const defaultBranch = payload.repository.default_branch ?? "main";
        if (payload.ref === `refs/heads/${defaultBranch}`) {
          repoConfigCache.delete(`${payload.repository.full_name.toLowerCase()}@${defaultBranch}`);
          if (deps.magpieSync) {
            void deps.magpieSync
              .handleDefaultBranchPush({
                installationId: payload.installation.id,
                owner: payload.repository.owner.login,
                repo: payload.repository.name,
                defaultBranch,
              })
              .catch((err) => console.error("[pi-bot] onboarding push error:", err));
          }
        }
        log(
          `[pi-bot] webhook accepted: event=push delivery=${deliveryId} repo=${repoLabel} ref=${payload.ref ?? "unknown"}`,
        );
        writeJson(res, 202, { accepted: true, event: "push" });
        return;
      }

      // 2. Closed/merged PRs: track onboarding opt-out or trigger base checkpoint refresh.
      if (
        eventName === "pull_request" &&
        payload.action === "closed" &&
        payload.pull_request &&
        payload.repository &&
        payload.installation?.id &&
        deps.magpieSync
      ) {
        const defaultBranch = payload.repository.default_branch ?? "main";
        if (payload.pull_request.merged === true) {
          repoConfigCache.delete(`${payload.repository.full_name.toLowerCase()}@${defaultBranch}`);
        }
        void deps.magpieSync
          .handlePullRequestClosed({
            installationId: payload.installation.id,
            owner: payload.repository.owner.login,
            repo: payload.repository.name,
            defaultBranch,
            prNumber: payload.pull_request.number,
            headRef: payload.pull_request.head?.ref ?? "",
            baseRef: payload.pull_request.base?.ref ?? "",
            merged: payload.pull_request.merged === true,
            mergeCommitSha: payload.pull_request.merge_commit_sha ?? "",
          })
          .catch((err) => console.error("[pi-bot] pull_request.closed error:", err));
        log(
          `[pi-bot] webhook accepted: event=pull_request.closed delivery=${deliveryId} target=${targetLabel} merged=${payload.pull_request.merged === true}`,
        );
        writeJson(res, 202, { accepted: true, event: "pull_request.closed" });
        return;
      }

      // 3. Checkbox recheck on closed onboarding PR comment.
      if (
        eventName === "issue_comment" &&
        payload.action === "edited" &&
        payload.comment?.body?.includes(RECHECK_MARKER) &&
        payload.repository &&
        payload.installation?.id &&
        deps.magpieSync
      ) {
        const defaultBranch = payload.repository.default_branch ?? "main";
        void deps.magpieSync
          .handleRecheckCommentEdited({
            installationId: payload.installation.id,
            owner: payload.repository.owner.login,
            repo: payload.repository.name,
            defaultBranch,
            commentId: payload.comment.id,
            commentBody: payload.comment.body,
            actor: payload.comment.user.login,
            ...(payload.comment.user.type ? { actorType: payload.comment.user.type } : {}),
            ...(payload.comment.author_association
              ? { actorAssociation: payload.comment.author_association }
              : {}),
          })
          .catch((err) => console.error("[pi-bot] onboarding recheck error:", err));
        log(
          `[pi-bot] webhook accepted: event=issue_comment.edited(recheck) delivery=${deliveryId} target=${targetLabel}`,
        );
        writeJson(res, 202, { accepted: true, event: "issue_comment.edited" });
        return;
      }

      // 4. Extract actionable message event.
      const extracted = extractWebhookMessage(eventName, deliveryId, payload);
      if (extracted.kind === "ignored") {
        log(
          `[pi-bot] webhook ignored: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} reason=${extracted.reason}`,
        );
        writeJson(res, 200, { ignored: true });
        return;
      }

      const msg = extracted.message;

      // 5. Redelivery deduplication.
      if (deps.db.hasDeliveryId(msg.deliveryId)) {
        log(
          `[pi-bot] webhook accepted: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} actor=${msg.actor} enqueued=false jobId=none`,
        );
        writeJson(res, 202, { accepted: true, enqueued: false });
        return;
      }

      // 6. Programmatic policy step 1: repo owner / allow_users / associations authorization.
      const repoConfig = await loadRepoConfig(msg.installationId, msg.repo, msg.defaultBranch);
      const mergedAllowedUsers = [
        ...deps.env.botAllowedUsers,
        ...(repoConfig?.allowUsers ?? []),
      ];
      if (
        !isAuthorizedAuthor(
          msg.actor,
          msg.actorType,
          msg.actorAssociation,
          {
            allowedAssociations: deps.env.botAllowedAssociations,
            allowedUsers: mergedAllowedUsers,
            allowBots: deps.env.botAllowBots,
          },
          {
            ...(msg.actorId !== undefined ? { authorId: msg.actorId } : {}),
            repoOwner: msg.repo.owner.login,
          },
        )
      ) {
        log(
          `[pi-bot] webhook ignored: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} reason=unauthorized_author (user=${msg.actor}, type=${msg.actorType ?? "unknown"}, assoc=${msg.actorAssociation ?? "NONE"})`,
        );
        writeJson(res, 200, { ignored: true });
        return;
      }

      // 6b. Programmatic control command: authorized `<trigger> reset` clears the thread session.
      if (isResetSessionCommand(msg.rawBody, deps.env.botTrigger)) {
        const resetPayload = messageToJobPayload(msg, msg.rawBody.trim(), true);
        deps.db.insertThreadMessage({
          payload: resetPayload,
          rawBody: msg.rawBody,
          level: "reset",
          status: "consumed",
        });
        const resetResult = await deps.orchestrator.resetThreadSession({
          owner: msg.repo.owner.login,
          repo: msg.repo.name,
          repoFullName: msg.repo.full_name,
          issueNumber: msg.issueNumber,
          actor: msg.actor,
          deliveryId: msg.deliveryId,
          installationId: msg.installationId,
          reactionTarget: reactionTargetOf(resetPayload),
        });
        log(
          `[pi-bot] webhook session_reset: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} actor=${msg.actor} hadSessionFile=${resetResult.hadSessionFile} hadThreadRecord=${resetResult.hadThreadRecord} cancelledJobs=${resetResult.cancelledJobIds.length} clearedSpriteSession=${resetResult.clearedSpriteSession}`,
        );
        writeJson(res, 200, {
          accepted: true,
          reset: true,
          ...resetResult,
        });
        return;
      }

      // 7. Programmatic policy step 2: explicit `/pi` trigger fast path.
      const explicitPrompt = extractMentionPrompt(msg.rawBody, deps.env.botTrigger);
      if (explicitPrompt !== null) {
        const hasQueuedIssueJob =
          deps.db.findQueuedMentionJobForIssue(msg.repo.full_name, msg.issueNumber) !==
          undefined;
        if (
          !hasQueuedIssueJob &&
          deps.db.countQueuedForRepo(msg.repo.full_name) >= deps.env.queueMaxPerRepo
        ) {
          log(
            `[pi-bot] webhook rejected: status=429 event=${eventLabel} delivery=${deliveryId} target=${targetLabel} reason=queue_limit_reached`,
          );
          writeJson(res, 429, { error: "Repository job queue limit reached" });
          return;
        }

        const baseJob = messageToJobPayload(msg, explicitPrompt, true);
        const eyesReactionId = await addEyesBestEffort(
          baseJob,
          eventLabel,
          deliveryId,
          targetLabel,
        );
        const jobToDispatch: MentionJobPayload =
          eyesReactionId !== undefined ? { ...baseJob, eyesReactionId } : baseJob;

        const dispatch = await dispatchExplicit(jobToDispatch, repoConfig, msg.rawBody);
        log(
          `[pi-bot] webhook accepted: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} actor=${msg.actor} enqueued=${dispatch.enqueued} merged=${dispatch.merged} steered=${dispatch.steered} jobId=${dispatch.jobId ?? "none"} eyesReactionId=${eyesReactionId ?? "none"}`,
        );
        writeJson(res, 202, {
          accepted: true,
          enqueued: dispatch.enqueued,
          merged: dispatch.merged,
          steered: dispatch.steered,
          jobId: dispatch.jobId,
        });
        return;
      }

      // 8. Programmatic policy step 3: if thread was never handled by `/pi`, default ignore.
      if (!deps.db.hasPiHandledThread(msg.repo.full_name, msg.issueNumber)) {
        log(
          `[pi-bot] webhook ignored: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} reason=trigger_not_matched (expected=${deps.env.botTrigger})`,
        );
        writeJson(res, 200, { ignored: true });
        return;
      }

      // 8b. Programmatic policy fast path for explicit permission approval replies (`agree to appeal` / `授权`).
      const approvalMatch = findProgrammaticPermissionApproval([
        { actor: msg.actor, body: msg.rawBody },
      ]);
      if (approvalMatch.approved) {
        const hasQueuedIssueJob =
          deps.db.findQueuedMentionJobForIssue(msg.repo.full_name, msg.issueNumber) !==
          undefined;
        if (
          !hasQueuedIssueJob &&
          deps.db.countQueuedForRepo(msg.repo.full_name) >= deps.env.queueMaxPerRepo
        ) {
          log(
            `[pi-bot] webhook rejected: status=429 event=${eventLabel} delivery=${deliveryId} target=${targetLabel} reason=queue_limit_reached`,
          );
          writeJson(res, 429, { error: "Repository job queue limit reached" });
          return;
        }

        const baseJob = messageToJobPayload(
          msg,
          msg.rawBody.trim() ||
            "User explicitly approved elevated permissions for this thread.",
          false,
        );
        const eyesReactionId = await addEyesBestEffort(
          baseJob,
          eventLabel,
          deliveryId,
          targetLabel,
        );
        const jobToDispatch: MentionJobPayload =
          eyesReactionId !== undefined ? { ...baseJob, eyesReactionId } : baseJob;
        const dispatch = await dispatchExplicit(jobToDispatch, repoConfig, msg.rawBody);
        log(
          `[pi-bot] webhook permission_approval explicit_request: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} actor=${msg.actor} phrase=${JSON.stringify(approvalMatch.matchedPhrase ?? "")} enqueued=${dispatch.enqueued} merged=${dispatch.merged} steered=${dispatch.steered} jobId=${dispatch.jobId ?? "none"} eyesReactionId=${eyesReactionId ?? "none"}`,
        );
        writeJson(res, 202, {
          accepted: true,
          enqueued: dispatch.enqueued,
          merged: dispatch.merged,
          steered: dispatch.steered,
          jobId: dispatch.jobId,
          permissionApprovalFastPath: true,
        });
        return;
      }

      // 9. Programmatic policy step 4: if no slow-path decision classifier is configured or enabled, default ignore.
      const decisionConfig = resolveRepoDecisionConfig(
        repoConfig,
        deps.env,
        deps.fetchImpl,
      );

      if (!decisionConfig) {
        log(
          `[pi-bot] webhook ignored: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} reason=decision_unconfigured_or_disabled`,
        );
        writeJson(res, 200, { ignored: true });
        return;
      }

      // 10. Slow path classification (async after returning 202 to avoid webhook timeout).
      const triagePromise = (async () => {
        const recentCandidates = deps.db
          .listThreadMessages(msg.repo.full_name, msg.issueNumber, ["buffered"])
          .map((c) => ({
            actor: c.actor,
            body: c.rawBody || c.userPrompt,
            createdAt: c.createdAt,
          }));

        const recentComments =
          typeof deps.github?.listRecentIssueComments === "function"
            ? await deps.github
                .listRecentIssueComments(
                  msg.installationId,
                  msg.repo.owner.login,
                  msg.repo.name,
                  msg.issueNumber,
                  {
                    limit: 8,
                    ...(msg.triggerCommentId !== undefined
                      ? { excludeCommentId: msg.triggerCommentId }
                      : {}),
                  },
                )
                .then((items) =>
                  items.map((c) => ({
                    actor: c.author,
                    isBot: c.isBot,
                    body: c.body,
                    ...(c.createdAt ? { createdAt: c.createdAt } : {}),
                  })),
                )
                .catch(() => [])
            : [];

        const triageResult = await classify(
          {
            repoFullName: msg.repo.full_name,
            issueNumber: msg.issueNumber,
            isPullRequest: msg.isPullRequest,
            title: msg.title,
            ...(msg.issueBody.trim().length > 0 ? { issueBody: msg.issueBody } : {}),
            actor: msg.actor,
            body: msg.rawBody,
            ...(msg.reviewCommentPath ? { reviewCommentPath: msg.reviewCommentPath } : {}),
            ...(msg.reviewCommentLine !== undefined
              ? { reviewCommentLine: msg.reviewCommentLine }
              : {}),
            ...(recentComments.length > 0 ? { recentComments } : {}),
            ...(recentCandidates.length > 0 ? { recentCandidates } : {}),
          },
          decisionConfig,
        );

        const scoreSummary = `choice=${triageResult.rawChoice ?? triageResult.level} conf=${triageResult.confidence !== undefined ? triageResult.confidence.toFixed(3) : "none"} prob=${triageResult.probability !== undefined ? triageResult.probability.toFixed(3) : "none"} noul=${triageResult.noulProbability !== undefined ? triageResult.noulProbability.toFixed(3) : "none"}`;

        if (triageResult.level === "ignore") {
          log(
            `[pi-bot] webhook triage ignored: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} api=${triageResult.api} model=${triageResult.model} ${scoreSummary} reason=${triageResult.reason ?? "classified_ignore"}`,
          );
          return;
        }

        if (triageResult.level === "candidate") {
          const candidatePayload = messageToJobPayload(
            msg,
            msg.rawBody.trim() || "(empty comment)",
            false,
          );
          deps.db.insertThreadMessage({
            payload: candidatePayload,
            rawBody: msg.rawBody,
            level: "candidate",
            status: "buffered",
          });
          log(
            `[pi-bot] webhook triage candidate: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} actor=${msg.actor} api=${triageResult.api} model=${triageResult.model} ${scoreSummary}`,
          );
          return;
        }

        const hasQueuedIssueJob =
          deps.db.findQueuedMentionJobForIssue(msg.repo.full_name, msg.issueNumber) !==
          undefined;
        if (
          !hasQueuedIssueJob &&
          deps.db.countQueuedForRepo(msg.repo.full_name) >= deps.env.queueMaxPerRepo
        ) {
          log(
            `[pi-bot] webhook triage rejected: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} reason=queue_limit_reached`,
          );
          return;
        }

        const baseJob = messageToJobPayload(
          msg,
          msg.rawBody.trim() ||
            "Please inspect this issue/pull request and assist based on the thread context.",
          false,
        );
        const eyesReactionId = await addEyesBestEffort(
          baseJob,
          eventLabel,
          deliveryId,
          targetLabel,
        );
        const jobToDispatch: MentionJobPayload =
          eyesReactionId !== undefined ? { ...baseJob, eyesReactionId } : baseJob;
        const dispatch = await dispatchExplicit(jobToDispatch, repoConfig, msg.rawBody);
        log(
          `[pi-bot] webhook triage explicit_request: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} actor=${msg.actor} api=${triageResult.api} model=${triageResult.model} ${scoreSummary} enqueued=${dispatch.enqueued} merged=${dispatch.merged} steered=${dispatch.steered} jobId=${dispatch.jobId ?? "none"}`,
        );
      })()
        .catch((err) => {
          const errMsg = err instanceof Error ? err.message : String(err);
          log(
            `[pi-bot] webhook triage error: event=${eventLabel} delivery=${deliveryId} target=${targetLabel} error=${errMsg}`,
          );
        })
        .finally(() => {
          pendingTriage.delete(triagePromise);
        });

      pendingTriage.add(triagePromise);
      writeJson(res, 202, { accepted: true, triage: "pending" });
      return;
    }

    writeJson(res, 404, { error: "Not found" });
  });

  pendingTriageMap.set(server, pendingTriage);
  return server;
}
