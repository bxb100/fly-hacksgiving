import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  MAGPIE_BUNDLE_KEEP_VERSIONS,
  MAGPIE_BUNDLE_MANIFEST_FILENAME,
  MAGPIE_BUNDLE_POINTER_FILENAME,
  MAGPIE_SKILL_MD_MAX_BYTES,
  type MagpieBundleManifest,
  type MagpieBundlePointer,
} from "../src/shared/magpie-bundle.js";
import type { FetchLibraryResult, MagpieLibrarySnapshot } from "../src/shared/magpie-client.js";
import {
  MagpieBundleError,
  computeBundleDigest,
  ensureMagpieBundle,
  parseMagpieBundleFallback,
  readActiveMagpieBundle,
  validateLibraryBundle,
  type MagpieBundleLimits,
} from "../src/server/magpie-bundle.js";
import type { EffectiveMagpiePolicy } from "../src/server/magpie-policy.js";
import type {
  SpriteCheckpointInfo,
  SpriteExecOutput,
  SpriteInstance,
} from "../src/server/sprites.js";
import { loadMagpieContext, loadMagpieSkillInstructions } from "../src/runner/context-files.js";

const MAGPIE_DIR = "/opt/pi-bot/magpie";

interface StoredFile {
  readonly data: Buffer;
  readonly mode: number | undefined;
  readonly order: number;
}

/** In-memory Sprite with just enough POSIX emulation for the atomic bundle switch. */
class MemorySprite implements SpriteInstance {
  readonly name = "pi-memory";
  readonly files = new Map<string, StoredFile>();
  readonly commands: string[] = [];
  private order = 0;

  async mkdir(): Promise<void> {}

  async writeFile(remotePath: string, data: string | Buffer, mode?: number): Promise<void> {
    this.order += 1;
    this.files.set(remotePath, {
      data: typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data),
      mode,
      order: this.order,
    });
  }

  async readFile(remotePath: string): Promise<Buffer | null> {
    return this.files.get(remotePath)?.data ?? null;
  }

  async listCheckpoints(): Promise<readonly SpriteCheckpointInfo[]> {
    return [];
  }

  async createCheckpoint(): Promise<string> {
    throw new Error("not supported");
  }

  async restoreCheckpoint(): Promise<void> {
    throw new Error("not supported");
  }

  private removePath(target: string): void {
    for (const key of [...this.files.keys()]) {
      if (key === target || key.startsWith(`${target}/`)) this.files.delete(key);
    }
  }

  private movePath(from: string, to: string): void {
    const moved: Array<[string, StoredFile]> = [];
    for (const [key, value] of this.files.entries()) {
      if (key === from || key.startsWith(`${from}/`)) {
        moved.push([`${to}${key.slice(from.length)}`, value]);
        this.files.delete(key);
      }
    }
    for (const [key, value] of moved) this.files.set(key, value);
  }

  private listChildDirs(directory: string): string {
    const root = directory.replace(/\/+$/, "");
    const newest = new Map<string, number>();
    for (const [key, value] of this.files.entries()) {
      if (!key.startsWith(`${root}/`)) continue;
      const child = key.slice(root.length + 1).split("/")[0];
      if (!child || child.startsWith(".")) continue;
      newest.set(child, Math.max(newest.get(child) ?? 0, value.order));
    }
    return [...newest.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([child]) => `${root}/${child}/`);
  }

  async exec(command: string): Promise<SpriteExecOutput> {
    this.commands.push(command);
    let stdout = "";
    for (const rawLine of command.split("\n")) {
      const line = rawLine.trim();
      const quoted = line.match(/'([^']+)'/g)?.map((token) => token.slice(1, -1)) ?? [];
      if (line.startsWith("ls -1dt")) {
        stdout = this.listChildDirs(quoted[0] ?? "").join("\n");
        continue;
      }
      if (line.startsWith("mv ")) {
        const [from, to] = quoted;
        if (from && to) this.movePath(from, to);
        continue;
      }
      if (line.startsWith("rm -")) {
        for (const target of quoted) this.removePath(target);
      }
    }
    return { exitCode: 0, stdout, stderr: "" };
  }

  async execFile(): Promise<SpriteExecOutput> {
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  bundleDigests(): string[] {
    const root = `${MAGPIE_DIR}/bundles/`;
    const names = new Set<string>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(root)) continue;
      const name = key.slice(root.length).split("/")[0];
      if (name && !name.startsWith(".")) names.add(name);
    }
    return [...names];
  }

  pointer(): MagpieBundlePointer | null {
    const raw = this.files.get(`${MAGPIE_DIR}/${MAGPIE_BUNDLE_POINTER_FILENAME}`)?.data;
    return raw ? (JSON.parse(raw.toString("utf8")) as MagpieBundlePointer) : null;
  }

  manifest(digest: string): MagpieBundleManifest | null {
    const raw = this.files.get(
      `${MAGPIE_DIR}/bundles/${digest}/${MAGPIE_BUNDLE_MANIFEST_FILENAME}`,
    )?.data;
    return raw ? (JSON.parse(raw.toString("utf8")) as MagpieBundleManifest) : null;
  }
}

