# pi-bot CI flake — fixed setTimeout before async assertions (2026-12-01)

## Symptom

CI run [#46708052036](https://github.com/bxb100/fly-hacksgiving/actions/runs/46708052036) (run #39, commit `1a7c7ac`) failed in the `pi-bot` job, step `npm test`:

```
FAIL test/orchestrator.test.ts > ... > verifies signatures, syncs Magpie library, ...
AssertionError: the given combination of arguments (undefined and string) is invalid
❯ test/orchestrator.test.ts:305:38
   expect(github.comments[2]?.body).toContain("Answered turn 1 using claude-sonnet-4-6 (fork=true")
```

`(undefined and string)` means `github.comments[2]` did not exist yet — the orchestrator had not finished the fork-PR turn within the test's fixed `setTimeout(150)` wait. `infra` and `ingress-guard` jobs passed; the same test passes consistently locally.

## Root cause

`test/orchestrator.test.ts` dispatched a webhook then asserted on async turn results after fixed sleeps (120–250ms). Under CI load a turn takes longer than the sleep, so assertions ran before the fake `GitHubAppClient.comments` array was appended. Classic timing flake, not a code regression.

Completion ordering in `src/server/orchestrator.ts` makes the outcome comment a reliable completion signal:

- `await this.tokens.revokeForJob(job.id)` (line ~1424) runs **before** `completeMentionTurn()` posts the comment.
- Bootstrap, checkpoint creation, toolkit install, `seenPayloads`, reaction updates all precede the comment as well.

So "comment N exists" ⇒ all turn-N side effects are settled and safe to assert.

## Fix (PR #19, commit `22e278c`)

Replaced all 7 fixed-sleep gates in `test/orchestrator.test.ts` with `vi.waitFor(() => { ...expects... }, { timeout: 15_000 })` polling on the completion signal — matching the pattern already used by the prewarm-ordering test in the same file. Each subsequent webhook dispatch is gated on the previous turn's full assertion block, preserving turn serialization deterministically.

Verified: full suite 14 files / 71 tests green; the flaky file passed 3 consecutive standalone runs; first test ~1.2s → ~450ms.

## Environment note (local-only, not a CI issue)

`agent.test.ts:708` ("strips MAGPIE_GATEWAY_KEY...") fails locally when the developer shell already exports `MAGPIE_GATEWAY_KEY`: the test asserts the runner prints `KEY=MISSING`, but it inherits the real key from the process env. GitHub Actions has no such variable, so CI is unaffected. Run tests with `env -u MAGPIE_GATEWAY_KEY npm test` in a dev Sprite.

## Local install note

The Sprite sandbox rejects `remote`-type lockfile entries (`EALLOWREMOTE`) because `package-lock.json` resolves `@fly/sprites` to an `registry.npmmirror.com` tarball. Workaround: `sed -i 's|registry.npmmirror.com|registry.npmjs.org|g' package-lock.json && npm ci`, then restore the lockfile (`git checkout -- package-lock.json`).
