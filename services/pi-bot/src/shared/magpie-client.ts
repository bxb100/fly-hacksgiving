import { createHash } from "node:crypto";

import { fetchWithRetry } from "./http.js";

function normalizeRootUrl(rawUrl: string): string {
  const stripped = rawUrl.trim().replace(/\/+$/, "");
  // Chat protocol base URLs may carry a version path (`/v1`, `/v1beta`); the library,
  // MCP Hub, and model-list endpoints always hang off the gateway root.
  return stripped.replace(/\/(?:v1|v1beta)$/, "");
}

export interface MagpieSkillBundle {
  readonly name: string;
  readonly called?: string;
  readonly note?: string;
  readonly agents: readonly string[];
  readonly files: Readonly<Record<string, Buffer>>;
  readonly exec: readonly string[];
}

export interface MagpieLibrarySnapshot {
  readonly etag: string;
  readonly instructionsActive: string;
  readonly instructionsText: string;
  readonly skills: readonly MagpieSkillBundle[];
}

export type FetchLibraryResult =
  | { readonly notModified: true; readonly etag: string }
  | { readonly notModified: false; readonly snapshot: MagpieLibrarySnapshot };

export interface MagpieMcpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

export interface MagpieMcpListResult {
  readonly tools: readonly MagpieMcpTool[];
  readonly hash: string;
}

interface RawBundleJson {
  readonly instructions?: {
    readonly active?: string;
    readonly sets?: ReadonlyArray<{ readonly id?: string; readonly name?: string }>;
  };
  readonly texts?: Readonly<Record<string, string>>;
  readonly skills?: ReadonlyArray<{
    readonly name?: string;
    readonly called?: string;
    readonly note?: string;
    readonly agents?: readonly string[];
    readonly files?: Readonly<Record<string, string>>;
    readonly exec?: readonly string[];
  }>;
}

export interface MagpieRemoteClientOptions {
  readonly gatewayUrl: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Client for `yetone/magpie`'s remote synchronization & MCP Hub endpoints:
 * - `GET /v1/magpie/library` (ETag-backed instructions + skills bundle)
 * - `GET /v1/magpie/agent-models` & `GET /v1/models`
 * - `POST /mcp/magpie/hub` (MCP Hub JSON-RPC)
 */
export class MagpieRemoteClient {
  readonly rootUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MagpieRemoteClientOptions) {
    this.rootUrl = normalizeRootUrl(options.gatewayUrl);
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  private parseLibraryBundle(rawText: string, headerEtag: string | null): MagpieLibrarySnapshot {
    const trimmedEtag = headerEtag?.trim();
    const computedEtag = `"${createHash("sha256").update(rawText).digest("hex").slice(0, 32)}"`;
    const etag = trimmedEtag && trimmedEtag.length > 0 ? trimmedEtag : computedEtag;

    const bundle = JSON.parse(rawText) as RawBundleJson;
    const activeId = bundle.instructions?.active?.trim() ?? "";
    const texts = bundle.texts ?? {};

    let instructionsText = "";
    if (activeId && typeof texts[activeId] === "string") {
      instructionsText = texts[activeId]!.trim();
    } else {
      const nonEmpty = Object.entries(texts)
        .filter(([, value]) => typeof value === "string" && value.trim().length > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, value]) => value.trim());
      instructionsText = nonEmpty.join("\n\n---\n\n");
    }

    const skills: MagpieSkillBundle[] = [];
    for (const item of bundle.skills ?? []) {
      const name = item.name?.trim();
      if (!name) continue;
      const decodedFiles: Record<string, Buffer> = {};
      for (const [relPath, b64] of Object.entries(item.files ?? {})) {
        if (typeof b64 === "string") {
          decodedFiles[relPath] = Buffer.from(b64, "base64");
        }
      }
      skills.push({
        name,
        ...(item.called ? { called: item.called } : {}),
        ...(item.note ? { note: item.note } : {}),
        agents: item.agents ?? [],
        files: decodedFiles,
        exec: item.exec ?? [],
      });
    }
    skills.sort((a, b) => a.name.localeCompare(b.name));

