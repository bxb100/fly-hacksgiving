# Magpie Agent Instructions and Skills Control Research

Research for issue #12: replacing repository configuration PRs with centralized Magpie agent control for `AGENTS.md` and skills.

## Executive Summary

A Fly Volume cannot be directly shared between the Magpie Fly Machine and Fly Sprites. Fly Volumes are local NVMe volumes: one volume attaches to one Machine, and volumes cannot be shared across Fly apps. A Sprite's durable filesystem and checkpoints are scoped to that Sprite. Therefore, mounting Magpie's `/config` volume into every per-repository Sprite is not a viable design.

The repository already has the better distribution primitive: Magpie's authenticated `GET /v1/magpie/library` endpoint. `pi-bot` currently fetches that library during repository onboarding/drift checks and copies instructions and skills into `/opt/pi-bot/magpie` in each repository Sprite's base checkpoint. The costly part is coupling activation and update approval to `.github/magpie.yaml` and pull requests, not the absence of shared storage.

Recommendation: make the bot control plane the policy and distribution boundary. Centrally configure the gateway, model defaults, enabled repositories, and allowed skills; fetch the current library per task (using an ETag-backed cache where appropriate); validate and materialize a versioned immutable bundle into the Sprite before task execution. Retain repository `AGENTS.md` as a separate, lower-precedence project context. Remove onboarding and drift PRs only after replacing their opt-in, review, and opt-out behavior with explicit installation/repository policy and an audit trail.

## Current Architecture

- `.github/magpie.yaml` currently selects the model and optional gateway settings and stores the observed library ETag, active instruction set, skill names, and MCP tool hash.
- `MagpieSyncManager` opens a Configure Magpie PR when the file is absent, polls configured repositories, opens an Update Magpie configuration PR on drift, and enqueues a checkpoint refresh only after the relevant PR merges.
- During base checkpoint creation, `JobOrchestrator.syncMagpieLibraryToSprite()` downloads the full library and writes `/opt/pi-bot/magpie/AGENTS.md`, skill files, and a manifest. The result is captured in the Sprite checkpoint.
- `loadMagpieContext()` loads the global instructions and skill manifest on each task. The agent prompt currently lists skills and their paths; it does not automatically inject every `SKILL.md` body.
- Repository convention files are loaded from the trusted default-branch snapshot before the task branch is synced. They are explicitly wrapped as untrusted content in the prompt. This separation should remain.
- `.github/magpie.yaml` is also currently required by task execution to resolve the model and gateway token; simply deleting onboarding would break task startup unless these values have centralized defaults.

## Shared Volume Feasibility

