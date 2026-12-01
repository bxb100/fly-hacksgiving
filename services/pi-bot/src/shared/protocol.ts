import type { ResolvedGatewayConfig } from "./magpie-config.js";

export type AutoPublishMode = "pr" | "branch" | "none";

export type GitHubPermissionLevel = "read" | "write";

const PERMISSION_LEVEL_RANK: Readonly<Record<GitHubPermissionLevel, number>> = {
  read: 1,
  write: 2,
};

const VALID_GITHUB_PERMISSION_KEY_RE = /^[a-z][a-z0-9_]*$/;

/**
 * Validate and normalize a raw GitHub App repository permissions mapping.
 * Returns `null` if the input is not a plain object with 1..32 valid entries.
 */
export function parseGithubPermissionsMap(
  raw: unknown,
): Record<string, GitHubPermissionLevel> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 32) {
    return null;
  }
  const normalized: Record<string, GitHubPermissionLevel> = {};
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim();
    if (!VALID_GITHUB_PERMISSION_KEY_RE.test(key)) {
      return null;
    }
    if (rawVal !== "read" && rawVal !== "write") {
      return null;
    }
    normalized[key] = rawVal;
  }
  return normalized;
}

/**
 * Return `true` when every requested scope is already granted at the same or higher level.
 */
export function permissionsAlreadySatisfied(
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

/**
 * Merge newly granted permissions into the active task permissions without ever downgrading.
 */
export function mergeGithubPermissions(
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

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

export interface MaterializePayload {
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly destDir: string;
  readonly remoteUrl?: string;
  readonly gitIdentity?: GitIdentity;
}

export interface MaterializeResult {
  readonly sha: string;
  readonly method: "git";
  readonly fileCount: number;
}

export interface BootstrapRailpackPayload {
  readonly repoDir: string;
  readonly outDir: string;
  readonly runBuild?: boolean;
}

export interface BootstrapRailpackResult {
  readonly planPath: string;
  readonly envJsonPath: string;
  readonly envShPath: string;
  readonly executedSteps: readonly string[];
}

export interface SteerMessagePayload {
  readonly id: number;
  readonly deliveryId: string;
  readonly actor: string;
  readonly prompt: string;
  readonly createdAt: string;
}

export interface RunnerCallbackConfig {
  readonly url: string;
  readonly tokenRefreshUrl?: string;
  readonly tokenPermissionRequestUrl?: string;
  readonly jobId: number;
  readonly attempt: number;
}

export interface RunnerRunningState {
  readonly jobId: number;
  readonly attempt: number;
  readonly deliveryId: string;
  readonly pid: number;
  readonly startedAt: string;
  readonly lastProgressAt?: string;
}

export interface RunnerTaskPayload {
  readonly outputPath: string;
  readonly runningStatePath?: string;
  readonly sessionPath: string;
  readonly repoDir: string;
  readonly gatewayBaseUrl: string;
  readonly remoteUrl?: string;
  readonly owner: string;
  readonly repo: string;
  readonly baseSha: string;
  readonly targetSha: string;
  readonly targetBranch: string;
  readonly defaultBranch: string;
  readonly allowedPublishBranch: string | null;
  readonly deliveryId: string;
  readonly issueNumber: number;
  readonly isPullRequest: boolean;
  readonly isForkPr: boolean;
  readonly requestId: string;
  readonly prompt: string;
  readonly timeoutSeconds: number;
  readonly idleTimeoutSeconds?: number;
  readonly maxRuntimeSeconds?: number;
  readonly githubTokenExpiresAt?: string;
  readonly githubTokenPermissions?: Readonly<Record<string, GitHubPermissionLevel>>;
  readonly maxTurns?: number;
  readonly autoPublish: AutoPublishMode;
  readonly gateway: ResolvedGatewayConfig;
  readonly magpieDir?: string;
  readonly magpieMcpEnabled?: boolean;
  readonly gitIdentity?: GitIdentity;
  readonly steerInboxDir?: string;
  readonly steerPollIntervalMs?: number;
  readonly callback?: RunnerCallbackConfig;
}

export interface PublishOutcome {
  readonly branchName: string;
  readonly commitSha: string;
  readonly commitUrl?: string;
  readonly prNumber?: number;
  readonly prUrl?: string;
}

export interface RunnerTaskResult {
  readonly success: boolean;
  readonly response: string;
  readonly error?: string;
  readonly syncMethod?: "none" | "git";
  readonly published?: PublishOutcome;
  readonly reports?: readonly string[];
  readonly steeredDeliveryIds?: readonly string[];
  readonly jobId?: number;
  readonly attempt?: number;
  readonly deliveryId?: string;
}

export interface TaskCompleteCallbackPayload {
  readonly jobId: number;
  readonly attempt: number;
  readonly deliveryId: string;
  readonly exitCode: number;
}

export interface RefreshGithubTokenRequestPayload {
  readonly jobId: number;
  readonly attempt: number;
  readonly deliveryId: string;
}

export interface RefreshGithubTokenResponsePayload {
  readonly ok: true;
  readonly token: string;
  readonly expiresAt?: string;
}

export type PermissionApprovalVia =
  | "already_granted"
  | "programmatic"
  | "decision_model";

export interface RequestGithubTokenPermissionsPayload {
  readonly jobId: number;
  readonly attempt: number;
  readonly deliveryId: string;
  readonly permissions: Readonly<Record<string, GitHubPermissionLevel>>;
  readonly reason: string;
}

export type RequestGithubTokenPermissionsResponsePayload =
  | {
      readonly ok: true;
      readonly approved: true;
      readonly via: PermissionApprovalVia;
      readonly token?: string;
      readonly expiresAt?: string;
      readonly permissions: Readonly<Record<string, GitHubPermissionLevel>>;
      readonly reason?: string;
    }
  | {
      readonly ok: true;
      readonly approved: false;
      readonly reason: string;
      readonly hint: string;
    };
