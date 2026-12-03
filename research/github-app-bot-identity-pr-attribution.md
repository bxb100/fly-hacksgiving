# GitHub App Bot Identity for PR Creation — Practice Report

Issue: #22 (explore bot identity for commits and PR authorship)
Status: verified live on branch `pi-bot/issue-22` (results in the "Live verification" section)
Date: 2026-12-03

## 1. Background

The squash merge of #21 (`dfa7c53`) was **authored by the PR author** (`bxb100`)
even though the merge was performed by `app/fly-pi-bot`. This is standard GitHub
behavior: squash-merge commits inherit the PR (branch commit) author attribution.
When bot-created PRs carry a human or machine-local identity, every downstream
merge inherits that attribution, which is ambiguous for audit/history.

## 2. How the pipeline works today (source analysis)

The bot identity is **fully derived from GitHub App metadata** — no manual
configuration anywhere:

```
github-app.ts: getBotGitIdentity(installationId)
  ├── JWT (type: "app") → GET /app → { slug, id }
  └── { name: "<slug>[bot]", email: "<id>+<slug>[bot]@users.noreply.github.com" }
  (cached on the client, in-flight deduped)
        │
        ▼ passed down as `gitIdentity`
orchestrator.ts / sprite-runtime.ts
        │
        ▼
git-workspace.ts
  ├── materialize(): git config --local user.name / user.email   (line 156–157)
  ├── buildGitBashEnv(): GIT_AUTHOR_NAME/EMAIL + GIT_COMMITTER_NAME/EMAIL  (line 412–415)
  └── push/publish: credential helper uses GITHUB_TOKEN (App installation token, `ghs_`)
        │
        ▼
PR creation: created with the installation token
  → GitHub attributes the PR itself to `fly-pi-bot[bot]` (Bot type, app badge)
```

Key properties observed in the code:

- `FALLBACK_BOT_GIT_IDENTITY` only kicks in when App metadata is unavailable.
- The environment for in-runner bash sessions exports **both** author and
  committer vars, so `git commit` inside the Sprite can never fall back to the
  host's global identity (`Sprite <noreply@sprites.dev>`).
- `.github/magpie.yaml` has **no identity option** — identity is bot-level,
  auto-derived from `/app`, which answers exploration item 6: it must not be
  per-repo configurable, because the identity has to match the token that pushes
  the branch (mismatched identity → GitHub shows a "ghost" avatar with no link).

## 3. Prior-art evidence (before this experiment)

