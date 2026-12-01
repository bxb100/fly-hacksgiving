import { createHmac, createPrivateKey, timingSafeEqual } from "node:crypto";

import { createAppAuth } from "@octokit/auth-app";
import { request as octokitRequest } from "@octokit/request";

import { fetchWithRetry } from "../shared/http.js";
import type { GitHubPermissionLevel, GitIdentity } from "../shared/protocol.js";

export type { GitHubPermissionLevel };

export interface ScopedInstallationTokenOptions {
  readonly installationId: number;
  readonly repositoryName: string;
  readonly permissions: Readonly<Record<string, GitHubPermissionLevel>>;
}

export interface ScopedInstallationToken {
  readonly token: string;
  readonly expiresAt?: string;
}

export interface GitHubAppOptions {
  readonly appId: string;
  readonly privateKeyPem: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface PullRequestMetadata {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly isFork: boolean;
}

export interface IssueCommentSummary {
  readonly id: number;
  readonly author: string;
  readonly isBot: boolean;
  readonly body: string;
  readonly createdAt: string;
}

export type GitHubReaction = "eyes" | "rocket" | "confused";

export type GitHubReactionTarget =
  | { readonly kind: "issue"; readonly issueNumber: number }
  | { readonly kind: "issue_comment"; readonly commentId: number }
  | { readonly kind: "pr_review_comment"; readonly commentId: number };

export function reactionTargetOf(payload: {
  readonly triggerItemType: "issue" | "issue_comment" | "pr_review_comment";
  readonly triggerCommentId?: number;
  readonly issueNumber: number;
}): GitHubReactionTarget {
  if (payload.triggerItemType === "issue_comment" && payload.triggerCommentId !== undefined) {
    return { kind: "issue_comment", commentId: payload.triggerCommentId };
  }
  if (payload.triggerItemType === "pr_review_comment" && payload.triggerCommentId !== undefined) {
    return { kind: "pr_review_comment", commentId: payload.triggerCommentId };
  }
  return { kind: "issue", issueNumber: payload.issueNumber };
}

export function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const expectedHex = createHmac("sha256", secret).update(rawBody).digest("hex");
  const expected = Buffer.from(`sha256=${expectedHex}`, "utf8");
  const actual = Buffer.from(signatureHeader.trim(), "utf8");
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

function ensurePkcs8Pem(pem: string): string {
  try {
    return createPrivateKey(pem).export({ type: "pkcs8", format: "pem" }).toString();
  } catch {
    return pem;
  }
}

/**
 * GitHub App client used inside the Control Plane (`services/pi-bot`).
 * Uses `@octokit/auth-app` for control-plane API calls and minting short-lived,
 * single-repository scoped installation tokens for Sprite git operations.
 */
export class GitHubAppClient {
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly appAuth: ReturnType<typeof createAppAuth>;
  private readonly uncachedAppAuth: ReturnType<typeof createAppAuth>;
  private botGitIdentity: GitIdentity | undefined;
  private botGitIdentityInflight: Promise<GitIdentity> | undefined;

  constructor(options: GitHubAppOptions) {
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;

    const pkcs8Key = ensurePkcs8Pem(options.privateKeyPem);
    const customRequest = octokitRequest.defaults({
      baseUrl: this.apiBaseUrl,
      headers: {
        "user-agent": "pi-bot-fly",
      },
      request: {
        fetch: this.fetchImpl,
      },
    });

    this.appAuth = createAppAuth({
      appId: options.appId,
      privateKey: pkcs8Key,
      request: customRequest,
    });

    this.uncachedAppAuth = createAppAuth({
      appId: options.appId,
      privateKey: pkcs8Key,
      request: customRequest,
      cache: {
        get: () => "",
        set: () => undefined,
      },
    });
  }

  async getInstallationToken(installationId: number): Promise<string> {
    const auth = await this.appAuth({
      type: "installation",
      installationId,
    });
    return auth.token;
  }

