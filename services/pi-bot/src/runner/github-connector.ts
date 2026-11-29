import { fetchWithRetry } from "../shared/http.js";

export interface GitHubConnectorOptions {
  readonly gatewayBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
}

interface PullRequestResponse {
  readonly number: number;
  readonly html_url: string;
}

export class GitHubConnectorError extends Error {
  readonly status: number;
  readonly endpoint: string;

  constructor(endpoint: string, status: number, body: string) {
    super(`GitHub connector request failed (${status}) for ${endpoint}: ${body}`);
    this.name = "GitHubConnectorError";
    this.status = status;
    this.endpoint = endpoint;
  }
}

export function encodeRepoPath(filePath: string): string {
  return filePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Tokenless Sprites GitHub Connector REST client.
 * Never holds or sends any GitHub token; relies on the Sprites gateway proxy
 * (`SPRITES_GITHUB_GATEWAY_URL`) for GitHub REST API reads, branch protection checks,
 * and Pull Request lookups/creation while native git commands use short-lived tokens.
 */
export class GitHubConnectorClient {
  readonly gatewayBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubConnectorOptions) {
    this.gatewayBaseUrl = options.gatewayBaseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private urlFor(apiPath: string): string {
    const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    return `${this.gatewayBaseUrl}${normalizedPath}`;
  }

  async requestRaw(
    apiPath: string,
    init: RequestInit = {},
    requestOpts: { readonly timeoutMs?: number; readonly retryUnsafe?: boolean } = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/vnd.github+json");
    }
    if (!headers.has("X-GitHub-Api-Version")) {
      headers.set("X-GitHub-Api-Version", "2022-11-28");
    }
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const response = await fetchWithRetry(
      this.urlFor(apiPath),
      {
        ...init,
        headers,
      },
      {
        fetchImpl: this.fetchImpl,
        timeoutMs: requestOpts.timeoutMs ?? 30_000,
        ...(requestOpts.retryUnsafe !== undefined ? { retryUnsafe: requestOpts.retryUnsafe } : {}),
      },
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new GitHubConnectorError(apiPath, response.status, body);
    }
    return response;
  }

  async requestJson<T>(
    apiPath: string,
    init: RequestInit = {},
    requestOpts: { readonly timeoutMs?: number; readonly retryUnsafe?: boolean } = {},
  ): Promise<T> {
    const response = await this.requestRaw(apiPath, init, requestOpts);
    return (await response.json()) as T;
  }

  /**
   * Verify via the GitHub Connector that `branch` is not marked as protected
   * (404 means the branch does not exist yet and may be created).
   */
  async assertBranchNotProtected(owner: string, repo: string, branch: string): Promise<void> {
    const cleanBranch = branch.replace(/^refs\/heads\//, "").trim();
    const repoPrefix = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    try {
      const branchInfo = await this.requestJson<{ protected?: boolean }>(
        `${repoPrefix}/branches/${encodeRepoPath(cleanBranch)}`,
      );
      if (branchInfo.protected === true) {
        throw new Error(`Refused to publish to protected branch "${cleanBranch}"`);
      }
    } catch (error) {
      if (error instanceof GitHubConnectorError && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  /**
   * Reuse an existing open Pull Request for `owner:head` or open a new one against `base`.
   */
  async ensurePullRequest(options: {
    readonly owner: string;
    readonly repo: string;
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
  }): Promise<{ number: number; url: string }> {
    const repoPrefix = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;
    const existing = await this.requestJson<PullRequestResponse[]>(
      `${repoPrefix}/pulls?state=open&head=${encodeURIComponent(`${options.owner}:${options.head}`)}`,
    );
    if (existing[0]) {
      return {
        number: existing[0].number,
        url: existing[0].html_url,
      };
    }

    const pr = await this.requestJson<PullRequestResponse>(`${repoPrefix}/pulls`, {
      method: "POST",
      body: JSON.stringify({
        title: options.title,
        head: options.head,
        base: options.base,
        body: options.body,
      }),
    });
    return {
      number: pr.number,
      url: pr.html_url,
    };
  }
}
