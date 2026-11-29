import http from "node:http";

import { extractMentionPrompt, isAuthorizedAuthor } from "../shared/triggers.js";
import type { ControlDb, MentionJobPayload } from "./db.js";
import type { BotEnv } from "./env.js";
import { verifyWebhookSignature } from "./github-app.js";
import { type MagpieSyncManager, RECHECK_MARKER } from "./magpie-sync.js";
import type { JobOrchestrator } from "./orchestrator.js";

interface WebhookUser {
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

export function extractJobFromWebhook(
  eventName: string,
  deliveryId: string,
  payload: WebhookPayload,
  env: BotEnv,
): MentionJobPayload | null {
  const installationId = payload.installation?.id;
  const repo = payload.repository;
  if (!installationId || !repo) return null;

  const authPolicy = {
    allowedAssociations: env.botAllowedAssociations,
    allowedUsers: env.botAllowedUsers,
    allowBots: env.botAllowBots,
  };

  if (eventName === "issues" && payload.action === "opened" && payload.issue) {
    const prompt = extractMentionPrompt(payload.issue.body, env.botTrigger);
    if (!prompt) return null;
    if (
      !isAuthorizedAuthor(
        payload.issue.user.login,
        payload.issue.user.type,
        payload.issue.author_association,
        authPolicy,
      )
    ) {
      return null;
    }
    return {
      kind: "mention",
      deliveryId,
      installationId,
      owner: repo.owner.login,
      repo: repo.name,
      repoFullName: repo.full_name,
      issueNumber: payload.issue.number,
      isPullRequest: Boolean(payload.issue.pull_request),
      title: payload.issue.title,
      issueBody: payload.issue.body ?? "",
      actor: payload.issue.user.login,
      userPrompt: prompt,
      triggerItemType: "issue",
    };
  }

  if (eventName === "pull_request" && payload.action === "opened" && payload.pull_request) {
    const prompt = extractMentionPrompt(payload.pull_request.body, env.botTrigger);
    if (!prompt) return null;
    if (
      !isAuthorizedAuthor(
        payload.pull_request.user.login,
        payload.pull_request.user.type,
        payload.pull_request.author_association,
        authPolicy,
      )
    ) {
      return null;
    }
    return {
      kind: "mention",
      deliveryId,
      installationId,
      owner: repo.owner.login,
      repo: repo.name,
      repoFullName: repo.full_name,
      issueNumber: payload.pull_request.number,
      isPullRequest: true,
      title: payload.pull_request.title,
      issueBody: payload.pull_request.body ?? "",
      actor: payload.pull_request.user.login,
      userPrompt: prompt,
      triggerItemType: "issue",
    };
  }

  if (
    eventName === "issue_comment" &&
    payload.action === "created" &&
    payload.issue &&
    payload.comment
  ) {
    const prompt = extractMentionPrompt(payload.comment.body, env.botTrigger);
    if (!prompt) return null;
    if (
      !isAuthorizedAuthor(
        payload.comment.user.login,
        payload.comment.user.type,
        payload.comment.author_association,
        authPolicy,
      )
    ) {
      return null;
    }
    return {
      kind: "mention",
      deliveryId,
      installationId,
      owner: repo.owner.login,
      repo: repo.name,
      repoFullName: repo.full_name,
      issueNumber: payload.issue.number,
      isPullRequest: Boolean(payload.issue.pull_request),
      title: payload.issue.title,
      issueBody: payload.issue.body ?? "",
      actor: payload.comment.user.login,
      userPrompt: prompt,
      triggerItemType: "issue_comment",
      triggerCommentId: payload.comment.id,
    };
  }

  if (
    eventName === "pull_request_review_comment" &&
    payload.action === "created" &&
    payload.pull_request &&
    payload.comment
  ) {
    const prompt = extractMentionPrompt(payload.comment.body, env.botTrigger);
    if (!prompt) return null;
    if (
      !isAuthorizedAuthor(
        payload.comment.user.login,
        payload.comment.user.type,
        payload.comment.author_association,
        authPolicy,
      )
    ) {
      return null;
    }
    const line = payload.comment.line ?? payload.comment.original_line;
    return {
      kind: "mention",
      deliveryId,
      installationId,
      owner: repo.owner.login,
      repo: repo.name,
      repoFullName: repo.full_name,
      issueNumber: payload.pull_request.number,
      isPullRequest: true,
      title: payload.pull_request.title,
      issueBody: payload.pull_request.body ?? "",
      actor: payload.comment.user.login,
      userPrompt: prompt,
      triggerItemType: "pr_review_comment",
      triggerCommentId: payload.comment.id,
      ...(payload.comment.path ? { reviewCommentPath: payload.comment.path } : {}),
      ...(line !== undefined ? { reviewCommentLine: line } : {}),
      ...(payload.comment.diff_hunk
        ? { reviewCommentDiffHunk: payload.comment.diff_hunk }
        : {}),
    };
  }

  return null;
}

export function createWebhookServer(deps: {
  readonly env: BotEnv;
  readonly db: ControlDb;
  readonly orchestrator: JobOrchestrator;
  readonly magpieSync?: MagpieSyncManager;
}): http.Server {
  return http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const urlPath = (req.url ?? "/").split("?")[0];

    if (method === "GET" && urlPath === "/healthz") {
      writeJson(res, 200, { ok: true, service: "pi-bot" });
      return;
    }

    if (method === "POST" && urlPath === "/webhook") {
      let rawBody: Buffer;
      try {
        rawBody = await readRequestBody(req);
      } catch {
        writeJson(res, 413, { error: "Payload too large" });
        return;
      }

      const sig = req.headers["x-hub-signature-256"];
      const sigStr = Array.isArray(sig) ? sig[0] : sig;
      if (!verifyWebhookSignature(deps.env.githubWebhookSecret, rawBody, sigStr)) {
        writeJson(res, 401, { error: "Invalid webhook signature" });
        return;
      }

      const eventHeader = req.headers["x-github-event"];
      const deliveryHeader = req.headers["x-github-delivery"];
      const eventName = Array.isArray(eventHeader) ? eventHeader[0] : eventHeader;
      const deliveryId =
        (Array.isArray(deliveryHeader) ? deliveryHeader[0] : deliveryHeader) ??
        `anon-${Date.now()}`;

      if (!eventName) {
        writeJson(res, 400, { error: "Missing X-GitHub-Event header" });
        return;
      }

      let payload: WebhookPayload;
      try {
        payload = JSON.parse(rawBody.toString("utf8")) as WebhookPayload;
      } catch {
        writeJson(res, 400, { error: "Invalid JSON payload" });
        return;
      }

      // 1. Default-branch push: trigger Renovate-style onboarding PR if `.github/magpie.yaml` is missing.
      if (eventName === "push" && payload.repository && payload.installation?.id) {
        const defaultBranch = payload.repository.default_branch ?? "main";
        if (payload.ref === `refs/heads/${defaultBranch}` && deps.magpieSync) {
          void deps.magpieSync
            .handleDefaultBranchPush({
              installationId: payload.installation.id,
              owner: payload.repository.owner.login,
              repo: payload.repository.name,
              defaultBranch,
            })
            .catch((err) => console.error("[pi-bot] onboarding push error:", err));
        }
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
        writeJson(res, 202, { accepted: true, event: "issue_comment.edited" });
        return;
      }

      const job = extractJobFromWebhook(eventName, deliveryId, payload, deps.env);
      if (!job) {
        writeJson(res, 200, { ignored: true });
        return;
      }

      if (deps.db.countQueuedForRepo(job.repoFullName) >= deps.env.queueMaxPerRepo) {
        writeJson(res, 429, { error: "Repository job queue limit reached" });
        return;
      }

      const enqueued = deps.db.enqueueJob(job);
      if (enqueued.enqueued) {
        deps.db.supersedeQueuedForIssue(job.repoFullName, job.issueNumber, job.deliveryId);
        deps.orchestrator.kick();
      }
      writeJson(res, 202, { accepted: true, enqueued: enqueued.enqueued, jobId: enqueued.id });
      return;
    }

    writeJson(res, 404, { error: "Not found" });
  });
}
