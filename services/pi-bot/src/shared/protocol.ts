import type { ResolvedGatewayConfig } from "./magpie-config.js";

export type AutoPublishMode = "pr" | "branch" | "none";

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
  readonly maxTurns?: number;
  readonly autoPublish: AutoPublishMode;
  readonly gateway: ResolvedGatewayConfig;
  readonly magpieDir?: string;
  /** Immutable Magpie bundle digest the Sprite must serve for this task. */
  readonly magpieBundleDigest?: string;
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
