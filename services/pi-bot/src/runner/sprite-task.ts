import { existsSync } from "node:fs";
import { request } from "node:http";

const DEFAULT_API_SOCKET = "/.sprite/api.sock";
const DEFAULT_TASK_EXPIRY = "5m";
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export type SpriteTaskRequest = (
  method: "PUT" | "DELETE",
  path: string,
  body?: object,
) => Promise<void>;

export interface SpriteTaskKeepaliveOptions {
  readonly jobId: number;
  readonly attempt: number;
  readonly socketPath?: string;
  readonly taskExpiry?: string;
  readonly heartbeatIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly socketExists?: () => boolean;
  readonly requestImpl?: SpriteTaskRequest;
  readonly log?: (message: string) => void;
}

export interface SpriteTaskKeepalive {
  readonly taskName: string;
  stop(): Promise<void>;
}

export function spriteTaskName(jobId: number, attempt: number): string {
  return `pi-bot-job-${jobId}-${attempt}`;
}

function createHttpTaskRequest(options: {
  readonly socketPath: string;
  readonly timeoutMs: number;
}): SpriteTaskRequest {
  return (method, path, body) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath: options.socketPath,
          hostname: "sprite",
          method,
          path,
          headers: {
            Host: "sprite",
            ...(payload === undefined
              ? {}
              : {
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(payload),
                }),
          },
        },
        (response) => {
          let responseBody = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            if (responseBody.length < 8_192) responseBody += chunk;
          });
          response.on("end", () => {
            const status = response.statusCode ?? 0;
            if ((status >= 200 && status < 300) || (method === "DELETE" && status === 404)) {
              resolve();
              return;
            }
            const error = new Error(
              `Sprite Tasks API returned HTTP ${status}${responseBody ? `: ${responseBody.trim()}` : ""}`,
            ) as Error & { statusCode?: number };
            error.statusCode = status;
            reject(error);
          });
        },
      );

      req.setTimeout(options.timeoutMs, () => {
        req.destroy(new Error("Sprite Tasks API request timed out"));
      });
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
}

/**
 * Hold the current Sprite awake while a detached runner task is executing.
 *
 * Fly Sprites pause to `warm` shortly after the last exec session activity; a
 * detached process does not count as activity by itself. The Tasks API is the
 * supported keepalive mechanism. Outside a Sprite the API socket is absent and
 * this function is a no-op.
 */
export async function startSpriteTaskKeepalive(
  options: SpriteTaskKeepaliveOptions,
): Promise<SpriteTaskKeepalive | null> {
  const socketPath = options.socketPath ?? DEFAULT_API_SOCKET;
  const socketExists = options.socketExists ?? (() => existsSync(socketPath));
  if (!socketExists()) return null;

  const taskName = spriteTaskName(options.jobId, options.attempt);
  const taskPath = `/v1/tasks/${encodeURIComponent(taskName)}`;
  const taskExpiry = options.taskExpiry ?? DEFAULT_TASK_EXPIRY;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const requestImpl =
    options.requestImpl ??
    createHttpTaskRequest({
      socketPath,
      timeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
  const log =
    options.log ??
    ((message: string) => {
      console.error(message);
    });

  let desiredActive = true;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let operationQueue: Promise<void> = Promise.resolve();
  let failureLogged = false;

  const serialize = (operation: () => Promise<void>): Promise<void> => {
    const run = operationQueue.then(operation, operation);
    operationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const refresh = async (): Promise<void> => {
    if (!desiredActive) return;
    try {
      await requestImpl("PUT", taskPath, { expire: taskExpiry });
      failureLogged = false;
    } catch (error) {
      if (failureLogged) return;
      failureLogged = true;
      log(
        `[pi-bot-runner] Sprite keepalive failed for ${taskName}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  await serialize(refresh);

  if (desiredActive && heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      void serialize(refresh);
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  return {
    taskName,
    async stop(): Promise<void> {
      desiredActive = false;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      if (!socketExists()) return;
      await serialize(async () => {
        try {
          await requestImpl("DELETE", taskPath);
        } catch (error) {
          log(
            `[pi-bot-runner] Sprite keepalive cleanup failed for ${taskName}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      });
    },
  };
}
