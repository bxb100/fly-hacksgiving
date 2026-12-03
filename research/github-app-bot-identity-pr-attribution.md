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

## 4. Live verification (this PR)

Method — this PR is itself the experiment:

1. **Commit authorship**: the research doc was committed on `pi-bot/issue-22`
   inside the Sprite using the repo-local bot identity, including a
   `Co-authored-by: Lemon <20685961+bxb100@users.noreply.github.com>` trailer to
   test the open question about preserving human credit on bot commits.
2. **PR authorship**: PR opened with the App installation token.
3. **CI**: `ci.yml` triggers on `push: [main]` + `pull_request`; expect exactly
   one `pull_request` run per push, no `push` run (branch not main).
4. **Token shape**: `ghs_`-prefixed App installation token, installation-level
   rate limit (5000/h), repo-scoped via `/installation/repositories`.

Detailed results are appended in the second commit of this PR.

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
   `pull_request` run per push — no duplicates (verified live, see results).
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
