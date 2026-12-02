import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import {
  spriteTaskName,
  startSpriteTaskKeepalive,
  type SpriteTaskRequest,
} from "../../src/runner/sprite-task.js";

interface RequestCall {
  readonly method: "PUT" | "DELETE";
  readonly path: string;
  readonly body?: object;
}

describe("Sprite Tasks API keepalive", () => {
  it("registers, refreshes, and releases the task", async () => {
    const calls: RequestCall[] = [];
    const requestImpl: SpriteTaskRequest = async (method, path, body) => {
      calls.push({
        method,
        path,
        ...(body === undefined ? {} : { body }),
      });
    };

    const keepalive = await startSpriteTaskKeepalive({
      jobId: 43,
      attempt: 2,
      socketExists: () => true,
      heartbeatIntervalMs: 10,
      requestImpl,
      log: () => undefined,
    });

    expect(keepalive?.taskName).toBe("pi-bot-job-43-2");
    expect(calls).toEqual([
      {
        method: "PUT",
        path: "/v1/tasks/pi-bot-job-43-2",
        body: { expire: "5m" },
      },
    ]);

    await sleep(35);
    expect(calls.filter((call) => call.method === "PUT").length).toBeGreaterThanOrEqual(2);

    await keepalive!.stop();
    expect(calls.at(-1)).toEqual({
      method: "DELETE",
      path: "/v1/tasks/pi-bot-job-43-2",
    });
  });

  it("is a no-op outside a Sprite", async () => {
    let requests = 0;
    const keepalive = await startSpriteTaskKeepalive({
      jobId: 1,
      attempt: 1,
      socketExists: () => false,
      requestImpl: async () => {
        requests += 1;
      },
    });

    expect(keepalive).toBeNull();
    expect(requests).toBe(0);
  });

  it("logs a transient failure once and keeps retrying", async () => {
    const logs: string[] = [];
    let puts = 0;
    let deletes = 0;

    const keepalive = await startSpriteTaskKeepalive({
      jobId: 7,
      attempt: 1,
      socketExists: () => true,
      heartbeatIntervalMs: 10,
      log: (message) => logs.push(message),
      requestImpl: async (method) => {
        if (method === "PUT") {
          puts += 1;
          throw new Error("socket busy");
        }
        deletes += 1;
        throw Object.assign(new Error("task missing"), { statusCode: 404 });
      },
    });

    expect(keepalive).not.toBeNull();
    await sleep(35);
    expect(puts).toBeGreaterThanOrEqual(2);
    expect(logs.filter((message) => message.includes("keepalive failed"))).toHaveLength(1);

    await expect(keepalive!.stop()).resolves.toBeUndefined();
    expect(deletes).toBe(1);
  });

  it("derives a stable task name per job attempt", () => {
    expect(spriteTaskName(43, 1)).toBe("pi-bot-job-43-1");
    expect(spriteTaskName(43, 2)).toBe("pi-bot-job-43-2");
  });
});