    return {
      etag,
      instructionsActive: activeId,
      instructionsText,
      skills,
    };
  }

  private async postMcpJsonRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    retryUnsafe: boolean,
  ): Promise<
    { readonly ok: true; readonly payload: T } | { readonly ok: false; readonly status: number; readonly body: string }
  > {
    const resp = await fetchWithRetry(
      `${this.rootUrl}/mcp/magpie/hub`,
      {
        method: "POST",
        headers: this.authHeaders({
          "Content-Type": "application/json",
          Accept: "application/json",
        }),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: method === "tools/list" ? 1 : Date.now(),
          method,
          params,
        }),
      },
      {
        fetchImpl: this.fetchImpl,
        timeoutMs,
        maxAttempts: 2,
        ...(retryUnsafe ? { retryUnsafe: true } : {}),
      },
    );
    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      return { ok: false, status: resp.status, body };
    }
    const payload = (await resp.json()) as T;
    return { ok: true, payload };
  }

  async fetchLibrary(ifNoneMatch?: string): Promise<FetchLibraryResult> {
    const headers: Record<string, string> = this.authHeaders({
      Accept: "application/json",
    });
    if (ifNoneMatch) {
      headers["If-None-Match"] = ifNoneMatch;
    }

    const resp = await fetchWithRetry(
      `${this.rootUrl}/v1/magpie/library`,
      { method: "GET", headers },
      { fetchImpl: this.fetchImpl, timeoutMs: 30_000 },
    );

    if (resp.status === 304) {
      return {
        notModified: true,
        etag: resp.headers.get("etag") ?? ifNoneMatch ?? "",
      };
    }

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      throw new Error(`GET /v1/magpie/library failed (${resp.status}): ${body}`);
    }

    const rawText = await resp.text();
    return {
      notModified: false,
      snapshot: this.parseLibraryBundle(rawText, resp.headers.get("etag")),
    };
  }

  async fetchDefaultModel(agentId = "pi"): Promise<string | null> {
    try {
      const agentResp = await fetchWithRetry(
        `${this.rootUrl}/v1/magpie/agent-models`,
        {
          method: "GET",
          headers: this.authHeaders({ Accept: "application/json" }),
        },
        { fetchImpl: this.fetchImpl, timeoutMs: 10_000, maxAttempts: 2 },
      );
      if (agentResp.ok) {
        const data = (await agentResp.json()) as {
          agents?: Record<string, Record<string, string>>;
        };
        const agentFields = data.agents?.[agentId];
        if (agentFields) {
          const picked = agentFields.model ?? Object.values(agentFields)[0];
          if (typeof picked === "string" && picked.trim().length > 0) {
            return picked.trim();
          }
        }
      }
    } catch {
      // Fall through to /v1/models
    }

    try {
      const modelsResp = await fetchWithRetry(
        `${this.rootUrl}/v1/models`,
        {
          method: "GET",
          headers: this.authHeaders({ Accept: "application/json" }),
        },
        { fetchImpl: this.fetchImpl, timeoutMs: 10_000, maxAttempts: 2 },
      );
      if (modelsResp.ok) {
        const data = (await modelsResp.json()) as {
          data?: ReadonlyArray<{ id?: string; kind?: string }>;
        };
        const chatModel = (data.data ?? []).find(
          (m) => typeof m.id === "string" && (!m.kind || m.kind === "chat"),
        );
        if (chatModel?.id) {
          return chatModel.id.trim();
        }
      }
    } catch {
      // Ignore fallback failures
    }

    return null;
  }

  async listMcpHubTools(): Promise<MagpieMcpListResult> {
    try {
      const res = await this.postMcpJsonRpc<{
        result?: { tools?: MagpieMcpTool[] };
        error?: unknown;
      }>("tools/list", {}, 10_000, true);
      if (!res.ok) {
        return { tools: [], hash: "" };
      }

      const payload = res.payload;
      if (payload.error || !Array.isArray(payload.result?.tools)) {
        return { tools: [], hash: "" };
      }

      const tools = [...payload.result.tools].sort((a, b) => a.name.localeCompare(b.name));
      if (tools.length === 0) {
        return { tools: [], hash: "" };
      }
      const hash = createHash("sha256")
        .update(JSON.stringify(tools))
        .digest("hex")
        .slice(0, 16);
      return { tools, hash };
    } catch {
      return { tools: [], hash: "" };
    }
  }

  async callMcpHubTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; content: Array<{ type: "text"; text: string }> }> {
    const res = await this.postMcpJsonRpc<{
      result?: {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
      };
      error?: { message?: string };
    }>("tools/call", { name, arguments: args }, 60_000, false);

    if (!res.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: `MCP Hub call failed (${res.status}): ${res.body}` }],
      };
    }

    const payload = res.payload;
    if (payload.error) {
      return {
        isError: true,
        content: [{ type: "text", text: payload.error.message ?? "MCP Hub JSON-RPC error" }],
      };
    }

    const textParts = (payload.result?.content ?? [])
      .map((item) => (typeof item.text === "string" ? item.text : JSON.stringify(item)))
      .filter((t) => t.length > 0);

    return {
      isError: payload.result?.isError === true,
      content: [{ type: "text", text: textParts.join("\n") || "(empty MCP result)" }],
    };
  }
}
