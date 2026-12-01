import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { redactSensitiveText } from "../shared/http.js";
import {
  type GitHubPermissionLevel,
  parseGithubPermissionsMap,
  type RefreshGithubTokenRequestPayload,
  type RequestGithubTokenPermissionsPayload,
  type RequestGithubTokenPermissionsResponsePayload,
} from "../shared/protocol.js";
import type { ControlDb, JobDispatchMeta, JobRecord, MentionJobPayload } from "./db.js";
import {
  evaluatePermissionDecision,
  findProgrammaticPermissionApproval,
  type PermissionApprovalMessage,
  resolveRepoDecisionConfig,
} from "./decision.js";
import type { BotEnv } from "./env.js";
import type { GitHubAppClient } from "./github-app.js";
import {
  MAGPIE_CONFIG_PATH,
  type MagpieRepoConfig,
  parseMagpieYaml,
} from "./magpie-config.js";

export type GithubTokenRefreshResult =
  | {
      readonly ok: true;
      readonly token: string;
      readonly expiresAt?: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: 401 | 404 | 409 | 429 | 500;
      readonly error: string;
    };

export type GithubTokenPermissionRequestResult =
  | RequestGithubTokenPermissionsResponsePayload
  | {
      readonly ok: false;
      readonly statusCode: 400 | 401 | 404 | 409 | 429 | 500;
      readonly error: string;
    };

export interface TaskTokenBrokerDeps {
  readonly env: BotEnv;
  readonly db: ControlDb;
  readonly github: GitHubAppClient;
  readonly fetchImpl?: typeof fetch;
  readonly logEvent: (event: string, fields: Record<string, unknown>) => void;
  readonly tokenRefreshMinIntervalMs?: number;
  readonly maxTokenRefreshesPerAttempt?: number;
  readonly evaluatePermissionDecision?: typeof evaluatePermissionDecision;
  readonly permissionRequestMinIntervalMs?: number;
  readonly maxPermissionRequestsPerAttempt?: number;
}

const DEFAULT_TOKEN_REFRESH_MIN_INTERVAL_MS = 60_000;
const DEFAULT_MAX_TOKEN_REFRESHES_PER_ATTEMPT = 24;
const DEFAULT_PERMISSION_REQUEST_MIN_INTERVAL_MS = 5_000;
const DEFAULT_MAX_PERMISSION_REQUESTS_PER_ATTEMPT = 10;

const PERMISSION_LEVEL_RANK: Readonly<Record<GitHubPermissionLevel, number>> = {
  read: 1,
  write: 2,
};

function defaultTaskPermissions(
  isReadOnlyTask: boolean,
): Record<string, GitHubPermissionLevel> {
  return isReadOnlyTask
    ? { contents: "read", pull_requests: "read", issues: "read", metadata: "read" }
    : { contents: "write", pull_requests: "write", issues: "read", metadata: "read" };
}

function permissionsAlreadySatisfied(
  current: Readonly<Record<string, GitHubPermissionLevel>>,
  requested: Readonly<Record<string, GitHubPermissionLevel>>,
): boolean {
  for (const [scope, level] of Object.entries(requested)) {
    const currentLevel = current[scope];
    if (!currentLevel || PERMISSION_LEVEL_RANK[currentLevel] < PERMISSION_LEVEL_RANK[level]) {
      return false;
    }
  }
  return true;
}

function mergeGithubPermissions(
  current: Readonly<Record<string, GitHubPermissionLevel>>,
  requested: Readonly<Record<string, GitHubPermissionLevel>>,
): Record<string, GitHubPermissionLevel> {
  const merged: Record<string, GitHubPermissionLevel> = { ...current };
  for (const [scope, level] of Object.entries(requested)) {
    const existing = merged[scope];
    if (!existing || PERMISSION_LEVEL_RANK[existing] < PERMISSION_LEVEL_RANK[level]) {
      merged[scope] = level;
    }
  }
  return merged;
}

function hashCallbackToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function verifyCallbackTokenDigest(
  token: string | undefined,
  expectedHash: string | null,
): boolean {
  if (!token || !expectedHash) return false;
  const actualBuf = Buffer.from(hashCallbackToken(token), "hex");
  const expectedBuf = Buffer.from(expectedHash, "hex");
  if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

type DispatchedAttemptValidation =
  | {
      readonly ok: true;
      readonly job: JobRecord;
      readonly payload: MentionJobPayload;
      readonly meta: JobDispatchMeta | null;
      readonly isReadOnlyTask: boolean;
      readonly nowMs: number;
    }
  | {
      readonly ok: false;
      readonly statusCode: 401 | 404 | 409;
      readonly error: string;
    };

/**
 * Owns per-attempt callback bearer token verification, ephemeral GitHub installation
 * token tracking/revocation, mid-task token refreshes, and controlled permission escalation.
 */
export class TaskTokenBroker {
  private readonly deps: TaskTokenBrokerDeps;
  private readonly ephemeralTaskTokens = new Map<number, Set<string>>();

  constructor(deps: TaskTokenBrokerDeps) {
    this.deps = deps;
  }

  issueCallbackToken(): { readonly raw: string; readonly hash: string } {
    const raw = randomBytes(32).toString("hex");
    return { raw, hash: hashCallbackToken(raw) };
  }

  verifyCallbackToken(
    token: string | undefined,
    expectedHash: string | null,
  ): boolean {
    return verifyCallbackTokenDigest(token, expectedHash);
  }

  track(jobId: number, token: string): void {
    let tokens = this.ephemeralTaskTokens.get(jobId);
    if (!tokens) {
      tokens = new Set<string>();
      this.ephemeralTaskTokens.set(jobId, tokens);
    }
    tokens.add(token);
  }

  async revokeForJob(jobId: number): Promise<void> {
    const tokens = this.ephemeralTaskTokens.get(jobId);
    if (!tokens) return;
    this.ephemeralTaskTokens.delete(jobId);
    await Promise.all(
      [...tokens].map((token) =>
        this.deps.github.revokeInstallationToken(token).catch(() => undefined),
      ),
    );
  }

  async mintInitialTaskToken(input: {
    readonly installationId: number;
    readonly repositoryName: string;
    readonly isReadOnlyTask: boolean;
  }): Promise<{
    readonly token: string;
    readonly expiresAt?: string;
    readonly permissions: Record<string, GitHubPermissionLevel>;
  }> {
    const permissions = defaultTaskPermissions(input.isReadOnlyTask);
    const scoped = await this.deps.github.createScopedInstallationToken({
      installationId: input.installationId,
      repositoryName: input.repositoryName,
      permissions,
    });
    return {
      token: scoped.token,
      ...(scoped.expiresAt ? { expiresAt: scoped.expiresAt } : {}),
      permissions,
    };
  }

  private validateDispatchedAttempt(
    payload: { readonly jobId: number; readonly attempt: number; readonly deliveryId: string },
    bearerToken: string | undefined,
  ): DispatchedAttemptValidation {
    const job = this.deps.db.getJob(payload.jobId);
    if (!job || job.payload.kind !== "mention") {
      return { ok: false, statusCode: 404, error: "Job not found" };
    }
    if (!verifyCallbackTokenDigest(bearerToken, job.callbackTokenHash)) {
      return { ok: false, statusCode: 401, error: "Unauthorized" };
    }
    if (
      job.status !== "running" ||
      job.phase !== "dispatched" ||
      job.attempt !== payload.attempt ||
      job.deliveryId !== payload.deliveryId
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: "Job attempt mismatch or not dispatched",
      };
    }

    const nowMs = Date.now();
    const meta = job.dispatchMeta;
    const startedAtMs =
      meta?.startedAtMs ??
      (Number.isFinite(Date.parse(job.createdAt)) ? Date.parse(job.createdAt) : nowMs);
    if (
      this.deps.env.maxRuntimeSeconds > 0 &&
      nowMs - startedAtMs >= this.deps.env.maxRuntimeSeconds * 1000
    ) {
      return {
        ok: false,
        statusCode: 409,
        error: "Job exceeded max runtime",
      };
    }

    const isReadOnlyTask =
      meta?.isReadOnlyTask ??
      (meta?.allowedPublishBranch === null);

    return {
      ok: true,
      job,
      payload: job.payload,
      meta,
      isReadOnlyTask,
      nowMs,
    };
  }

  async handleRefresh(
    payload: RefreshGithubTokenRequestPayload,
    bearerToken: string | undefined,
  ): Promise<GithubTokenRefreshResult> {
    const validated = this.validateDispatchedAttempt(payload, bearerToken);
    if (!validated.ok) {
      return validated;
    }
    const { job, payload: p, meta, isReadOnlyTask, nowMs } = validated;

    const maxRefreshes =
      this.deps.maxTokenRefreshesPerAttempt ?? DEFAULT_MAX_TOKEN_REFRESHES_PER_ATTEMPT;
    const refreshCount = meta?.tokenRefreshCount ?? 0;
    if (refreshCount >= maxRefreshes) {
      return {
        ok: false,
        statusCode: 409,
        error: "Token refresh limit exceeded",
      };
    }

    const minIntervalMs =
      this.deps.tokenRefreshMinIntervalMs ?? DEFAULT_TOKEN_REFRESH_MIN_INTERVAL_MS;
    if (
      meta?.lastTokenRefreshAtMs !== undefined &&
      nowMs - meta.lastTokenRefreshAtMs < minIntervalMs
    ) {
      return {
        ok: false,
        statusCode: 429,
        error: "Token refresh rate limit exceeded",
      };
    }

    const activePermissions =
      meta?.grantedPermissions ?? defaultTaskPermissions(isReadOnlyTask);
    try {
      const fresh = await this.deps.github.createScopedInstallationToken({
        installationId: p.installationId,
        repositoryName: p.repo,
        permissions: activePermissions,
      });
      this.track(job.id, fresh.token);
      const latestMeta = this.deps.db.getJob(job.id)?.dispatchMeta ?? meta;
      if (latestMeta) {
        this.deps.db.updateJobDispatchMeta(job.id, {
          ...latestMeta,
          tokenRefreshCount: (latestMeta.tokenRefreshCount ?? 0) + 1,
          lastTokenRefreshAtMs: Date.now(),
        });
      }
      this.deps.db.renewLease(
        job.id,
        Math.max(this.deps.env.jobLeaseSeconds, this.deps.env.idleTimeoutSeconds + 180),
      );
      this.deps.logEvent("github_token_refreshed", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        readOnly: isReadOnlyTask,
        ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
      });
      return {
        ok: true,
        token: fresh.token,
        ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logEvent("github_token_refresh_failed", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        error: redactSensitiveText(message),
      });
      return {
        ok: false,
        statusCode: 500,
        error: "Failed to mint a replacement GitHub token",
      };
    }
  }

  private collectTurnMessages(
    job: JobRecord,
    p: MentionJobPayload,
    meta: JobDispatchMeta | null,
  ): PermissionApprovalMessage[] {
    const claimed = this.deps.db.listClaimedThreadMessagesForJob(job.id);
    const steered =
      meta?.steeredDeliveryIds && meta.steeredDeliveryIds.length > 0
        ? this.deps.db.listThreadMessagesByDeliveryIds(meta.steeredDeliveryIds)
        : [];
    const seenDeliveries = new Set<string>();
    const turnMessages: PermissionApprovalMessage[] = [];
    for (const msg of [...claimed.requests, ...steered]) {
      if (seenDeliveries.has(msg.deliveryId)) continue;
      seenDeliveries.add(msg.deliveryId);
      turnMessages.push({
        actor: msg.actor,
        body: msg.rawBody || msg.userPrompt,
        createdAt: msg.createdAt,
      });
    }
    if (turnMessages.length === 0) {
      turnMessages.push({
        actor: p.actor,
        body: p.userPrompt,
        createdAt: job.createdAt,
      });
    }
    return turnMessages;
  }

  private async evaluateModelEscalation(input: {
    readonly job: JobRecord;
    readonly p: MentionJobPayload;
    readonly meta: JobDispatchMeta | null;
    readonly isReadOnlyTask: boolean;
    readonly currentPermissions: Readonly<Record<string, GitHubPermissionLevel>>;
    readonly requestedPermissions: Readonly<Record<string, GitHubPermissionLevel>>;
    readonly reason: string;
    readonly turnMessages: readonly PermissionApprovalMessage[];
    readonly recordAttempt: () => void;
  }): Promise<
    | { readonly approved: true; readonly reason: string }
    | { readonly approved: false; readonly response: RequestGithubTokenPermissionsResponsePayload }
  > {
    const {
      job,
      p,
      meta,
      isReadOnlyTask,
      currentPermissions,
      requestedPermissions,
      reason,
      turnMessages,
      recordAttempt,
    } = input;

    const defaultBranch =
      meta?.defaultBranch ??
      (await this.deps.github
        .getRepositoryDefaultBranch(p.installationId, p.owner, p.repo)
        .catch(() => "main"));
    let defaultBranchConfig: MagpieRepoConfig | undefined;
    try {
      const rawConfig = await this.deps.github.getFileContent(
        p.installationId,
        p.owner,
        p.repo,
        MAGPIE_CONFIG_PATH,
        defaultBranch,
      );
      if (rawConfig !== null) {
        defaultBranchConfig = parseMagpieYaml(rawConfig);
      }
    } catch {
      defaultBranchConfig = undefined;
    }

    const decisionConfig = resolveRepoDecisionConfig(
      defaultBranchConfig,
      this.deps.env,
      this.deps.fetchImpl,
    );
    if (!decisionConfig) {
      recordAttempt();
      this.deps.logEvent("github_token_permission_denied", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        requestedPermissions,
        reason: "decision_unconfigured_or_disabled",
      });
      return {
        approved: false,
        response: {
          ok: true,
          approved: false,
          reason:
            "No explicit programmatic approval found and the decision model is not configured or is disabled.",
          hint: "Ask an authorized user in this thread to reply with `agree to appeal` or `授权` to grant the requested permissions, then retry.",
        },
      };
    }

    const recentComments = await this.deps.github
      .listRecentIssueComments(p.installationId, p.owner, p.repo, p.issueNumber, { limit: 8 })
      .then((items) =>
        items.map((c) => ({
          actor: c.author,
          isBot: c.isBot,
          body: c.body,
          ...(c.createdAt ? { createdAt: c.createdAt } : {}),
        })),
      )
      .catch(() => []);

    const decide = this.deps.evaluatePermissionDecision ?? evaluatePermissionDecision;
    const decisionResult = await decide(
      {
        repoFullName: p.repoFullName,
        issueNumber: p.issueNumber,
        isPullRequest: p.isPullRequest,
        isForkPr: isReadOnlyTask && meta?.allowedPublishBranch === null && p.isPullRequest,
        title: p.title,
        ...(p.issueBody.trim().length > 0 ? { issueBody: p.issueBody } : {}),
        actor: p.actor,
        currentPermissions,
        requestedPermissions,
        reason,
        turnMessages,
        ...(recentComments.length > 0 ? { recentComments } : {}),
      },
      decisionConfig,
    );

    if (decisionResult.decision !== "allow") {
      recordAttempt();
      this.deps.logEvent("github_token_permission_denied", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        requestedPermissions,
        api: decisionResult.api,
        model: decisionResult.model,
        rawChoice: decisionResult.rawChoice ?? decisionResult.decision,
        ...(decisionResult.confidence !== undefined
          ? { confidence: decisionResult.confidence }
          : {}),
        ...(decisionResult.probability !== undefined
          ? { probability: decisionResult.probability }
          : {}),
        ...(decisionResult.noulProbability !== undefined
          ? { noulProbability: decisionResult.noulProbability }
          : {}),
        reason: decisionResult.reason ?? "denied_by_decision_model",
      });
      return {
        approved: false,
        response: {
          ok: true,
          approved: false,
          reason:
            decisionResult.reason ??
            "Permission escalation denied by decision model.",
          hint: "Ask an authorized user in this thread to reply with `agree to appeal` or `授权` (or explicitly confirm the requested GitHub action), then retry.",
        },
      };
    }

    return {
      approved: true,
      reason: decisionResult.reason ?? "Approved by decision model.",
    };
  }

  async handlePermissionRequest(
    payload: RequestGithubTokenPermissionsPayload,
    bearerToken: string | undefined,
  ): Promise<GithubTokenPermissionRequestResult> {
    const validated = this.validateDispatchedAttempt(payload, bearerToken);
    if (!validated.ok) {
      return validated;
    }
    const { job, payload: p, meta, isReadOnlyTask, nowMs } = validated;

    const requestedPermissions = parseGithubPermissionsMap(payload.permissions);
    const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    if (!requestedPermissions || reason.length === 0 || reason.length > 2000) {
      return {
        ok: false,
        statusCode: 400,
        error: "Invalid permissions map or reason",
      };
    }

    const currentPermissions =
      meta?.grantedPermissions ?? defaultTaskPermissions(isReadOnlyTask);
    if (permissionsAlreadySatisfied(currentPermissions, requestedPermissions)) {
      return {
        ok: true,
        approved: true,
        via: "already_granted",
        permissions: currentPermissions,
        reason: "Requested permissions are already granted for this task.",
      };
    }

    const maxRequests =
      this.deps.maxPermissionRequestsPerAttempt ?? DEFAULT_MAX_PERMISSION_REQUESTS_PER_ATTEMPT;
    if ((meta?.permissionRequestCount ?? 0) >= maxRequests) {
      return {
        ok: false,
        statusCode: 409,
        error: "Permission request limit exceeded for this attempt",
      };
    }

    const minIntervalMs =
      this.deps.permissionRequestMinIntervalMs ?? DEFAULT_PERMISSION_REQUEST_MIN_INTERVAL_MS;
    if (
      meta?.lastPermissionRequestAtMs !== undefined &&
      nowMs - meta.lastPermissionRequestAtMs < minIntervalMs
    ) {
      return {
        ok: false,
        statusCode: 429,
        error: "Permission request rate limit exceeded",
      };
    }

    const recordAttempt = (
      nextGranted?: Readonly<Record<string, GitHubPermissionLevel>>,
    ): void => {
      const latestMeta = this.deps.db.getJob(job.id)?.dispatchMeta ?? meta;
      if (!latestMeta) return;
      this.deps.db.updateJobDispatchMeta(job.id, {
        ...latestMeta,
        permissionRequestCount: (latestMeta.permissionRequestCount ?? 0) + 1,
        lastPermissionRequestAtMs: Date.now(),
        ...(nextGranted ? { grantedPermissions: nextGranted } : {}),
      });
    };

    const turnMessages = this.collectTurnMessages(job, p, meta);
    const prog = findProgrammaticPermissionApproval(turnMessages);
    let via: "programmatic" | "decision_model";
    let approvalReason: string;

    if (prog.approved) {
      via = "programmatic";
      approvalReason = `Programmatic approval matched (${prog.matchedPhrase ?? "approval"}) from @${prog.matchedActor ?? p.actor}.`;
    } else {
      const modelDecision = await this.evaluateModelEscalation({
        job,
        p,
        meta,
        isReadOnlyTask,
        currentPermissions,
        requestedPermissions,
        reason,
        turnMessages,
        recordAttempt: () => recordAttempt(),
      });
      if (!modelDecision.approved) {
        return modelDecision.response;
      }
      via = "decision_model";
      approvalReason = modelDecision.reason;
    }

    const mergedPermissions = mergeGithubPermissions(currentPermissions, requestedPermissions);
    try {
      const fresh = await this.deps.github.createScopedInstallationToken({
        installationId: p.installationId,
        repositoryName: p.repo,
        permissions: mergedPermissions,
      });
      this.track(job.id, fresh.token);
      recordAttempt(mergedPermissions);
      this.deps.db.renewLease(
        job.id,
        Math.max(this.deps.env.jobLeaseSeconds, this.deps.env.idleTimeoutSeconds + 180),
      );
      this.deps.logEvent("github_token_permission_granted", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        via,
        permissions: mergedPermissions,
        ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
      });
      return {
        ok: true,
        approved: true,
        via,
        token: fresh.token,
        ...(fresh.expiresAt ? { expiresAt: fresh.expiresAt } : {}),
        permissions: mergedPermissions,
        reason: approvalReason,
      };
    } catch (error) {
      recordAttempt();
      const message = redactSensitiveText(
        error instanceof Error ? error.message : String(error),
      );
      this.deps.logEvent("github_token_permission_mint_failed", {
        jobId: job.id,
        attempt: job.attempt,
        deliveryId: p.deliveryId,
        repo: p.repoFullName,
        requestedPermissions: mergedPermissions,
        error: message,
      });
      return {
        ok: true,
        approved: false,
        reason: `Failed to mint elevated GitHub token (the GitHub App installation may not have the requested permissions enabled): ${message.slice(0, 240)}`,
        hint: "Inform the user that the GitHub App installation lacks the requested repository permissions.",
      };
    }
  }
}