function makePolicy(overrides: Partial<EffectiveMagpiePolicy> = {}): EffectiveMagpiePolicy {
  return {
    repoFullName: "acme/app",
    mode: "centralized",
    enabled: true,
    model: "claude-sonnet-4-6",
    instructionsActive: null,
    allowedSkills: null,
    version: 1,
    fingerprint: "fingerprint-1",
    ...overrides,
  };
}

function makeSnapshot(
  etag: string,
  skills: ReadonlyArray<{
    readonly name: string;
    readonly note?: string;
    readonly files?: Readonly<Record<string, string>>;
    readonly exec?: readonly string[];
  }>,
  instructionsText = "Central Magpie instructions",
): MagpieLibrarySnapshot {
  return {
    etag,
    instructionsActive: "default",
    instructionsText,
    skills: skills.map((skill) => ({
      name: skill.name,
      ...(skill.note ? { note: skill.note } : {}),
      agents: [],
      files: Object.fromEntries(
        Object.entries(skill.files ?? { "SKILL.md": `# ${skill.name}\n` }).map(([rel, text]) => [
          rel,
          Buffer.from(text, "utf8"),
        ]),
      ),
      exec: skill.exec ?? [],
    })),
  };
}

function clientOf(
  handler: (ifNoneMatch?: string) => Promise<FetchLibraryResult>,
): { fetchLibrary: (ifNoneMatch?: string) => Promise<FetchLibraryResult> } {
  return { fetchLibrary: (ifNoneMatch?: string) => handler(ifNoneMatch) };
}

const limits: MagpieBundleLimits = {
  maxBytes: 64 * 1024,
  maxFiles: 8,
  maxFileBytes: 4 * 1024,
};

