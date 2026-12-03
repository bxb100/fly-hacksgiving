import { fetchWithRetry } from "../shared/http.js";

/**
 * Derive the GitHub REST API base for a repository remote.
 * github.com remotes map to api.github.com; GitHub Enterprise remotes use
 * `<origin>/api/v3`. Anything unparseable falls back to github.com.
 */
export function apiBaseForRemote(remoteUrl?: string | undefined): string {
  if (!remoteUrl) return "https://api.github.com";
  try {
    const url = new URL(remoteUrl);
    if (url.hostname === "github.com" || url.hostname.endsWith(".github.com")) {
      return "https://api.github.com";
    }
    return `${url.origin}/api/v3`;
  } catch {
    return "https://api.github.com";
  }
}

export interface EnsurePullRequestViaApiOptions {
  /** GitHub REST API base, e.g. https://api.github.com */
  readonly apiBase: string;
  readonly owner: string;
  readonly repo: string;
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  /** Task-scoped GitHub App installation token. Required. */
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Reuse an existing open Pull Request for `owner:head`, or create one against
 * `base`, authenticating with the task's installation token so GitHub
 * attributes the PR to the App identity (`<slug>[bot]`) instead of the
 * Sprites Connector's user-bound credential (#22).
 */
export async function ensurePullRequestViaApi(
  options: EnsurePullRequestViaApiOptions,
): Promise<{ number: number; url: string }> {
  const repoPrefix = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${options.token}`,
  };
  const fetchOpts = {
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    timeoutMs: 30_000,
  };

  const listUrl =
    `${options.apiBase}${repoPrefix}/pulls?state=open` +
    `&head=${encodeURIComponent(`${options.owner}:${options.head}`)}`;
  const listResp = await fetchWithRetry(listUrl, { headers }, fetchOpts);
  if (!listResp.ok) {
    const text = await listResp.text().catch(() => "");
    throw new Error(`Failed to list pull requests (${listResp.status}): ${text}`);
  }
  const open = (await listResp.json()) as Array<{ number: number; html_url: string }>;
  if (open[0]) {
    return { number: open[0].number, url: open[0].html_url };
  }

  const createResp = await fetchWithRetry(
    `${options.apiBase}${repoPrefix}/pulls`,
    {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: options.title,
        head: options.head,
        base: options.base,
        body: options.body,
      }),
    },
    fetchOpts,
  );
  if (!createResp.ok) {
    const text = await createResp.text().catch(() => "");
    throw new Error(`Failed to create pull request (${createResp.status}): ${text}`);
  }
  const pr = (await createResp.json()) as { number: number; html_url: string };
  return { number: pr.number, url: pr.html_url };
}