  /**
   * Resolve and cache the GitHub App bot's git author/committer identity
   * (`<slug>[bot]` and `<id>+<slug>[bot]@users.noreply.github.com`).
   */
  async getBotGitIdentity(installationId: number): Promise<GitIdentity> {
    if (this.botGitIdentity) {
      return this.botGitIdentity;
    }
    if (this.botGitIdentityInflight) {
      return await this.botGitIdentityInflight;
    }

    const loader = (async (): Promise<GitIdentity> => {
      const { token: jwt } = await this.appAuth({ type: "app" });
      const appResp = await fetchWithRetry(
        `${this.apiBaseUrl}/app`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${jwt}`,
            "User-Agent": "pi-bot-fly",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        },
        { fetchImpl: this.fetchImpl, timeoutMs: 30_000 },
      );
      if (!appResp.ok) {
        const text = await appResp.text().catch(() => "");
        throw new Error(`Failed to fetch GitHub App metadata (${appResp.status}): ${text}`);
      }
      const appData = (await appResp.json()) as { slug?: string };
      const slug = typeof appData.slug === "string" ? appData.slug.trim() : "";
      if (!slug) {
        throw new Error("GitHub App metadata response is missing a valid slug");
      }

      const botLogin = `${slug}[bot]`;
      const userResp = await this.request(
        installationId,
        `/users/${encodeURIComponent(botLogin)}`,
      );
      if (!userResp.ok) {
        const text = await userResp.text().catch(() => "");
        throw new Error(`Failed to fetch bot user ${botLogin} (${userResp.status}): ${text}`);
      }
      const userData = (await userResp.json()) as { id?: number; login?: string };
      if (typeof userData.id !== "number" || !Number.isFinite(userData.id) || userData.id <= 0) {
        throw new Error(`GitHub user response for ${botLogin} is missing a valid numeric id`);
      }

      const login =
        typeof userData.login === "string" && userData.login.trim().length > 0
          ? userData.login.trim()
          : botLogin;
      const identity: GitIdentity = {
        name: login,
        email: `${userData.id}+${login}@users.noreply.github.com`,
      };
      this.botGitIdentity = identity;
      return identity;
    })().finally(() => {
      this.botGitIdentityInflight = undefined;
    });

    this.botGitIdentityInflight = loader;
    return await loader;
  }

  /**
   * Mint a fresh, uncached, single-repository, minimum-privilege installation access token
   * for transient Sprite git operations. Always pair with `revokeInstallationToken` in `finally`.
   */
  async createScopedInstallationToken(
    options: ScopedInstallationTokenOptions,
  ): Promise<ScopedInstallationToken> {
    const auth = await this.uncachedAppAuth({
      type: "installation",
      installationId: options.installationId,
      repositoryNames: [options.repositoryName],
      permissions: { ...options.permissions },
      refresh: true,
    });
    return {
      token: auth.token,
      ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}),
    };
  }

  /**
   * Immediately revoke a short-lived installation token via `DELETE /installation/token`.
   * Ignores 401/404 responses for already-expired or already-revoked tokens.
   */
  async revokeInstallationToken(token: string): Promise<void> {
    if (!token) return;
    const response = await fetchWithRetry(
      `${this.apiBaseUrl}/installation/token`,
      {
        method: "DELETE",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "pi-bot-fly",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
      { fetchImpl: this.fetchImpl, timeoutMs: 15_000, maxAttempts: 2 },
    );
    if (!response.ok && response.status !== 401 && response.status !== 404) {
      const text = await response.text().catch(() => "");
      throw new Error(`Failed to revoke installation token (${response.status}): ${text}`);
    }
  }

  private async request(
    installationId: number,
    apiPath: string,
    init: RequestInit = {},
    retryUnsafe = false,
  ): Promise<Response> {
    const token = await this.getInstallationToken(installationId);
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/vnd.github+json");
    }
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("User-Agent", "pi-bot-fly");
    headers.set("X-GitHub-Api-Version", "2022-11-28");
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    return fetchWithRetry(
      `${this.apiBaseUrl}${normalizedPath}`,
      {
        ...init,
        headers,
      },
      { fetchImpl: this.fetchImpl, retryUnsafe, timeoutMs: 30_000 },
    );
  }

  async getBranchHead(
    installationId: number,
    owner: string,
    repo: string,
    branch: string,
  ): Promise<{ sha: string; protected: boolean } | null> {
    const encodedBranch = branch
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodedBranch}`,
    );
    if (resp.status === 404) {
      return null;
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Failed to fetch branch ${branch} (${resp.status}): ${text}`);
    }
    const data = (await resp.json()) as {
      commit: { sha: string };
      protected?: boolean;
    };
    return {
      sha: data.commit.sha,
      protected: data.protected === true,
    };
  }

  async getFileContent(
    installationId: number,
    owner: string,
    repo: string,
    filePath: string,
    ref?: string,
  ): Promise<string | null> {
    const encodedPath = filePath
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}${query}`,
    );
    if (resp.status === 404) {
      return null;
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Failed to fetch ${filePath} (${resp.status}): ${text}`);
    }
    const json = (await resp.json()) as { content?: string; encoding?: string };
    if (typeof json.content !== "string") {
      return null;
    }
    if (json.encoding === "base64") {
      return Buffer.from(json.content.replace(/\n/g, ""), "base64").toString("utf8");
    }
    return json.content;
  }

  async getCommitSha(
    installationId: number,
    owner: string,
    repo: string,
    ref: string,
  ): Promise<string> {
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Failed to resolve ref ${ref} (${resp.status}): ${text}`);
    }
    const data = (await resp.json()) as { sha: string };
    return data.sha;
  }

  async getRepositoryDefaultBranch(
    installationId: number,
    owner: string,
    repo: string,
  ): Promise<string> {
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Failed to fetch repo metadata (${resp.status}): ${text}`);
    }
    const data = (await resp.json()) as { default_branch: string };
    return data.default_branch;
  }

  async getPullRequest(
    installationId: number,
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<PullRequestMetadata> {
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Failed to fetch PR #${prNumber} (${resp.status}): ${text}`);
    }
    const pr = (await resp.json()) as {
      number: number;
      title: string;
      body: string | null;
      base: { ref: string; sha: string; repo?: { full_name?: string } };
      head: { ref: string; sha: string; repo?: { full_name?: string } | null };
    };