Fly documents that a volume exists on one server, can attach to only one Machine, cannot be shared between Fly apps, and is not network storage. A volume per Machine is required, with replication left to the application. See [Fly Volumes overview](https://docs.fly.io/volumes/overview).

Fly Sprites use their own persistent filesystem. Checkpoints capture the writable filesystem overlay of one Sprite and do not share state with another Sprite. See [Sprites checkpoints](https://docs.fly.io/sprites/concepts/checkpoints) and [Sprites lifecycle and persistence](https://docs.fly.io/sprites/concepts/lifecycle).

Magpie's `/config` is attached to the Magpie Machine (see `infra/main.tf` and `services/magpie/fly.toml`). A Sprite cannot be mounted to that same Fly Volume. Even if one ran a Fly Machine as an intermediary, mounting the same volume into a Sprite is not a supported volume-sharing arrangement. A network filesystem/object-storage service or an authenticated API would be needed for cross-machine distribution; the existing Magpie API is already that service.

## Change Notification Bridge

A shim is viable if it is an event/invalidation bridge, not a shared filesystem. On a Magpie library update, it should notify pi-bot that a library version changed. The event should carry only an ETag or digest, timestamp, and scope; pi-bot remains responsible for fetching the authoritative payload from the authenticated library API. The event is a hint to refresh, not trusted file content.

Suggested flow:

1. Magpie (or a small adapter observing library writes) emits an authenticated `library_changed` event containing the new version identifier.
2. pi-bot validates and deduplicates the event, then enqueues an idempotent refresh job.
3. The worker fetches the library using the API and ETag, applies repository policy and skill allowlists, validates paths and sizes, and stages an immutable bundle.
4. After validation, the worker atomically makes the bundle current. Failed fetches or writes leave the prior known-good bundle active.
5. Task startup restores the base checkpoint, checks/refreshes the library bundle, and only then starts the agent. This ordering matters because restoring a checkpoint can overwrite changes made to a Sprite earlier.

Prefer task-start refresh as the correctness path, with the event bridge as a latency optimization and periodic ETag polling as a recovery path for dropped events. This avoids requiring a base checkpoint rebuild for every library update. If checkpoint refresh is retained as an optimization, coalesce events and avoid rebuilding every repository checkpoint synchronously; active tasks should continue on the immutable bundle digest they started with.

The bridge needs authenticated delivery, replay/idempotency handling, per-repository policy enforcement, audit records, bounded retries, and a defined Magpie-outage policy (typically use last-known-good content, while surfacing its age). Do not put gateway secrets in events, bundles, or checkpoints. Before implementing, verify whether the deployed Magpie version exposes a library-change hook or webhook; if not, implement notification in Magpie or use a small adapter/poller rather than assuming such a hook exists.

This keeps the boundaries clear: API for content, event for invalidation, Sprite filesystem for a task's local immutable copy. It provides the requested signal-driven refresh without introducing unsupported Fly Volume sharing.

## Recommended Control Plane

### 1. Separate policy from repository content

Keep the shared Magpie library as the source for centrally managed instructions and skills. Put enrollment and overrides in bot-owned control-plane state rather than requiring a repository commit:

- Global defaults: gateway URL and key reference, default model, instruction set, and default skill allowlist.
- Installation/repository policy: enabled or disabled, model override, skill allowlist/denylist, and optional instruction-set override.
- Store gateway secrets only as Fly secrets or a secrets manager reference. Never persist credentials in a Sprite checkpoint, task prompt, or an automatically generated repository file.
- Provide an explicit opt-out and a visible policy/audit record for repository owners. A closed PR is not a useful opt-out once onboarding PRs are removed.

Use the existing SQLite control database only if it is acceptable that policy is local to the bot Machine's persistent volume and has the same backup/availability constraints as that database. For multiple control-plane Machines, move authoritative policy to a replicated database rather than assuming a Fly Volume is shared.

### 2. Fetch at task execution, cache immutable bundles

At task start, resolve effective policy, fetch the library from Magpie with its ETag, apply skill allowlists, validate the response, then write a complete versioned bundle under a staging directory in the Sprite. Atomically switch a `current` pointer/manifest only after all files are written and validated. Include a digest, source ETag, active instruction ID, selected skills, and fetch timestamp in the manifest.

Do not delete the old bundle before the new one is ready. This avoids the current empty/partial state if a fetch or filesystem write fails. Keep at most a small bounded set of prior versions for debugging/rollback. Checkpoint refresh can still cache dependencies and repository state, but library freshness must no longer depend on a configuration PR merge.

For simple consistency, a task can use the latest library snapshot fetched at task start without rebuilding the base checkpoint. The prompt should reference an immutable bundle digest so a run cannot observe mixed instruction/skill versions. If library transfer cost grows, cache by ETag on the Sprite and fetch only on ETag changes, while preserving a clear fallback policy when Magpie is unavailable (last-known-good bundle versus fail closed).

### 3. Improve skill selection and loading

- Allow skills per installation/repository rather than syncing every skill by default. Enforce this allowlist in the control plane, not only in prompt text.
- Validate skill names and every relative file path; reject absolute paths, `..` traversal, symlink-like entries, excessive file counts, and bundles above configured size limits. Use atomic writes and manifest entries derived from validated paths.
- Treat skill contents and scripts as privileged capability-bearing material. A skill that instructs the model to run a script is not equivalent to harmless documentation. Require trusted library authors and an explicit policy for executable files; do not execute bundle scripts during sync.
- Load a skill's `SKILL.md` on demand when chosen, instead of only announcing its path. Cap bytes and provide a digest/version in the prompt. Avoid injecting the entire skill library into every prompt.
- Preserve provenance: identify whether instructions come from centrally approved Magpie policy or from repository files, and keep repository text explicitly untrusted. Define precedence so project instructions cannot override bot security policy or publishing constraints.

### 4. Make repository configuration optional, not implicitly trusted

A gradual migration can preserve `.github/magpie.yaml` for compatibility while changing its role:

- Treat it as optional, non-secret repo preferences only (for example model alias or skill names), subject to centrally enforced bounds.
- Do not accept gateway URL, token, or unrestricted model selection from untrusted PR branch content. For fork PRs, continue reading security-sensitive settings only from the base/default branch, or preferably ignore them in favor of control-plane policy.
- Make task execution fall back to global defaults if the file is missing. This is necessary before removing Configure Magpie PRs.
- Introduce a migration flag to select legacy PR-gated mode or centralized mode. Roll out on a small allowlisted set, compare selected library digest and prompt context, then remove legacy onboarding/drift PR generation after parity is demonstrated.

## Risks and Controls

- **Silent policy changes:** Central instructions can affect every enabled repository without a repository review. Require authenticated administrators, version history, audit logs, and ideally staged rollout/rollback by bundle digest.
- **Cross-repository blast radius:** Do not reuse one ambiguous global list for all repositories. Resolve installation and repository policy explicitly, and default to least privilege.
- **Gateway/library outage:** Decide whether a task uses a last-known-good snapshot or fails. Log the selected digest and avoid silently replacing valid cached content with an empty library on transient failures.
- **Checkpoint staleness:** A library update should not require refreshing every repository checkpoint. Fetch/materialize the policy bundle at runtime, while checkpointing only stable runtime dependencies and repository bootstrap state.
- **Prompt injection and code execution:** Centralized instructions are more trusted than repository content, but can still be compromised. Skills need source controls, path/size validation, script execution policy, and clear prompt trust boundaries.
- **Multiple bot Machines:** Fly Volumes are not shared. Use a genuinely shared/replicated policy database if control-plane horizontal scaling is introduced; do not mount the bot's existing SQLite volume on multiple Machines.

## Proposed Implementation Sequence

1. Add an effective Magpie policy resolver with global defaults and per-repository enrollment/overrides; keep the legacy YAML parser intact during migration.
2. Make task execution succeed without `.github/magpie.yaml`, using centralized gateway/model configuration and an explicit disabled-repository policy.
3. Move library fetch/materialization to task execution, with ETag/digest caching, path/size validation, atomic replacement, and last-known-good behavior.
4. Change skill loading to on-demand and apply the central allowlist before files are exposed to the agent.
5. Add tests for missing config fallback, allowlist enforcement, fork/base-branch trust, stale cache on API failure, malformed/oversized/path-traversing bundles, and atomic update failures.
6. Run centralized mode for a canary, compare rendered context and gateway/model selection against legacy mode, then disable Configure/Sync PR creation behind a feature flag and remove it after migration.

## Implementation Status (Phase 1)

Phase 1 of the proposed sequence is implemented on the stacked policy branch:

- `magpie_policies` and `magpie_policy_audit` tables store per-repository enrollment, model override, instruction-set preference, and skill allowlist with monotonic versions and an actor-attributed audit trail.
- `MAGPIE_POLICY_MODE=legacy|centralized` selects between the existing `.github/magpie.yaml` path and control-plane resolution. Centralized mode never reads gateway URL, token, or model values from repository content, including fork PRs.
- Task startup falls back to `MAGPIE_DEFAULT_MODEL` / `MAGPIE_DEFAULT_SKILLS` when no repository record exists, fails explicitly for disabled repositories, and filters library skills by the allowlist before writing them into the Sprite.
- The policy fingerprint participates in base-checkpoint invalidation, so tightening an allowlist rebuilds the checkpoint instead of reusing a stale library.
- `npm run policy -- list|show|set|audit` manages policy locally on the control-plane Machine; the CLI opens the database without crash-loop recovery so it cannot requeue jobs owned by a live server.

Still deferred to later phases: ETag-backed runtime bundle materialization with atomic `current` switching and last-known-good fallback, on-demand `SKILL.md` loading with byte caps, path/size validation of bundles, and the authenticated Magpie change signal.

## Decision

Do not add a shared volume. Use Magpie's authenticated library API as the distribution channel and move configuration approval/enrollment to a centralized policy layer. The library delivery portion is already present; the missing work is policy resolution, optional-config fallback, per-task bundle versioning/validation, and an opt-out/audit workflow to replace the PR lifecycle.
