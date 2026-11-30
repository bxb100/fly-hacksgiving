export interface AuthorAuthorizationPolicy {
  readonly allowedAssociations: readonly string[];
  readonly allowedUsers: readonly string[];
  readonly allowBots: boolean;
}

export interface AuthorAuthorizationContext {
  readonly authorId?: number | string;
  readonly repoOwner?: string;
}

export const DEFAULT_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strip fenced code blocks and markdown blockquotes so passive mentions inside
 * examples or quoted replies do not accidentally trigger the bot.
 */
function stripNonTriggerMarkdown(body: string): string {
  const withoutFences = body.replace(/```[\s\S]*?```/g, "");
  return withoutFences
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n");
}

/**
 * Extract an actionable prompt from a GitHub issue, PR description, or comment.
 * Defaults to `/pi`. When `trigger` starts with `/` or `@`, only that exact
 * prefix is matched (e.g. `/pi` does not match `@pi`); otherwise both `@` and
 * `/` prefixes are accepted. Returns `null` if no trigger is present.
 */
export function extractMentionPrompt(
  body: string | null | undefined,
  trigger = "/pi",
): string | null {
  if (!body) return null;
  const trimmedTrigger = trigger.trim();
  if (!trimmedTrigger) return null;

  const explicitPrefix =
    trimmedTrigger[0] === "/" || trimmedTrigger[0] === "@" ? trimmedTrigger[0] : null;
  const bareName = explicitPrefix ? trimmedTrigger.slice(1) : trimmedTrigger;
  if (!bareName) return null;

  const prefixPattern = explicitPrefix ? escapeRegex(explicitPrefix) : "[@/]";
  const cleaned = stripNonTriggerMarkdown(body);
  const pattern = new RegExp(
    `(?:^|[\\s(])(${prefixPattern}${escapeRegex(bareName)})(?=$|[\\s:,;.!?\\)\\]])([\\s\\S]*)`,
    "i",
  );
  const match = pattern.exec(cleaned);
  if (!match) return null;

  const remainder = (match[2] ?? "").replace(/^[\s:,]+/, "").trim();
  if (remainder.length > 0) {
    return remainder;
  }

  // When someone posts only the trigger token (e.g. `/pi`), fall back to the
  // cleaned message body excluding the trigger token so the agent still receives a non-empty cue.
  const withoutTrigger = cleaned
    .replace(
      new RegExp(
        `(^|[\\s(])${prefixPattern}${escapeRegex(bareName)}(?=$|[\\s:,;.!?\\)\\]])`,
        "gi",
      ),
      "$1",
    )
    .trim();
  return withoutTrigger.length > 0
    ? withoutTrigger
    : "Please inspect this issue/pull request and assist based on the thread context.";
}

/**
 * Check whether the GitHub actor who triggered the event is authorized to run
 * the bot: rejects bots unless `allowBots`, allows the repository owner,
 * explicitly allowlisted logins or numeric GitHub user IDs, and allowed author
 * associations (`OWNER`, `MEMBER`, `COLLABORATOR` by default).
 */
export function isAuthorizedAuthor(
  authorLogin: string,
  authorType: string | undefined,
  authorAssociation: string | undefined,
  policy: AuthorAuthorizationPolicy,
  context?: AuthorAuthorizationContext,
): boolean {
  const normalizedLogin = authorLogin.trim().replace(/^@/, "").toLowerCase();
  const isBot =
    (authorType ?? "").toLowerCase() === "bot" ||
    normalizedLogin.endsWith("[bot]");

  if (isBot && !policy.allowBots) {
    return false;
  }

  if (
    context?.repoOwner &&
    context.repoOwner.trim().replace(/^@/, "").toLowerCase() === normalizedLogin
  ) {
    return true;
  }

  const authorIdStr =
    context?.authorId !== undefined && context.authorId !== null
      ? String(context.authorId).trim()
      : "";

  if (
    policy.allowedUsers.some((allowed) => {
      const trimmed = allowed.trim();
      if (!trimmed) return false;
      if (authorIdStr && trimmed === authorIdStr) {
        return true;
      }
      return trimmed.replace(/^@/, "").toLowerCase() === normalizedLogin;
    })
  ) {
    return true;
  }

  const normalizedAssoc = (authorAssociation ?? "").trim().toUpperCase();
  return policy.allowedAssociations.some(
    (assoc) => assoc.trim().toUpperCase() === normalizedAssoc,
  );
}