    const baseFull = pr.base.repo?.full_name ?? `${owner}/${repo}`;
    const headFull = pr.head.repo?.full_name ?? "";
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body,
      baseRef: pr.base.ref,
      baseSha: pr.base.sha,
      headRef: pr.head.ref,
      headSha: pr.head.sha,
      isFork: headFull.toLowerCase() !== baseFull.toLowerCase(),
    };
  }

  async getPullRequestDiff(
    installationId: number,
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<string> {
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
      { headers: { Accept: "application/vnd.github.v3.diff" } },
    );
    if (!resp.ok) {
      return "";
    }
    return await resp.text();
  }

  async listRecentIssueComments(
    installationId: number,
    owner: string,
    repo: string,
    issueNumber: number,
    options?: { readonly limit?: number; readonly excludeCommentId?: number },
  ): Promise<IssueCommentSummary[]> {
    const limit = Math.max(1, options?.limit ?? 8);
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments?per_page=100`,
    );
    if (!resp.ok) {
      return [];
    }
    const items = (await resp.json().catch(() => [])) as Array<{
      id?: number;
      body?: string | null;
      created_at?: string;
      user?: { login?: string; type?: string } | null;
    }>;
    if (!Array.isArray(items)) {
      return [];
    }
    const filtered = items.filter(
      (item) =>
        typeof item.id === "number" &&
        (options?.excludeCommentId === undefined || item.id !== options.excludeCommentId),
    );
    return filtered.slice(-limit).map((item) => {
      const login = item.user?.login?.trim() || "unknown";
      const isBot =
        (item.user?.type ?? "").toLowerCase() === "bot" ||
        login.toLowerCase().endsWith("[bot]");
      return {
        id: item.id!,
        author: login,
        isBot,
        body: item.body ?? "",
        createdAt: item.created_at ?? "",
      };
    });
  }

  async createComment(
    installationId: number,
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
  ): Promise<number | undefined> {
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`,
      {
        method: "POST",
        body: JSON.stringify({ body }),
      },
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Failed to post comment on #${issueNumber} (${resp.status}): ${text}`);
    }
    const json = (await resp.json().catch(() => undefined)) as { id?: number } | undefined;
    return json?.id;
  }

  async updateComment(
    installationId: number,
    owner: string,
    repo: string,
    commentId: number,
    body: string,
  ): Promise<void> {
    const resp = await this.request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}`,
      {
        method: "PATCH",
        body: JSON.stringify({ body }),
      },
      true,
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Failed to update comment ${commentId} (${resp.status}): ${text}`);
    }
  }

  async upsertBranchFile(
    installationId: number,
    owner: string,
    repo: string,
    options: {
      readonly baseBranch: string;
      readonly branchName: string;
      readonly filePath: string;
      readonly content: string;
      readonly commitMessage: string;
      readonly resetBranchToBase?: boolean;
    },
  ): Promise<void> {
    const repoPrefix = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const baseSha = await this.getCommitSha(installationId, owner, repo, options.baseBranch);
    const cleanBranch = options.branchName.replace(/^refs\/heads\//, "");
    const encodedBranch = cleanBranch
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");

    const refResp = await this.request(
      installationId,
      `${repoPrefix}/git/ref/heads/${encodedBranch}`,
    );

    if (refResp.status === 404) {
      const createRefResp = await this.request(installationId, `${repoPrefix}/git/refs`, {
        method: "POST",
        body: JSON.stringify({
          ref: `refs/heads/${cleanBranch}`,
          sha: baseSha,
        }),
      });
      if (!createRefResp.ok) {
        const text = await createRefResp.text().catch(() => "");
        throw new Error(`Failed to create branch ${cleanBranch} (${createRefResp.status}): ${text}`);
      }
    } else if (!refResp.ok) {
      const text = await refResp.text().catch(() => "");
      throw new Error(`Failed to check branch ${cleanBranch} (${refResp.status}): ${text}`);
    } else if (options.resetBranchToBase) {
      const resetResp = await this.request(
        installationId,
        `${repoPrefix}/git/refs/heads/${encodedBranch}`,
        {
          method: "PATCH",
          body: JSON.stringify({ sha: baseSha, force: true }),
        },
        true,
      );
      if (!resetResp.ok) {
        const text = await resetResp.text().catch(() => "");
        throw new Error(`Failed to reset branch ${cleanBranch} (${resetResp.status}): ${text}`);
      }
    }

    const encodedFile = options.filePath
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    let existingFileSha: string | undefined;
    const existingResp = await this.request(
      installationId,
      `${repoPrefix}/contents/${encodedFile}?ref=${encodeURIComponent(cleanBranch)}`,
    );
    if (existingResp.ok) {
      const existingJson = (await existingResp.json()) as { sha?: string; content?: string; encoding?: string };
      existingFileSha = existingJson.sha;
      if (typeof existingJson.content === "string" && existingJson.encoding === "base64") {
        const currentText = Buffer.from(existingJson.content.replace(/\n/g, ""), "base64").toString("utf8");
        if (currentText === options.content) {
          return;
        }
      }
    }

    const putResp = await this.request(
      installationId,
      `${repoPrefix}/contents/${encodedFile}`,
      {
        method: "PUT",
        body: JSON.stringify({
          message: options.commitMessage,
          content: Buffer.from(options.content, "utf8").toString("base64"),
          branch: cleanBranch,
          ...(existingFileSha ? { sha: existingFileSha } : {}),
        }),
      },
      true,
    );
    if (!putResp.ok) {
      const text = await putResp.text().catch(() => "");
      throw new Error(`Failed to write ${options.filePath} on ${cleanBranch} (${putResp.status}): ${text}`);
    }
  }

  async openOrUpdatePullRequest(
    installationId: number,
    owner: string,
    repo: string,
    options: {
      readonly head: string;
      readonly base: string;
      readonly title: string;
      readonly body: string;
    },
  ): Promise<{ number: number; url: string; created: boolean }> {
    const repoPrefix = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const listResp = await this.request(
      installationId,
      `${repoPrefix}/pulls?state=open&head=${encodeURIComponent(`${owner}:${options.head}`)}`,
    );
    if (listResp.ok) {
      const existing = (await listResp.json()) as Array<{ number: number; html_url: string }>;
      if (existing[0]) {
        await this.request(
          installationId,
          `${repoPrefix}/pulls/${existing[0].number}`,
          {
            method: "PATCH",
            body: JSON.stringify({ title: options.title, body: options.body }),
          },
          true,
        );
        return { number: existing[0].number, url: existing[0].html_url, created: false };
      }
    }

    const createResp = await this.request(installationId, `${repoPrefix}/pulls`, {
      method: "POST",
      body: JSON.stringify({
        title: options.title,
        head: options.head,
        base: options.base,
        body: options.body,
      }),
    });
    if (!createResp.ok) {
      const text = await createResp.text().catch(() => "");
      throw new Error(`Failed to open PR from ${options.head} (${createResp.status}): ${text}`);
    }
    const created = (await createResp.json()) as { number: number; html_url: string };
    return { number: created.number, url: created.html_url, created: true };
  }

  async addReaction(
    installationId: number,
    owner: string,
    repo: string,
    target: GitHubReactionTarget,
    reaction: GitHubReaction,
  ): Promise<number | undefined> {
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const endpoint =
      target.kind === "issue"
        ? `${repoPath}/issues/${target.issueNumber}/reactions`
        : target.kind === "issue_comment"
          ? `${repoPath}/issues/comments/${target.commentId}/reactions`
          : `${repoPath}/pulls/comments/${target.commentId}/reactions`;

    const resp = await this.request(installationId, endpoint, {
      method: "POST",
      body: JSON.stringify({ content: reaction }),
    });
    if (!resp.ok) {
      return undefined;
    }
    const json = (await resp.json().catch(() => undefined)) as { id?: number } | undefined;
    return json?.id;
  }

  async deleteReaction(
    installationId: number,
    owner: string,
    repo: string,
    target: GitHubReactionTarget,
    reactionId: number,
  ): Promise<void> {
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const endpoint =
      target.kind === "issue"
        ? `${repoPath}/issues/${target.issueNumber}/reactions/${reactionId}`
        : target.kind === "issue_comment"
          ? `${repoPath}/issues/comments/${target.commentId}/reactions/${reactionId}`
          : `${repoPath}/pulls/comments/${target.commentId}/reactions/${reactionId}`;

    await this.request(installationId, endpoint, { method: "DELETE" }).catch(() => undefined);
  }
}
