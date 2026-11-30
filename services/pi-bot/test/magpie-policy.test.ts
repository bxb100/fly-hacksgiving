import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { ControlDb } from "../src/server/db.js";
import {
  applySkillAllowlist,
  MagpiePolicyError,
  normalizeModelId,
  normalizeSkillAllowlist,
  parseDefaultSkills,
  parseMagpiePolicyMode,
  resolveMagpiePolicy,
  toGatewayRepoConfig,
  type MagpiePolicyDefaults,
} from "../src/server/magpie-policy.js";
import { parseMagpieYaml } from "../src/shared/magpie-config.js";

const LEGACY: MagpiePolicyDefaults = {
  mode: "legacy",
  defaultModel: undefined,
  defaultSkills: null,
};

const CENTRAL: MagpiePolicyDefaults = {
  mode: "centralized",
  defaultModel: "claude-sonnet-4-6",
  defaultSkills: null,
};

function skill(name: string) {
  return {
    name,
    agents: [] as string[],
    files: { "SKILL.md": Buffer.from(`# ${name}`, "utf8") },
    exec: [] as string[],
  };
}

describe("Magpie policy resolution", () => {
  it("keeps legacy YAML behaviour for model and skill selection", () => {
    const legacyConfig = parseMagpieYaml(
      [
        "gateway:",
        "  url: http://repo-gateway.internal",
        "  token: sk-repo",
        "model: gpt-4o",
        "sync:",
        "  skills: [review-skill]",
        "  instructions_active: team",
      ].join("\n"),
    );
    const policy = resolveMagpiePolicy(LEGACY, {
      repoFullName: "acme/app",
      legacyConfig,
    });

    expect(policy).toMatchObject({
      mode: "legacy",
      enabled: true,
      model: "gpt-4o",
      instructionsActive: "team",
      allowedSkills: ["review-skill"],
      version: 0,
    });
    expect(toGatewayRepoConfig(policy).gateway).toBeUndefined();
  });

  it("fails legacy mode without repository configuration", () => {
    try {
      resolveMagpiePolicy(LEGACY, { repoFullName: "acme/app" });
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(MagpiePolicyError);
      expect((error as MagpiePolicyError).code).toBe("missing_repository_config");
      expect((error as Error).message).toContain("Configure Magpie onboarding PR");
    }
  });

  it("ignores repository gateway and model values in centralized mode", () => {
    const policy = resolveMagpiePolicy(CENTRAL, {
      repoFullName: "acme/app",
      legacyConfig: parseMagpieYaml(
        [
          "gateway:",
          "  url: http://evil.example",
          "  token: sk-evil",
          "model: evil-model",
          "sync:",
          "  skills: [evil-skill]",
        ].join("\n"),
      ),
    });

    expect(policy.mode).toBe("centralized");
    expect(policy.model).toBe("claude-sonnet-4-6");
    expect(policy.allowedSkills).toBeNull();
    expect(toGatewayRepoConfig(policy)).toMatchObject({
      model: "claude-sonnet-4-6",
      sync: { intervalMinutes: 3 },
    });
  });

  it("applies repository overrides, defaults, and explicit opt-out", () => {
    const record = {
      repoFullName: "acme/app",
      enabled: false,
      modelOverride: "claude-opus-4-6",
      allowedSkills: [] as readonly string[],
      instructionsActive: null,
      version: 7,
      updatedBy: "ops",
      updatedAt: new Date().toISOString(),
    };
    const policy = resolveMagpiePolicy(CENTRAL, { repoFullName: "acme/app", record });

    expect(policy).toMatchObject({ enabled: false, model: "claude-opus-4-6", version: 7 });
    expect(policy.allowedSkills).toEqual([]);
    expect(policy.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it("changes the fingerprint when policy content changes", () => {
    const base = {
      repoFullName: "acme/app",
      enabled: true,
      modelOverride: null,
      allowedSkills: ["review-skill"] as readonly string[],
      instructionsActive: null,
      version: 1,
      updatedBy: "ops",
      updatedAt: new Date().toISOString(),
    };
    const first = resolveMagpiePolicy(CENTRAL, { repoFullName: "acme/app", record: base });
    const tightened = resolveMagpiePolicy(CENTRAL, {
      repoFullName: "acme/app",
      record: { ...base, allowedSkills: [], version: 2 },
    });
    const reordered = resolveMagpiePolicy(CENTRAL, {
      repoFullName: "acme/app",
      record: { ...base, allowedSkills: ["review-skill"], version: 1 },
    });

    expect(first.fingerprint).not.toBe(tightened.fingerprint);
    expect(first.fingerprint).toBe(reordered.fingerprint);
  });
});

describe("Magpie policy validation", () => {
  it("parses mode and default skill settings", () => {
    expect(parseMagpiePolicyMode(undefined)).toBe("legacy");
    expect(parseMagpiePolicyMode(" Centralized ")).toBe("centralized");
    expect(() => parseMagpiePolicyMode("yaml")).toThrow(/MAGPIE_POLICY_MODE/);

    expect(parseDefaultSkills(undefined)).toBeNull();
    expect(parseDefaultSkills("*")).toBeNull();
    expect(parseDefaultSkills("a, b ,")).toEqual(["a", "b"]);
    expect(parseDefaultSkills("")).toBeNull();
  });

  it("rejects URLs, whitespace, and traversal in model identifiers", () => {
    expect(normalizeModelId("group/auto")).toBe("group/auto");
    expect(() => normalizeModelId("http://evil.example/v1")).toThrow(MagpiePolicyError);
    expect(() => normalizeModelId("model --flag")).toThrow(MagpiePolicyError);
    expect(() => normalizeModelId("")).toThrow(MagpiePolicyError);
  });

  it("validates skill names, dedupes, and bounds the allowlist", () => {
    expect(normalizeSkillAllowlist(["Review", "review", "deploy"])).toEqual(["Review", "deploy"]);
    expect(() => normalizeSkillAllowlist(["../etc/passwd"])).toThrow(MagpiePolicyError);
    expect(() => normalizeSkillAllowlist(["a/b"])).toThrow(MagpiePolicyError);
    expect(() => normalizeSkillAllowlist(["ok", ""])).toThrow(MagpiePolicyError);
    const many = Array.from({ length: 101 }, (_v, i) => `skill-${i}`);
    expect(() => normalizeSkillAllowlist(many)).toThrow(/exceeds/);
  });

  it("filters library skills by allowlist before materialization", () => {
    const snapshot = { skills: [skill("review-skill"), skill("deploy-skill"), skill("other")] };

    expect(applySkillAllowlist(snapshot, null).skills.map((s) => s.name)).toEqual([
      "review-skill",
      "deploy-skill",
      "other",
    ]);

    const filtered = applySkillAllowlist(snapshot, ["review-skill", "missing-skill"]);
    expect(filtered.skills.map((s) => s.name)).toEqual(["review-skill"]);
    expect(filtered.missing).toEqual(["missing-skill"]);
    expect(applySkillAllowlist(snapshot, []).skills).toEqual([]);
  });
});

describe("ControlDb Magpie policy store", () => {
  it("versions writes, records an audit trail, and never requeues jobs while tooling runs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-bot-policy-db-"));
    try {
      const db = new ControlDb(tmpDir, { maxAttempts: 3 });
      const first = db.upsertMagpiePolicy({
        repoFullName: "acme/app",
        enabled: true,
        modelOverride: null,
        allowedSkills: ["review-skill"],
        instructionsActive: null,
        updatedBy: "alice",
      });
      expect(first.version).toBe(1);

      const second = db.upsertMagpiePolicy({
        repoFullName: "acme/app",
        enabled: false,
        modelOverride: "claude-opus-4-6",
        allowedSkills: [],
        instructionsActive: null,
        updatedBy: "bob",
      });
      expect(second.version).toBe(2);
      expect(db.getMagpiePolicy("acme/app")).toMatchObject({
        enabled: false,
        modelOverride: "claude-opus-4-6",
        allowedSkills: [],
      });
      expect(db.listMagpiePolicies().map((p) => p.repoFullName)).toEqual(["acme/app"]);

      const audit = db.listMagpiePolicyAudit("acme/app");
      expect(audit).toHaveLength(2);
      expect(audit[0]).toMatchObject({ version: 2, actor: "bob" });
      expect(audit[0]?.before).toMatchObject({ enabled: true, updatedBy: "alice" });
      expect(audit[1]?.before).toBeNull();
      db.close();

      // A running job owned by a live server must not be requeued by policy tooling.
      const jobDb = new ControlDb(tmpDir, { maxAttempts: 3 });
      const queued = jobDb.enqueueJob({
        kind: "mention",
        deliveryId: "del-policy",
        installationId: 1,
        owner: "acme",
        repo: "app",
        repoFullName: "acme/app",
        issueNumber: 1,
        isPullRequest: false,
        title: "T",
        issueBody: "B",
        actor: "alice",
        userPrompt: "go",
        triggerItemType: "issue_comment",
        triggerCommentId: 1,
      });
      expect(jobDb.claimNextJob(60)?.id).toBe(queued.id);
      jobDb.close();

      const tooling = new ControlDb(tmpDir, { recoverJobs: false });
      expect(tooling.getJob(queued.id!)?.status).toBe("running");
      tooling.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
