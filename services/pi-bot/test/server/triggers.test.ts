import { describe, expect, it } from "vitest";

import {
  DEFAULT_ASSOCIATIONS,
  extractMentionPrompt,
  isAuthorizedAuthor,
  isResetSessionCommand,
} from "../../src/server/triggers.js";

describe("extractMentionPrompt", () => {
  it("extracts prompt following the default /pi trigger", () => {
    expect(extractMentionPrompt("/pi fix the failing test")).toBe(
      "fix the failing test",
    );
    expect(extractMentionPrompt("Hello team, /pi: review this PR")).toBe(
      "review this PR",
    );
  });

  it("does not match @pi, /pi-bot, paths, or URLs when trigger is /pi", () => {
    expect(extractMentionPrompt("@pi fix it")).toBeNull();
    expect(extractMentionPrompt("/pi-bot fix it")).toBeNull();
    expect(extractMentionPrompt("/pi/foo bar")).toBeNull();
    expect(extractMentionPrompt("https://example.com/pi")).toBeNull();
  });

  it("ignores mentions inside fenced code blocks and quoted lines", () => {
    const body = [
      "> /pi do not run from quote",
      "```md",
      "/pi inside code fence",
      "```",
      "Nothing actionable here.",
    ].join("\n");
    expect(extractMentionPrompt(body)).toBeNull();
  });

  it("falls back to surrounding text or default cue when trigger has no trailing prompt", () => {
    expect(extractMentionPrompt("Please explain this error /pi")).toBe(
      "Please explain this error",
    );
    expect(extractMentionPrompt("/pi")).toBe(
      "Please inspect this issue/pull request and assist based on the thread context.",
    );
  });

  it("respects explicit @ prefix and accepts both prefixes when configured without a prefix", () => {
    expect(extractMentionPrompt("@pi-bot hi", "@pi-bot")).toBe("hi");
    expect(extractMentionPrompt("/pi-bot hi", "@pi-bot")).toBeNull();
    expect(extractMentionPrompt("/pi hi", "pi")).toBe("hi");
    expect(extractMentionPrompt("@pi hi", "pi")).toBe("hi");
  });
});

describe("isAuthorizedAuthor", () => {
  const defaultPolicy = {
    allowedAssociations: DEFAULT_ASSOCIATIONS,
    allowedUsers: [],
    allowBots: false,
  };

  it("allows OWNER, MEMBER, and COLLABORATOR by default", () => {
    expect(isAuthorizedAuthor("alice", "User", "OWNER", defaultPolicy)).toBe(true);
    expect(isAuthorizedAuthor("bob", "User", "MEMBER", defaultPolicy)).toBe(true);
    expect(isAuthorizedAuthor("carol", "User", "COLLABORATOR", defaultPolicy)).toBe(true);
    expect(isAuthorizedAuthor("dave", "User", "CONTRIBUTOR", defaultPolicy)).toBe(false);
  });

  it("rejects bots unless allowBots is true", () => {
    expect(isAuthorizedAuthor("dependabot[bot]", "Bot", "CONTRIBUTOR", defaultPolicy)).toBe(
      false,
    );
    expect(
      isAuthorizedAuthor("custom[bot]", "Bot", "COLLABORATOR", {
        ...defaultPolicy,
        allowBots: true,
      }),
    ).toBe(true);
  });

  it("allows explicitly listed users regardless of association", () => {
    expect(
      isAuthorizedAuthor("ExternalUser", "User", "NONE", {
        ...defaultPolicy,
        allowedUsers: ["@externaluser"],
      }),
    ).toBe(true);
  });

  it("allows repository owner and numeric GitHub user IDs in allowedUsers", () => {
    expect(
      isAuthorizedAuthor("AcmeOwner", "User", "NONE", defaultPolicy, {
        repoOwner: "acmeowner",
      }),
    ).toBe(true);

    expect(
      isAuthorizedAuthor(
        "renamed-user",
        "User",
        "NONE",
        { ...defaultPolicy, allowedUsers: ["424242"] },
        { authorId: 424242 },
      ),
    ).toBe(true);

    expect(
      isAuthorizedAuthor(
        "other-user",
        "User",
        "NONE",
        { ...defaultPolicy, allowedUsers: ["424242"] },
        { authorId: 999999 },
      ),
    ).toBe(false);
  });
});

describe("isResetSessionCommand", () => {
  it("matches standalone reset commands with default and custom triggers", () => {
    expect(isResetSessionCommand("/pi reset")).toBe(true);
    expect(isResetSessionCommand("/pi RESET")).toBe(true);
    expect(isResetSessionCommand("/pi: reset")).toBe(true);
    expect(isResetSessionCommand("/pi reset session")).toBe(true);
    expect(isResetSessionCommand("/pi reset!")).toBe(true);
    expect(isResetSessionCommand("> /pi fix something\n\n/pi reset")).toBe(true);
    expect(isResetSessionCommand("@pi-bot reset", "@pi-bot")).toBe(true);
    expect(isResetSessionCommand("/pi reset", "pi")).toBe(true);
    expect(isResetSessionCommand("@pi reset session", "pi")).toBe(true);
  });

  it("ignores code fences, non-standalone mentions, wrong prefixes, and normal prompts", () => {
    expect(isResetSessionCommand("/pi reset the form state")).toBe(false);
    expect(isResetSessionCommand("/pi reset password")).toBe(false);
    expect(isResetSessionCommand("Please do not run /pi reset here")).toBe(false);
    expect(isResetSessionCommand("@pi reset", "/pi")).toBe(false);
    expect(isResetSessionCommand("```\n/pi reset\n```")).toBe(false);
    expect(isResetSessionCommand("> /pi reset")).toBe(false);
    expect(isResetSessionCommand("")).toBe(false);
    expect(isResetSessionCommand(null)).toBe(false);
  });
});