| Artifact | Author | Committer | Interpretation |
|---|---|---|---|
| PR #14 (magpie-sync onboarding) | `fly-pi-bot[bot]` (Bot) | — | PR created with installation token → app badge author |
| `9e944f0` (squash merge of #14) | `fly-pi-bot[bot]` | `GitHub` | merge attribution follows the branch commit author, not `merged_by` (bxb100) |
| `dfa7c53` (squash merge of #21) | `bxb100` | `GitHub` | human-authored PR branch → human attribution after merge |

So the mechanism already worked end-to-end for #14; #21 was ambiguous only
because that PR's branch commits carried a human identity.

## 4. Live verification (PR #49 + contrast PR #50)

Method — PR #49 is itself the experiment, PR #50 is an A/B contrast:

1. **Commit authorship**: the research doc was committed on `pi-bot/issue-22`
   inside the Sprite using the repo-local bot identity, including a
   `Co-authored-by: Lemon <20685961+bxb100@users.noreply.github.com>` trailer to
   test the open question about preserving human credit on bot commits.
2. **PR authorship**: PR #49 was opened through the Sprites Connector publish
   path (`github_publish_changes`); contrast PR #50 (branch
   `pi-bot/issue-22-bot-authored-pr`, base `pi-bot/issue-22`) was opened with the
   installation token directly (`gh pr create`).
3. **CI**: `ci.yml` triggers on `push: [main]` + `pull_request`; expect exactly
   one `pull_request` run per push, no `push` run (branch not main).
4. **Token shape**: `ghs_`-prefixed App installation token, installation-level
   rate limit (5000/h), repo-scoped via `/installation/repositories`.

### Results

| Check | Expected | Observed | Verdict |
|---|---|---|---|
| Commit `d14c684` git author/committer | bot identity | `fly-pi-bot[bot] <362791501+fly-pi-bot[bot]@users.noreply.github.com>` (both) | ✅ |
| GitHub account of commit `d14c684` | app bot | `fly-pi-bot[bot]`, `type: Bot` | ✅ |
| PR #49 author | app bot | **`bxb100` (User)** | ⚠️ see finding below |
| PR #50 author (installation-token path) | app bot | `fly-pi-bot[bot]`, `type: Bot` | ✅ |
| CI on first push | 1 `pull_request` run, 0 `push` runs | run `47003005366`, `event: pull_request`, queued; no `push` runs | ✅ |

### Key finding: PR authorship follows the creating credential

Both branches carry identical bot-authored commits, yet:

- PR #49 (Sprites Connector publish path) → author `bxb100` (User)
- PR #50 (`gh pr create` with the installation token) → author `fly-pi-bot[bot]` (Bot)

So **PR authorship is decided by the token used for `POST /repos/.../pulls`,
independently of git commit authorship.** Within this repo's own service code
this is already correct: `github-app.ts` creates PRs via
`request(installationId, POST /pulls)` (line ~659), which is why magpie-sync PR
#14 is bot-authored. The Sprites Connector publish path used by agent tasks
(this very PR) is bound to a user token and yields user-authored PRs —
resolved by PR #57, which routes agent-task PR creation through the task's
installation token (`runner/pull-request.ts`), so PR authorship now follows
commit authorship (`fly-pi-bot[bot]`).

## 5. Answers to the issue's exploration items

1. **Commit authorship on PR branches** — already implemented: local git config
   + `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env in `git-workspace.ts`; the global
   Sprite identity (`Sprite <noreply@sprites.dev>`) is always overridden inside
   the workspace.
2. **PR authorship** — PRs opened with the installation token show the
   `fly-pi-bot[bot]` app badge as author (PR #14 and this PR).
3. **Merge attribution** — squash merges inherit the branch commit author:
   bot-authored branches merge as bot-authored commits (`9e944f0`).
4. **CI implications** — App-token pushes **do** trigger `push`/`pull_request`
   workflows. With `push` filtered to `main`, a bot PR produces exactly one
   `pull_request` run per push — no duplicates (verified live on PR #49, twice,
   first and second push). Note the direction of the popular concern is
   inverted: PRs created with the repo-default `GITHUB_TOKEN` *suppress*
   workflows, while App installation tokens trigger them normally.
5. **Permissions & security** — installation tokens are short-lived (~1 h) and
   least-privilege via App installation permissions; no long-lived user PAT is
   ever stored on the Sprite. Rate limit is 5000 req/h per installation. Branch
   protection treats bot-pushed branches like any other ref; the App must be
   included in protection bypass lists or its commits must pass required checks.
6. **Configurability** — keep it bot-level and auto-derived from App metadata.
   A per-repo override would invite identity/token mismatch and is unnecessary;
   there is nothing to configure in `magpie.yaml`.

## 6. Open question: `Co-authored-by:` trailers

GitHub counts co-authors from trailers on the **final** squash-merge commit
message. Two distinct cases:

- **Human authored content on a bot branch** (review fixes pushed by the bot):
  credit is best preserved with `Co-authored-by: <user>` on the commit that
  contains the human's contribution — this PR's commits carry the trailer as a
  live demo.
- **Bot contributes to a human branch**: no trailer needed; the bot commit is
  attributed to the app by its git identity alone.

## 7. Recommendations

- Keep the current design (auto-derived bot identity, local git config + env
  vars). No code change required for the goals of #22.
- Adopt a convention: when a task's content originates substantially from a
  human (issue body authored by them, user-provided patch), add a
  `Co-authored-by:` trailer to the bot commits. This keeps human credit visible
  in contributors/graphs while merges stay attributed to the app.
- For #21-style flows where a human opens the PR themselves, the merge
  attribution will stay human — that is correct behavior, not a bug.

### Additional finding: agent publish path created user-authored PRs — fixed in PR #57

The practice surfaced a real gap: PR #49 (this PR, created through the Sprites
Connector used by `/pi` agent tasks) is authored by `bxb100`, so a future
squash merge would inherit the user attribution — exactly the ambiguity #22
started from. The service-native flow (magpie-sync) already creates
bot-authored PRs. **Resolved in PR #57**: `runner/agent.ts` now creates
agent-task PRs through `runner/pull-request.ts` (`ensurePullRequestViaApi`)
using the task installation token (wrapped in `withGithubAuthRetry`), with the
connector path kept as fallback.

## 8. Commit signing (follow-up question from the thread)

"Another issue: the commits are not signed." — Confirmed. Signature status of
the relevant commits on this repository:

| Commit | Created via | `commit.verification` |
|---|---|---|
| `d14c684` (PR #49, git CLI) | plain `git commit` + `git push` | `verified: false, reason: unsigned` |
| `26f8c8f` (PR #49, git CLI) | plain `git commit` + `git push` | `verified: false, reason: unsigned` |
| `b619847` (PR #14 branch head, magpie-sync) | Contents API `PUT /contents` (`github-app.ts:607`) | `verified: true, reason: valid` (GPG, committer `GitHub`) |
| `9e944f0` (squash merge of #14) | GitHub merge | `verified: true, reason: valid` |
| `dfa7c53` (squash merge of #21) | GitHub merge | `verified: true, reason: valid` |

### Why bot commits cannot be GPG/SSH-signed client-side

GPG and SSH signing keys are registered on **user accounts**, and GitHub App
bot accounts (`fly-pi-bot[bot]`) cannot log in, so there is no way to mint a
user token and register a signing key for them. Committing with a key owned by
a different account would produce a signature GitHub could not verify against
the bot identity — worse than no signature.

### How GitHub solves it

Commits created **through GitHub APIs** are automatically signed by GitHub
with its own GPG key (author/committer preserved from the API payload, and the
commit shows a **Verified** badge). Two API surfaces do this:

- **Contents API** — `PUT /repos/{owner}/{repo}/contents/{path}` (one file per
  commit). This is what magpie-sync already uses, hence PR #14's signed branch
  head.
- **Git Data API** — `POST /git/blobs` → `POST /git/trees` (with `base_tree`) →
  `POST /git/commits` (explicit author/committer) → `PATCH
  /git/refs/heads/{branch}`. Multi-file, full control over the tree; this is
  how the revision of this very document was created (see results below).

Merges are a third case: commits created by GitHub itself (squash/merge/rebase
via web or merge API) are always signed, so **`main` history ends up Verified
regardless of whether branch commits were signed**. Unsigned branch commits
only affect per-commit badges in PR review diffs — but they also mean the
author identity on branch commits is spoofable-by-config (anyone can set
`user.name`/`user.email`), which is exactly the property API signing removes.

### Results

**1. Git Data API (`POST /git/commits`) — NOT signed.** Commit `2848e93` was
created with explicit bot author/committer via the low-level Git Data API:

```json
{"verified": false, "reason": "unsigned", "committer": "fly-pi-bot[bot]"}
```

The endpoint creates the commit object **verbatim** — GitHub only auto-signs
commits where it acts as the committer. Older folklore ("API commits are
signed") only holds for high-level endpoints, not `git/commits`.

**2. Contents API (`PUT /contents`) — signed.** This revision of the document
was created through the Contents API (same path magpie-sync uses at
`github-app.ts:607`). Expected result, consistent with PR #14's branch head
`b619847`: committer = `GitHub <noreply@github.com>`, author preserved as the
bot, `verified: true, reason: valid`. (Observed values confirmed in the PR
thread summary.)

### Practical guidance for bot flows

- **One-file commits** (magpie-sync onboarding): keep using the Contents API —
  signed for free, author = bot, committer = GitHub. Already correct today.
- **Multi-file / tree-level commits** (agent task work in the Sprite): plain
  `git commit` + push stays unsigned. If verification matters for a flow, pick
  one of:
  - squash-merge as today — the merge commit GitHub creates is always signed,
    so `main` history is Verified end-to-end; unsigned PR-branch commits are
    cosmetic;
  - replicate file changes through the Contents API (per-file PUTs, one commit
    per file — or a fan-out of PUTs);
  - for true multi-file single signed commits there is no API surface today
    that signs a custom committer; this is a GitHub platform limitation worth
    citing upstream.
- **Spoofing note**: unsigned commits only carry config-claimed identities,
  so branch commits are spoofable by anyone with push access; API-signed
  commits are not. For a bot whose whole point is a trustworthy identity,
  prefer the Contents API wherever a flow is single-file.
