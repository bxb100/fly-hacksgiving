import { describe, expect, it } from "vitest";

import {
  DEFAULT_ASSOCIATIONS,
  extractMentionPrompt,
  isAuthorizedAuthor,
} from "../src/shared/triggers.js";

describe("extractMentionPrompt", () => {
  it("extracts prompt following @pi-bot or /pi-bot", () => {
    expect(extractMentionPrompt("@pi-bot fix the failing test")).toBe(
      "fix the failing test",
    );
    expect(extractMentionPrompt("Hello team, /pi-bot: review this PR")).toBe(
      "review this PR",
    );
  });

  it("ignores mentions inside fenced code blocks and quoted lines", () => {
    const body = [
      "> @pi-bot do not run from quote",
      "```md",
      "@pi-bot inside code fence",
      "```",
      "Nothing actionable here.",
    ].join("\n");
    expect(extractMentionPrompt(body)).toBeNull();
  });

  it("falls back to surrounding text when trigger appears at the end", () => {
    expect(extractMentionPrompt("Please explain this error @pi-bot")).toBe(
      "Please explain this error",
    );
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
});