describe("Magpie bundle validation", () => {
  it("rejects traversal and absolute paths before any Sprite write", () => {
    const base = makeSnapshot('"e1"', [{ name: "review", files: { "SKILL.md": "# ok\n" } }]);
    expect(validateLibraryBundle(base, null, limits).skills).toHaveLength(1);

    for (const badPath of ["../escape.md", "/etc/passwd", "dir/../../x", "a\\b", "ok/./x", ""]) {
      const snapshot = makeSnapshot('"e1"', [
        { name: "review", files: { "SKILL.md": "# ok\n", [badPath]: "x" } },
      ]);
      expect(() => validateLibraryBundle(snapshot, null, limits)).toThrow(MagpieBundleError);
    }
  });

  it("enforces file count, file size, and total byte budgets", () => {
    const many = makeSnapshot('"e1"', [
      {
        name: "review",
        files: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}.md`, "x"] as const)),
      },
    ]);
    expect(() => validateLibraryBundle(many, null, limits)).toThrow(/exceeds 8 files/);

    const big = makeSnapshot('"e1"', [{ name: "review", files: { "big.bin": "x".repeat(4097) } }]);
    expect(() => validateLibraryBundle(big, null, limits)).toThrow(/exceeds 4096 bytes/);

    const total = makeSnapshot('"e1"', [
      { name: "a", files: { "one.bin": "x".repeat(4000) } },
      { name: "b", files: { "two.bin": "x".repeat(4000) } },
    ]);
    expect(() => validateLibraryBundle(total, null, { ...limits, maxBytes: 7000 })).toThrow(
      /exceeds 7000 bytes/,
    );
  });

  it("applies the skill allowlist and reports missing skills", () => {
    const snapshot = makeSnapshot('"e1"', [
      { name: "review", files: { "SKILL.md": "# review\n" } },
      { name: "deploy", files: { "SKILL.md": "# deploy\n" } },
    ]);
    const validated = validateLibraryBundle(snapshot, ["Review", "absent"], limits);
    expect(validated.skills.map((skill) => skill.name)).toEqual(["review"]);
    expect(validated.missingSkills).toEqual(["absent"]);
  });

  it("marks only validated files as executable", () => {
    const snapshot = makeSnapshot('"e1"', [
      {
        name: "tool",
        files: { "SKILL.md": "# tool\n", "run.sh": "#!/bin/sh\n" },
        exec: ["./run.sh", "../evil.sh"],
      },
    ]);
    const [skill] = validateLibraryBundle(snapshot, null, limits).skills;
    expect(skill?.files.find((file) => file.relPath === "run.sh")?.exec).toBe(true);
    expect(skill?.files.find((file) => file.relPath === "SKILL.md")?.exec).toBe(false);
  });
});

describe("Magpie bundle digests", () => {
  it("is stable for identical input and changes with policy or content", () => {
    const snapshot = makeSnapshot('"e1"', [{ name: "review" }]);
    const policy = makePolicy();
    const validated = validateLibraryBundle(snapshot, null, limits);
    const digest = computeBundleDigest(validated, policy, snapshot.etag);

    expect(computeBundleDigest(validated, policy, snapshot.etag)).toBe(digest);
    expect(
      computeBundleDigest(validated, makePolicy({ fingerprint: "fingerprint-2" }), snapshot.etag),
    ).not.toBe(digest);
    expect(computeBundleDigest(validated, policy, '"e2"')).not.toBe(digest);

    const changed = validateLibraryBundle(
      makeSnapshot('"e1"', [{ name: "review", files: { "SKILL.md": "# changed\n" } }]),
      null,
      limits,
    );
    expect(computeBundleDigest(changed, policy, snapshot.etag)).not.toBe(digest);
  });
});

describe("ensureMagpieBundle", () => {
  it("materializes an immutable bundle, switches current.json atomically, and caches by ETag", async () => {
    const sprite = new MemorySprite();
    const policy = makePolicy({ allowedSkills: ["review"] });
    let calls = 0;
    const client = clientOf(async (ifNoneMatch) => {
      calls += 1;
      if (ifNoneMatch === '"e1"') return { notModified: true, etag: '"e1"' };
      return { notModified: false, snapshot: makeSnapshot('"e1"', [{ name: "review" }]) };
    });

    const first = await ensureMagpieBundle({
      sprite,
      magpieDir: MAGPIE_DIR,
      policy,
      client,
      limits,
    });
    expect(first.source).toBe("fresh");
    expect(first.etag).toBe('"e1"');
    expect(first.skills).toEqual(["review"]);
    expect(sprite.bundleDigests()).toEqual([first.digest]);

    const pointer = sprite.pointer();
    expect(pointer?.digest).toBe(first.digest);
    expect(pointer?.bundleDir).toBe(`${MAGPIE_DIR}/bundles/${first.digest}`);
    expect(pointer?.policyFingerprint).toBe(policy.fingerprint);
    expect(sprite.files.get(`${pointer!.bundleDir}/AGENTS.md`)?.data.toString("utf8")).toBe(
      "Central Magpie instructions",
    );
    expect(sprite.files.get(`${pointer!.bundleDir}/skills/review/SKILL.md`)?.mode).toBe(0o644);
    // The pointer is written through a temporary file and renamed into place.
    expect(
      sprite.commands.some((cmd) => cmd.includes("mv -f") && cmd.includes("current.json")),
    ).toBe(true);

    const second = await ensureMagpieBundle({
      sprite,
      magpieDir: MAGPIE_DIR,
      policy,
      client,
      limits,
    });
    expect(second.source).toBe("cached");
    expect(second.digest).toBe(first.digest);
    expect(calls).toBe(2);
    expect(sprite.bundleDigests()).toEqual([first.digest]);
  });

  it("switches to a new bundle on library change and keeps the previous version", async () => {
    const sprite = new MemorySprite();
    const policy = makePolicy();
    let etag = '"e1"';
    const client = clientOf(async () => ({
      notModified: false,
      snapshot: makeSnapshot(etag, [{ name: "review" }], etag === '"e1"' ? "v1" : "v2"),
    }));

    const first = await ensureMagpieBundle({ sprite, magpieDir: MAGPIE_DIR, policy, client, limits });
    etag = '"e2"';
    const second = await ensureMagpieBundle({ sprite, magpieDir: MAGPIE_DIR, policy, client, limits });

    expect(second.digest).not.toBe(first.digest);
    expect(sprite.pointer()?.digest).toBe(second.digest);
    expect(sprite.bundleDigests().sort()).toEqual([first.digest, second.digest].sort());
    expect(
      sprite.files.get(`${MAGPIE_DIR}/bundles/${first.digest}/AGENTS.md`)?.data.toString("utf8"),
    ).toBe("v1");
  });

  it("keeps the last-known-good bundle when Magpie is unavailable", async () => {
    const sprite = new MemorySprite();
    const policy = makePolicy();
    let fail = false;
    const client = clientOf(async () => {
      if (fail) throw new Error("magpie is down");
      return { notModified: false, snapshot: makeSnapshot('"e1"', [{ name: "review" }]) };
    });
    const start = new Date("2026-01-01T00:00:00.000Z");
    const first = await ensureMagpieBundle({
      sprite,
      magpieDir: MAGPIE_DIR,
      policy,
      client,
      limits,
      now: () => start,
    });

    fail = true;
    const events: Array<[string, Record<string, unknown>]> = [];
    const second = await ensureMagpieBundle({
      sprite,
      magpieDir: MAGPIE_DIR,
      policy,
      client,
      limits,
      now: () => new Date(start.getTime() + 120_000),
      logEvent: (event, fields) => events.push([event, fields]),
    });

    expect(second.source).toBe("last-known-good");
    expect(second.digest).toBe(first.digest);
    expect(second.staleSeconds).toBe(120);
    expect(sprite.pointer()?.digest).toBe(first.digest);
    expect(events.map(([event]) => event)).toContain("magpie_bundle_last_known_good");
  });

  it("never satisfies a policy change with a stale bundle", async () => {
    const sprite = new MemorySprite();
    const client = clientOf(async () => ({
      notModified: false,
      snapshot: makeSnapshot('"e1"', [{ name: "review" }, { name: "deploy" }]),
    }));
    await ensureMagpieBundle({
      sprite,
      magpieDir: MAGPIE_DIR,
      policy: makePolicy({ version: 1, allowedSkills: null }),
      client,
      limits,
    });

    const failing = clientOf(async () => {
      throw new Error("magpie is down");
    });
    const tightened = makePolicy({
      version: 2,
      fingerprint: "fingerprint-2",
      allowedSkills: ["review"],
    });
    const events: Array<[string, Record<string, unknown>]> = [];
    const state = await ensureMagpieBundle({
      sprite,
      magpieDir: MAGPIE_DIR,
      policy: tightened,
      client: failing,
      limits,
      logEvent: (event, fields) => events.push([event, fields]),
    });

    // Degraded to an empty bundle rather than serving content built under a looser allowlist.
    expect(state.source).toBe("empty");
    expect(state.skills).toEqual([]);
    expect(sprite.manifest(state.digest)?.policy.fingerprint).toBe("fingerprint-2");
    expect(events.map(([event]) => event)).toContain("magpie_bundle_degraded");
  });

  it("fails closed when the fallback mode is `fail`", async () => {
    const sprite = new MemorySprite();
    await expect(
      ensureMagpieBundle({
        sprite,
        magpieDir: MAGPIE_DIR,
        policy: makePolicy(),
        client: clientOf(async () => {
          throw new Error("magpie is down");
        }),
        limits,
        fallback: "fail",
      }),
    ).rejects.toThrow(/magpie is down/);
    expect(sprite.pointer()).toBeNull();
  });

  it("keeps the current bundle when a new revision is malformed", async () => {
    const sprite = new MemorySprite();
    const policy = makePolicy();
    let malformed = false;
    const client = clientOf(async () => ({
      notModified: false,
      snapshot: malformed
        ? makeSnapshot('"e2"', [{ name: "review", files: { "../escape.md": "x" } }])
        : makeSnapshot('"e1"', [{ name: "review" }]),
    }));

    const first = await ensureMagpieBundle({ sprite, magpieDir: MAGPIE_DIR, policy, client, limits });
    malformed = true;
    const second = await ensureMagpieBundle({ sprite, magpieDir: MAGPIE_DIR, policy, client, limits });

    expect(second.source).toBe("last-known-good");
    expect(second.digest).toBe(first.digest);
    expect(sprite.pointer()?.digest).toBe(first.digest);
  });

  it("materializes an empty bundle without a gateway credential", async () => {
    const sprite = new MemorySprite();
    const state = await ensureMagpieBundle({
      sprite,
      magpieDir: MAGPIE_DIR,
      policy: makePolicy(),
      limits,
    });
    expect(state.source).toBe("empty");
    expect(state.etag).toBe("");
    expect(sprite.pointer()?.digest).toBe(state.digest);
    expect(sprite.manifest(state.digest)?.skills).toEqual([]);

    const again = await ensureMagpieBundle({
      sprite,
      magpieDir: MAGPIE_DIR,
      policy: makePolicy(),
      limits,
    });
    expect(again.source).toBe("cached");
    expect(again.digest).toBe(state.digest);
  });

  it("prunes old bundles but never the current one", async () => {
    const sprite = new MemorySprite();
    const policy = makePolicy();
    let etag = '"e0"';
    const client = clientOf(async () => ({
      notModified: false,
      snapshot: makeSnapshot(etag, [{ name: "review" }], etag),
    }));

    const digests: string[] = [];
    for (let i = 0; i < MAGPIE_BUNDLE_KEEP_VERSIONS + 2; i += 1) {
      etag = `"e${i}"`;
      const state = await ensureMagpieBundle({ sprite, magpieDir: MAGPIE_DIR, policy, client, limits });
      digests.push(state.digest);
    }

    const remaining = sprite.bundleDigests();
    expect(remaining).toContain(digests.at(-1));
    expect(remaining.length).toBeLessThanOrEqual(MAGPIE_BUNDLE_KEEP_VERSIONS);
    expect(remaining).not.toContain(digests[0]);
  });

  it("ignores a tampered pointer and rebuilds", async () => {
    const sprite = new MemorySprite();
    const policy = makePolicy();
    const client = clientOf(async () => ({
      notModified: false,
      snapshot: makeSnapshot('"e1"', [{ name: "review" }]),
    }));
    const first = await ensureMagpieBundle({ sprite, magpieDir: MAGPIE_DIR, policy, client, limits });

    const pointerPath = `${MAGPIE_DIR}/${MAGPIE_BUNDLE_POINTER_FILENAME}`;
    await sprite.writeFile(
      pointerPath,
      JSON.stringify({ ...sprite.pointer(), bundleDir: "/etc" }),
      0o644,
    );
    expect(await readActiveMagpieBundle(sprite, MAGPIE_DIR)).toBeNull();

    const rebuilt = await ensureMagpieBundle({ sprite, magpieDir: MAGPIE_DIR, policy, client, limits });
    expect(rebuilt.source).toBe("fresh");
    expect(rebuilt.digest).toBe(first.digest);
    expect(sprite.pointer()?.bundleDir).toBe(`${MAGPIE_DIR}/bundles/${first.digest}`);
  });

  it("parses the fallback mode strictly", () => {
    expect(parseMagpieBundleFallback(undefined)).toBe("last-known-good");
    expect(parseMagpieBundleFallback("last-known-good")).toBe("last-known-good");
    expect(parseMagpieBundleFallback("FAIL")).toBe("fail");
    expect(() => parseMagpieBundleFallback("whatever")).toThrow(
      /Unsupported MAGPIE_BUNDLE_FALLBACK/,
    );
  });
});

describe("runner Magpie context", () => {
  function createSha(text: string): string {
    return createHash("sha256").update(text).digest("hex");
  }

  async function writeBundleFixture(
    root: string,
    files: Record<string, string>,
    digest: string,
  ): Promise<string> {
    const magpieDir = path.join(root, "magpie");
    const bundleDir = path.join(magpieDir, "bundles", digest);
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(bundleDir, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf8");
    }
    return magpieDir;
  }

  async function writeManifest(
    magpieDir: string,
    digest: string,
    entries: {
      readonly instructions?: string;
      readonly skills: ReadonlyArray<{ name: string; skillMd: string; note?: string }>;
    },
  ): Promise<void> {
    const skills = entries.skills.map((skill) => ({
      name: skill.name,
      ...(skill.note ? { note: skill.note } : {}),
      dir: `skills/${skill.name}`,
      skillMdPath: `skills/${skill.name}/SKILL.md`,
      skillMdBytes: Buffer.byteLength(skill.skillMd),
      skillMdSha256: createSha(skill.skillMd),
      files: [`skills/${skill.name}/SKILL.md`],
      exec: [],
    }));
    const manifest: MagpieBundleManifest = {
      schemaVersion: 1,
      digest,
      etag: '"e1"',
      instructionsActive: "default",
      instructionsPath: entries.instructions ? "AGENTS.md" : null,
      instructionsBytes: entries.instructions ? Buffer.byteLength(entries.instructions) : 0,
      instructionsSha256: entries.instructions ? createSha(entries.instructions) : null,
      skills,
      missingSkills: [],
      policy: {
        mode: "centralized",
        version: 3,
        fingerprint: "fp-live",
        allowedSkills: skills.map((skill) => skill.name),
      },
      fetchedAt: "2026-01-01T00:00:00.000Z",
      source: "fresh",
    };
    await fs.writeFile(
      path.join(magpieDir, "bundles", digest, MAGPIE_BUNDLE_MANIFEST_FILENAME),
      JSON.stringify(manifest),
      "utf8",
    );
  }

  async function writePointer(
    magpieDir: string,
    digest: string,
    overrides: Record<string, unknown> = {},
  ): Promise<void> {
    await fs.writeFile(
      path.join(magpieDir, MAGPIE_BUNDLE_POINTER_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        digest,
        bundleDir: path.join(magpieDir, "bundles", digest),
        etag: '"e1"',
        fetchedAt: "2026-01-01T00:00:00.000Z",
        policyFingerprint: "fp-live",
        policyVersion: 3,
        source: "fresh",
        createdAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
      }),
      "utf8",
    );
  }

  it("loads instructions and skill metadata from the pinned bundle", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-bundle-ctx-"));
    try {
      const digest = "0123456789abcdef";
      const magpieDir = await writeBundleFixture(
        root,
        {
          "AGENTS.md": "Bundle instructions",
          "skills/review/SKILL.md": "# Review\nBe thorough.\n",
        },
        digest,
      );
      await writeManifest(magpieDir, digest, {
        instructions: "Bundle instructions",
        skills: [{ name: "review", skillMd: "# Review\nBe thorough.\n", note: "Reviewer" }],
      });
      await writePointer(magpieDir, digest);

      const context = await loadMagpieContext(magpieDir);
      expect(context.instructions).toBe("Bundle instructions");
      expect(context.bundleDigest).toBe(digest);
      expect(context.skills).toEqual([
        {
          name: "review",
          note: "Reviewer",
          path: path.join(magpieDir, "bundles", digest, "skills/review"),
          skillMdPath: path.join(magpieDir, "bundles", digest, "skills/review/SKILL.md"),
          skillMdBytes: Buffer.byteLength("# Review\nBe thorough.\n"),
          skillMdSha256: createSha("# Review\nBe thorough.\n"),
        },
      ]);

      const loaded = await loadMagpieSkillInstructions(context, "REVIEW");
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.text).toContain("Be thorough.");
        expect(loaded.truncated).toBe(false);
      }

      const unknown = await loadMagpieSkillInstructions(context, "deploy");
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.error).toContain("Unknown Magpie skill");

      // A digest pinned by the task payload wins over the live pointer.
      const pinned = await loadMagpieContext(magpieDir, { digest });
      expect(pinned.bundleDigest).toBe(digest);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("caps on-demand SKILL.md reads and rejects tampered files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-bundle-cap-"));
    try {
      const digest = "fedcba9876543210";
      const bigSkillMd = `# Huge\n${"x".repeat(MAGPIE_SKILL_MD_MAX_BYTES * 2)}`;
      const magpieDir = await writeBundleFixture(
        root,
        { "AGENTS.md": "Bundle instructions", "skills/huge/SKILL.md": bigSkillMd },
        digest,
      );
      await writeManifest(magpieDir, digest, {
        instructions: "Bundle instructions",
        skills: [{ name: "huge", skillMd: bigSkillMd }],
      });

      const context = await loadMagpieContext(magpieDir, { digest });
      const loaded = await loadMagpieSkillInstructions(context, "huge");
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.truncated).toBe(true);
        expect(Buffer.byteLength(loaded.text)).toBeLessThanOrEqual(MAGPIE_SKILL_MD_MAX_BYTES + 64);
      }

      await fs.writeFile(
        path.join(magpieDir, "bundles", digest, "skills/huge/SKILL.md"),
        "# Huge\nreplaced\n",
        "utf8",
      );
      const rejected = await loadMagpieSkillInstructions(context, "huge");
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.error).toContain("no longer matches the bundle digest");
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to the legacy layout for pre-bundle checkpoints", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-bundle-legacy-"));
    try {
      const magpieDir = path.join(root, "magpie");
      await fs.mkdir(path.join(magpieDir, "skills", "my-skill"), { recursive: true });
      await fs.writeFile(path.join(magpieDir, "AGENTS.md"), "Legacy instructions", "utf8");
      await fs.writeFile(
        path.join(magpieDir, "skills", "my-skill", "SKILL.md"),
        "# My Skill\nDetails\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(magpieDir, "manifest.json"),
        JSON.stringify({
          etag: '"m1"',
          skills: [{ name: "my-skill", path: path.join(magpieDir, "skills", "my-skill") }],
        }),
        "utf8",
      );

      const context = await loadMagpieContext(magpieDir);
      expect(context.instructions).toBe("Legacy instructions");
      expect(context.bundleDigest).toBeUndefined();
      expect(context.skills.map((skill) => skill.name)).toEqual(["my-skill"]);

      const loaded = await loadMagpieSkillInstructions(context, "my-skill");
      expect(loaded.ok).toBe(true);
      if (loaded.ok) expect(loaded.text).toContain("Details");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
