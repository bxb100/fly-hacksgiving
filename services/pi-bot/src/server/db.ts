import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { InFlightMode, MagpieSteerRules } from "../shared/magpie-config.js";

export interface RepoSpriteRecord {
  readonly repoFullName: string;
  readonly spriteName: string;
  readonly baseCheckpointId: string;
  readonly repoRev: string;
  readonly magpieLibraryEtag: string;
  readonly magpiePolicyHash: string;
  readonly runnerHash: string;
  readonly defaultBranch: string;
  readonly updatedAt: string;
}

/**
 * Centralized per-repository Magpie policy owned by the pi-bot control plane.
 * `allowedSkills: null` inherits the global default list; `[]` denies every skill.
 */
export interface MagpiePolicyRecord {
  readonly repoFullName: string;
  readonly enabled: boolean;
  readonly modelOverride: string | null;
  readonly allowedSkills: readonly string[] | null;
  readonly instructionsActive: string | null;
  readonly version: number;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

/** Append-only audit trail entry for a policy write. */
export interface MagpiePolicyAuditRecord {
  readonly id: number;
  readonly repoFullName: string;
  readonly version: number;
  readonly actor: string;
  readonly before: MagpiePolicyRecord | null;
  readonly after: MagpiePolicyRecord;
  readonly createdAt: string;
}

export type OnboardingStatus = "open" | "active" | "ignored";

export interface RepoOnboardingRecord {
  readonly repoFullName: string;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly defaultBranch: string;
  readonly status: OnboardingStatus;
  readonly onboardingPrNumber: number | null;
  readonly recheckCommentId: number | null;
  readonly syncPrNumber: number | null;
  readonly checkIntervalMinutes: number;
  readonly lastCheckedAt: string | null;
  readonly updatedAt: string;
}

export type JobStatus = "queued" | "running" | "done" | "failed";

export type JobPhase =
  | "queued"
  | "bootstrap"
  | "sync"
  | "dispatched"
  | "running"
  | "publishing"
  | "interrupted"
  | "superseded"
  | "done"
  | "failed";

export interface JobDispatchMeta {
  readonly spriteName: string;
  readonly allowedPublishBranch: string | null;
  readonly eyesReactionId?: number;
  readonly inFlightMode: InFlightMode;
  readonly steerRules?: MagpieSteerRules;
  readonly steerDir?: string;
  readonly debounceMs: number;
  readonly actors: string[];
  readonly steersInjected: number;
  readonly startedAtMs: number;
  readonly isReadOnlyTask?: boolean;
  readonly tokenRefreshCount?: number;
  readonly lastTokenRefreshAtMs?: number;
}

export interface MentionJobPayload {
  readonly kind: "mention";
  readonly deliveryId: string;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly issueNumber: number;
  readonly isPullRequest: boolean;
  readonly title: string;
  readonly issueBody: string;
  readonly actor: string;
  readonly actorId?: number;
  readonly userPrompt: string;
  readonly viaTrigger?: boolean;
  readonly triggerItemType: "issue" | "issue_comment" | "pr_review_comment";
  readonly triggerCommentId?: number;
  readonly eyesReactionId?: number;
  readonly reviewCommentPath?: string;
  readonly reviewCommentLine?: number;
  readonly reviewCommentDiffHunk?: string;
}

export type ThreadMessageLevel = "explicit_request" | "candidate";

export type ThreadMessageStatus =
  | "pending"
  | "buffered"
  | "in_flight"
  | "steered"
  | "consumed";

export interface ThreadMessageRecord {
  readonly id: number;
  readonly deliveryId: string;
  readonly repoFullName: string;
  readonly issueNumber: number;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly isPullRequest: boolean;
  readonly title: string;
  readonly issueBody: string;
  readonly actor: string;
  readonly actorId: number | null;
  readonly userPrompt: string;
  readonly rawBody: string;
  readonly level: ThreadMessageLevel;
  readonly viaTrigger: boolean;
  readonly triggerItemType: "issue" | "issue_comment" | "pr_review_comment";
  readonly triggerCommentId: number | null;
  readonly eyesReactionId: number | null;
  readonly reviewCommentPath: string | null;
  readonly reviewCommentLine: number | null;
  readonly reviewCommentDiffHunk: string | null;
  readonly status: ThreadMessageStatus;
  readonly jobId: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RefreshSnapshotJobPayload {
  readonly kind: "refresh_snapshot";
  readonly deliveryId: string;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly repoFullName: string;
  readonly defaultBranch: string;
  readonly targetSha: string;
  readonly reason: string;
}

export type JobPayload = MentionJobPayload | RefreshSnapshotJobPayload;

export interface JobRecord {
  readonly id: number;
  readonly deliveryId: string;
  readonly repoFullName: string;
  readonly status: JobStatus;
  readonly phase: JobPhase;
  readonly attempt: number;
  readonly runAfter: string | null;
  readonly leaseExpiresAt: string | null;
  readonly heartbeatAt: string | null;
  readonly payload: JobPayload;
  readonly error: string | null;
  readonly publishedSha: string | null;
  readonly publishedUrl: string | null;
  readonly durationMs: number | null;
  readonly remoteSessionId: string | null;
  readonly callbackTokenHash: string | null;
  readonly dispatchMeta: JobDispatchMeta | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThreadRecord {
  readonly repoFullName: string;
  readonly issueNumber: number;
  readonly sessionRevision: number;
  readonly sessionBytes: number;
  readonly workBranch: string | null;
  readonly lastPublishedUrl: string | null;
  readonly updatedAt: string;
}

export interface ControlDbOptions {
  readonly maxAttempts?: number;
  /** Skip crash-loop recovery; policy tooling must not requeue jobs owned by a live server. */
  readonly recoverJobs?: boolean;
}

interface MagpiePolicyRow {
  readonly repo_full_name: string;
  readonly enabled: number;
  readonly model_override: string | null;
  readonly allowed_skills_json: string | null;
  readonly instructions_active: string | null;
  readonly version: number;
  readonly updated_by: string;
  readonly updated_at: string;
}

function rowToMagpiePolicy(row: MagpiePolicyRow): MagpiePolicyRecord {
  let allowedSkills: readonly string[] | null = null;
  if (row.allowed_skills_json !== null) {
    const parsed: unknown = JSON.parse(row.allowed_skills_json);
    allowedSkills = Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string")
      : [];
  }
  return {
    repoFullName: row.repo_full_name,
    enabled: row.enabled === 1,
    modelOverride: row.model_override,
    allowedSkills,
    instructionsActive: row.instructions_active,
    version: row.version,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function parseJobPayload(rawJson: string): JobPayload {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  if (parsed.kind === "refresh_snapshot") {
    return parsed as unknown as RefreshSnapshotJobPayload;
  }
  return {
    ...(parsed as unknown as Omit<MentionJobPayload, "kind">),
    kind: "mention",
  };
}

/**
 * Control-plane SQLite store backed by `node:sqlite` (`DatabaseSync` in WAL mode).
 * Tracks per-repository Sprite base checkpoints (`repo_rev` + `base_checkpoint_id` +
 * `magpie_library_etag`), Renovate-style onboarding/sync state, lease-backed webhook job queue,
 * and metadata for per-Issue/PR `pi-durable` conversation SQLite files.
 */
export class ControlDb {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly threadsDir: string;
  readonly maxAttempts: number;

  constructor(dataDir: string, options: ControlDbOptions = {}) {
    this.dataDir = dataDir;
    this.threadsDir = path.join(dataDir, "threads");
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    fs.mkdirSync(this.threadsDir, { recursive: true });

    const dbPath = path.join(dataDir, "control.sqlite");
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS repo_sprites (
        repo_full_name TEXT PRIMARY KEY,
        sprite_name TEXT NOT NULL,
        base_checkpoint_id TEXT NOT NULL,
        repo_rev TEXT NOT NULL,
        magpie_library_etag TEXT NOT NULL DEFAULT '',
        runner_hash TEXT NOT NULL DEFAULT '',
        default_branch TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS repo_onboarding (
        repo_full_name TEXT PRIMARY KEY,
        installation_id INTEGER NOT NULL,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        default_branch TEXT NOT NULL,
        status TEXT NOT NULL,
        onboarding_pr_number INTEGER,
        recheck_comment_id INTEGER,
        sync_pr_number INTEGER,
        check_interval_minutes INTEGER NOT NULL DEFAULT 3,
        last_checked_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL UNIQUE,
        repo_full_name TEXT NOT NULL,
        issue_number INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'queued',
        attempt INTEGER NOT NULL DEFAULT 0,
        run_after TEXT,
        lease_expires_at TEXT,
        heartbeat_at TEXT,
        payload_json TEXT NOT NULL,
        error TEXT,
        published_sha TEXT,
        published_url TEXT,
        duration_ms INTEGER,
        remote_session_id TEXT,
        callback_token_hash TEXT,
        dispatch_meta_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL UNIQUE,
        repo_full_name TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        installation_id INTEGER NOT NULL,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        is_pull_request INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        issue_body TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL,
        actor_id INTEGER,
        user_prompt TEXT NOT NULL,
        raw_body TEXT NOT NULL DEFAULT '',
        level TEXT NOT NULL,
        via_trigger INTEGER NOT NULL DEFAULT 0,
        trigger_item_type TEXT NOT NULL,
        trigger_comment_id INTEGER,
        eyes_reaction_id INTEGER,
        review_comment_path TEXT,
        review_comment_line INTEGER,
        review_comment_diff_hunk TEXT,
        status TEXT NOT NULL,
        job_id INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        repo_full_name TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        session_revision INTEGER NOT NULL DEFAULT 0,
        session_bytes INTEGER NOT NULL DEFAULT 0,
        work_branch TEXT,
        last_published_url TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (repo_full_name, issue_number)
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status_repo
        ON jobs (status, repo_full_name, id);

      CREATE TABLE IF NOT EXISTS magpie_policies (
        repo_full_name TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        model_override TEXT,
        allowed_skills_json TEXT,
        instructions_active TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS magpie_policy_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_full_name TEXT NOT NULL,
        version INTEGER NOT NULL,
        actor TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_magpie_policy_audit_repo
        ON magpie_policy_audit (repo_full_name, id DESC);

      CREATE INDEX IF NOT EXISTS idx_thread_messages_lookup
        ON thread_messages (repo_full_name, issue_number, status, id);
    `);

    this.migrateRepoSpritesColumns();
    this.ensureColumn("repo_sprites", "magpie_policy_hash", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("jobs", "issue_number", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("jobs", "phase", "TEXT NOT NULL DEFAULT 'queued'");
    this.ensureColumn("jobs", "attempt", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("jobs", "run_after", "TEXT");
    this.ensureColumn("jobs", "lease_expires_at", "TEXT");
    this.ensureColumn("jobs", "heartbeat_at", "TEXT");
    this.ensureColumn("jobs", "published_sha", "TEXT");
    this.ensureColumn("jobs", "published_url", "TEXT");
    this.ensureColumn("jobs", "duration_ms", "INTEGER");
    this.ensureColumn("jobs", "remote_session_id", "TEXT");
    this.ensureColumn("jobs", "callback_token_hash", "TEXT");
    this.ensureColumn("jobs", "dispatch_meta_json", "TEXT");

    if (options.recoverJobs === false) {
      return;
    }

    const now = new Date().toISOString();
    // Only recover jobs that were running synchronously in-process (`phase != 'dispatched'`).
    // Remotely dispatched Sprite sessions outlive control-plane restarts and are finalized via callback/reconciler.
    this.db
      .prepare(
        `UPDATE thread_messages
         SET status = 'consumed', updated_at = ?
         WHERE status = 'in_flight'
           AND job_id IN (SELECT id FROM jobs WHERE status = 'running' AND phase != 'dispatched' AND attempt >= ?)`,
      )
      .run(now, this.maxAttempts);

    this.db
      .prepare(
        `UPDATE thread_messages
         SET status = CASE WHEN level = 'candidate' THEN 'buffered' ELSE 'pending' END,
             job_id = NULL,
             updated_at = ?
         WHERE status = 'in_flight'
           AND job_id IN (SELECT id FROM jobs WHERE status = 'running' AND phase != 'dispatched' AND attempt < ?)`,
      )
      .run(now, this.maxAttempts);

    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'failed', phase = 'failed', lease_expires_at = NULL,
             error = 'crash_loop: exceeded max attempts', updated_at = ?
         WHERE status = 'running' AND phase != 'dispatched' AND attempt >= ?`,
      )
      .run(now, this.maxAttempts);

    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'queued', phase = 'interrupted', lease_expires_at = NULL, updated_at = ?
         WHERE status = 'running' AND phase != 'dispatched' AND attempt < ?`,
      )
      .run(now, this.maxAttempts);
  }

  private migrateRepoSpritesColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(repo_sprites)").all() as Array<{
      name: string;
    }>;
    const names = new Set(cols.map((c) => c.name));
    if (!names.has("repo_rev")) {
      this.db.exec("ALTER TABLE repo_sprites ADD COLUMN repo_rev TEXT NOT NULL DEFAULT ''");
      if (names.has("base_sha")) {
        this.db.exec("UPDATE repo_sprites SET repo_rev = base_sha WHERE repo_rev = ''");
      }
    }
    if (!names.has("magpie_library_etag")) {
      this.db.exec(
        "ALTER TABLE repo_sprites ADD COLUMN magpie_library_etag TEXT NOT NULL DEFAULT ''",
      );
    }
    if (!names.has("runner_hash")) {
      this.db.exec("ALTER TABLE repo_sprites ADD COLUMN runner_hash TEXT NOT NULL DEFAULT ''");
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  threadDbPath(owner: string, repo: string, issueNumber: number): string {
    const safeOwner = owner.replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeRepo = repo.replace(/[^a-zA-Z0-9._-]/g, "_");
    const repoHash = createHash("sha256")
      .update(`${owner}/${repo}`.toLowerCase())
      .digest("hex")
      .slice(0, 8);
    return path.join(
      this.threadsDir,
      `${safeOwner}__${safeRepo}__${repoHash}__${issueNumber}.sqlite`,
    );
  }

  getRepoSprite(repoFullName: string): RepoSpriteRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT repo_full_name, sprite_name, base_checkpoint_id, repo_rev,
                magpie_library_etag, magpie_policy_hash, runner_hash, default_branch, updated_at
         FROM repo_sprites WHERE repo_full_name = ?`,
      )
      .get(repoFullName) as
      | {
          repo_full_name: string;
          sprite_name: string;
          base_checkpoint_id: string;
          repo_rev: string;
          magpie_library_etag: string;
          magpie_policy_hash: string;
          runner_hash: string;
          default_branch: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return undefined;
    return {
      repoFullName: row.repo_full_name,
      spriteName: row.sprite_name,
      baseCheckpointId: row.base_checkpoint_id,
      repoRev: row.repo_rev,
      magpieLibraryEtag: row.magpie_library_etag,
      magpiePolicyHash: row.magpie_policy_hash ?? "",
      runnerHash: row.runner_hash,
      defaultBranch: row.default_branch,
      updatedAt: row.updated_at,
    };
  }

  upsertRepoSprite(
    record: Omit<RepoSpriteRecord, "updatedAt" | "magpiePolicyHash"> & {
      readonly magpiePolicyHash?: string;
    },
  ): RepoSpriteRecord {
    const updatedAt = new Date().toISOString();
    const magpiePolicyHash = record.magpiePolicyHash ?? "";
    const cols = this.db.prepare("PRAGMA table_info(repo_sprites)").all() as Array<{
      name: string;
    }>;
    const hasLegacyBaseSha = cols.some((c) => c.name === "base_sha");

    if (hasLegacyBaseSha) {
      this.db
        .prepare(
          `INSERT INTO repo_sprites (
             repo_full_name, sprite_name, base_checkpoint_id, repo_rev, base_sha,
             magpie_library_etag, magpie_policy_hash, runner_hash, default_branch, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_full_name) DO UPDATE SET
             sprite_name = excluded.sprite_name,
             base_checkpoint_id = excluded.base_checkpoint_id,
             repo_rev = excluded.repo_rev,
             base_sha = excluded.base_sha,
             magpie_library_etag = excluded.magpie_library_etag,
             magpie_policy_hash = excluded.magpie_policy_hash,
             runner_hash = excluded.runner_hash,
             default_branch = excluded.default_branch,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.repoFullName,
          record.spriteName,
          record.baseCheckpointId,
          record.repoRev,
          record.repoRev,
          record.magpieLibraryEtag,
          magpiePolicyHash,
          record.runnerHash,
          record.defaultBranch,
          updatedAt,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO repo_sprites (
             repo_full_name, sprite_name, base_checkpoint_id, repo_rev,
             magpie_library_etag, magpie_policy_hash, runner_hash, default_branch, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_full_name) DO UPDATE SET
             sprite_name = excluded.sprite_name,
             base_checkpoint_id = excluded.base_checkpoint_id,
             repo_rev = excluded.repo_rev,
             magpie_library_etag = excluded.magpie_library_etag,
             magpie_policy_hash = excluded.magpie_policy_hash,
             runner_hash = excluded.runner_hash,
             default_branch = excluded.default_branch,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.repoFullName,
          record.spriteName,
          record.baseCheckpointId,
          record.repoRev,
          record.magpieLibraryEtag,
          magpiePolicyHash,
          record.runnerHash,
          record.defaultBranch,
          updatedAt,
        );
    }
    return { ...record, magpiePolicyHash, updatedAt };
  }

  clearRepoSprite(repoFullName: string): void {
    this.db.prepare("DELETE FROM repo_sprites WHERE repo_full_name = ?").run(repoFullName);
  }

  getRepoOnboarding(repoFullName: string): RepoOnboardingRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT repo_full_name, installation_id, owner, repo, default_branch, status,
                onboarding_pr_number, recheck_comment_id, sync_pr_number,
                check_interval_minutes, last_checked_at, updated_at
         FROM repo_onboarding WHERE repo_full_name = ?`,
      )
      .get(repoFullName) as
      | {
          repo_full_name: string;
          installation_id: number;
          owner: string;
          repo: string;
          default_branch: string;
          status: OnboardingStatus;
          onboarding_pr_number: number | null;
          recheck_comment_id: number | null;
          sync_pr_number: number | null;
          check_interval_minutes: number;
          last_checked_at: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      repoFullName: row.repo_full_name,
      installationId: row.installation_id,
      owner: row.owner,
      repo: row.repo,
      defaultBranch: row.default_branch,
      status: row.status,
      onboardingPrNumber: row.onboarding_pr_number,
      recheckCommentId: row.recheck_comment_id,
      syncPrNumber: row.sync_pr_number,
      checkIntervalMinutes: row.check_interval_minutes,
      lastCheckedAt: row.last_checked_at,
      updatedAt: row.updated_at,
    };
  }

  upsertRepoOnboarding(record: {
    readonly repoFullName: string;
    readonly installationId: number;
    readonly owner: string;
    readonly repo: string;
    readonly defaultBranch: string;
    readonly status: OnboardingStatus;
    readonly onboardingPrNumber?: number | null;
    readonly recheckCommentId?: number | null;
    readonly syncPrNumber?: number | null;
    readonly checkIntervalMinutes?: number;
    readonly lastCheckedAt?: string | null;
  }): RepoOnboardingRecord {
    const updatedAt = new Date().toISOString();
    const existing = this.getRepoOnboarding(record.repoFullName);
    const onboardingPrNumber =
      record.onboardingPrNumber !== undefined
        ? record.onboardingPrNumber
        : (existing?.onboardingPrNumber ?? null);
    const recheckCommentId =
      record.recheckCommentId !== undefined
        ? record.recheckCommentId
        : (existing?.recheckCommentId ?? null);
    const syncPrNumber =
      record.syncPrNumber !== undefined
        ? record.syncPrNumber
        : (existing?.syncPrNumber ?? null);
    const checkIntervalMinutes =
      record.checkIntervalMinutes ?? existing?.checkIntervalMinutes ?? 3;
    const lastCheckedAt =
      record.lastCheckedAt !== undefined
        ? record.lastCheckedAt
        : (existing?.lastCheckedAt ?? null);

    this.db
      .prepare(
        `INSERT INTO repo_onboarding (
           repo_full_name, installation_id, owner, repo, default_branch, status,
           onboarding_pr_number, recheck_comment_id, sync_pr_number,
           check_interval_minutes, last_checked_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo_full_name) DO UPDATE SET
           installation_id = excluded.installation_id,
           owner = excluded.owner,
           repo = excluded.repo,
           default_branch = excluded.default_branch,
           status = excluded.status,
           onboarding_pr_number = excluded.onboarding_pr_number,
           recheck_comment_id = excluded.recheck_comment_id,
           sync_pr_number = excluded.sync_pr_number,
           check_interval_minutes = excluded.check_interval_minutes,
           last_checked_at = excluded.last_checked_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.repoFullName,
        record.installationId,
        record.owner,
        record.repo,
        record.defaultBranch,
        record.status,
        onboardingPrNumber,
        recheckCommentId,
        syncPrNumber,
        checkIntervalMinutes,
        lastCheckedAt,
        updatedAt,
      );

    return {
      repoFullName: record.repoFullName,
      installationId: record.installationId,
      owner: record.owner,
      repo: record.repo,
      defaultBranch: record.defaultBranch,
      status: record.status,
      onboardingPrNumber,
      recheckCommentId,
      syncPrNumber,
      checkIntervalMinutes,
      lastCheckedAt,
      updatedAt,
    };
  }

  listDueReposForMagpieCheck(nowMs = Date.now()): RepoOnboardingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT repo_full_name, installation_id, owner, repo, default_branch, status,
                onboarding_pr_number, recheck_comment_id, sync_pr_number,
                check_interval_minutes, last_checked_at, updated_at
         FROM repo_onboarding
         WHERE status = 'active'`,
      )
      .all() as Array<{
      repo_full_name: string;
      installation_id: number;
      owner: string;
      repo: string;
      default_branch: string;
      status: OnboardingStatus;
      onboarding_pr_number: number | null;
      recheck_comment_id: number | null;
      sync_pr_number: number | null;
      check_interval_minutes: number;
      last_checked_at: string | null;
      updated_at: string;
    }>;

    const due: RepoOnboardingRecord[] = [];
    for (const row of rows) {
      const intervalMs = Math.max(1, row.check_interval_minutes) * 60_000;
      const lastMs = row.last_checked_at ? Date.parse(row.last_checked_at) : 0;
      if (!Number.isFinite(lastMs) || nowMs - lastMs >= intervalMs) {
        due.push({
          repoFullName: row.repo_full_name,
          installationId: row.installation_id,
          owner: row.owner,
          repo: row.repo,
          defaultBranch: row.default_branch,
          status: row.status,
          onboardingPrNumber: row.onboarding_pr_number,
          recheckCommentId: row.recheck_comment_id,
          syncPrNumber: row.sync_pr_number,
          checkIntervalMinutes: row.check_interval_minutes,
          lastCheckedAt: row.last_checked_at,
          updatedAt: row.updated_at,
        });
      }
    }
    return due;
  }

  countQueuedForRepo(repoFullName: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE repo_full_name = ? AND status = 'queued'")
      .get(repoFullName) as { cnt: number };
    return row.cnt;
  }

  hasJobByDeliveryId(deliveryId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM jobs WHERE delivery_id = ? LIMIT 1")
      .get(deliveryId) as { found?: number } | undefined;
    return row?.found === 1;
  }

  hasDeliveryId(deliveryId: string): boolean {
    if (this.hasJobByDeliveryId(deliveryId)) return true;
    const row = this.db
      .prepare("SELECT 1 AS found FROM thread_messages WHERE delivery_id = ? LIMIT 1")
      .get(deliveryId) as { found?: number } | undefined;
    return row?.found === 1;
  }

  hasPiHandledThread(repoFullName: string, issueNumber: number): boolean {
    if (issueNumber <= 0) return false;
    const threadRow = this.db
      .prepare("SELECT 1 AS found FROM threads WHERE repo_full_name = ? AND issue_number = ? LIMIT 1")
      .get(repoFullName, issueNumber) as { found?: number } | undefined;
    if (threadRow?.found === 1) return true;

    const jobRow = this.db
      .prepare(
        `SELECT 1 AS found FROM jobs
         WHERE repo_full_name = ? AND issue_number = ? AND status IN ('queued', 'running', 'done')
         LIMIT 1`,
      )
      .get(repoFullName, issueNumber) as { found?: number } | undefined;
    if (jobRow?.found === 1) return true;

    const msgRow = this.db
      .prepare(
        `SELECT 1 AS found FROM thread_messages
         WHERE repo_full_name = ? AND issue_number = ? AND level = 'explicit_request'
         LIMIT 1`,
      )
      .get(repoFullName, issueNumber) as { found?: number } | undefined;
    return msgRow?.found === 1;
  }

  insertThreadMessage(input: {
    readonly payload: MentionJobPayload;
    readonly rawBody?: string;
    readonly level: ThreadMessageLevel;
    readonly status: Extract<ThreadMessageStatus, "pending" | "buffered">;
    readonly jobId?: number | null;
  }): { inserted: boolean; id?: number } {
    const p = input.payload;
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO thread_messages (
           delivery_id, repo_full_name, issue_number, installation_id, owner, repo,
           is_pull_request, title, issue_body, actor, actor_id, user_prompt, raw_body,
           level, via_trigger, trigger_item_type, trigger_comment_id, eyes_reaction_id,
           review_comment_path, review_comment_line, review_comment_diff_hunk,
           status, job_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        p.deliveryId,
        p.repoFullName,
        p.issueNumber,
        p.installationId,
        p.owner,
        p.repo,
        p.isPullRequest ? 1 : 0,
        p.title,
        p.issueBody,
        p.actor,
        p.actorId ?? null,
        p.userPrompt,
        input.rawBody ?? p.userPrompt,
        input.level,
        p.viaTrigger ? 1 : 0,
        p.triggerItemType,
        p.triggerCommentId ?? null,
        p.eyesReactionId ?? null,
        p.reviewCommentPath ?? null,
        p.reviewCommentLine ?? null,
        p.reviewCommentDiffHunk ?? null,
        input.status,
        input.jobId ?? null,
        now,
        now,
      );
    if (res.changes === 0) {
      return { inserted: false };
    }
    return { inserted: true, id: Number(res.lastInsertRowid) };
  }

  private mapThreadMessageRow(row: {
    id: number;
    delivery_id: string;
    repo_full_name: string;
    issue_number: number;
    installation_id: number;
    owner: string;
    repo: string;
    is_pull_request: number;
    title: string;
    issue_body: string;
    actor: string;
    actor_id: number | null;
    user_prompt: string;
    raw_body: string;
    level: ThreadMessageLevel;
    via_trigger: number;
    trigger_item_type: "issue" | "issue_comment" | "pr_review_comment";
    trigger_comment_id: number | null;
    eyes_reaction_id: number | null;
    review_comment_path: string | null;
    review_comment_line: number | null;
    review_comment_diff_hunk: string | null;
    status: ThreadMessageStatus;
    job_id: number | null;
    created_at: string;
    updated_at: string;
  }): ThreadMessageRecord {
    return {
      id: row.id,
      deliveryId: row.delivery_id,
      repoFullName: row.repo_full_name,
      issueNumber: row.issue_number,
      installationId: row.installation_id,
      owner: row.owner,
      repo: row.repo,
      isPullRequest: row.is_pull_request === 1,
      title: row.title,
      issueBody: row.issue_body,
      actor: row.actor,
      actorId: row.actor_id,
      userPrompt: row.user_prompt,
      rawBody: row.raw_body,
      level: row.level,
      viaTrigger: row.via_trigger === 1,
      triggerItemType: row.trigger_item_type,
      triggerCommentId: row.trigger_comment_id,
      eyesReactionId: row.eyes_reaction_id,
      reviewCommentPath: row.review_comment_path,
      reviewCommentLine: row.review_comment_line,
      reviewCommentDiffHunk: row.review_comment_diff_hunk,
      status: row.status,
      jobId: row.job_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listThreadMessages(
    repoFullName: string,
    issueNumber: number,
    statuses?: readonly ThreadMessageStatus[],
  ): ThreadMessageRecord[] {
    const baseSql = `SELECT id, delivery_id, repo_full_name, issue_number, installation_id, owner, repo,
                            is_pull_request, title, issue_body, actor, actor_id, user_prompt, raw_body,
                            level, via_trigger, trigger_item_type, trigger_comment_id, eyes_reaction_id,
                            review_comment_path, review_comment_line, review_comment_diff_hunk,
                            status, job_id, created_at, updated_at
                     FROM thread_messages
                     WHERE repo_full_name = ? AND issue_number = ?`;

    if (statuses && statuses.length > 0) {
      const placeholders = statuses.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`${baseSql} AND status IN (${placeholders}) ORDER BY id ASC`)
        .all(repoFullName, issueNumber, ...statuses) as Array<
        Parameters<ControlDb["mapThreadMessageRow"]>[0]
      >;
      return rows.map((r) => this.mapThreadMessageRow(r));
    }

    const rows = this.db
      .prepare(`${baseSql} ORDER BY id ASC`)
      .all(repoFullName, issueNumber) as Array<Parameters<ControlDb["mapThreadMessageRow"]>[0]>;
    return rows.map((r) => this.mapThreadMessageRow(r));
  }

  claimThreadMessagesForJob(
    repoFullName: string,
    issueNumber: number,
    jobId: number,
  ): { requests: ThreadMessageRecord[]; candidates: ThreadMessageRecord[] } {
    if (issueNumber <= 0) {
      return { requests: [], candidates: [] };
    }
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          `SELECT id, delivery_id, repo_full_name, issue_number, installation_id, owner, repo,
                  is_pull_request, title, issue_body, actor, actor_id, user_prompt, raw_body,
                  level, via_trigger, trigger_item_type, trigger_comment_id, eyes_reaction_id,
                  review_comment_path, review_comment_line, review_comment_diff_hunk,
                  status, job_id, created_at, updated_at
           FROM thread_messages
           WHERE repo_full_name = ? AND issue_number = ? AND status IN ('pending', 'buffered')
           ORDER BY id ASC`,
        )
        .all(repoFullName, issueNumber) as Array<Parameters<ControlDb["mapThreadMessageRow"]>[0]>;

      if (rows.length > 0) {
        this.db
          .prepare(
            `UPDATE thread_messages
             SET status = 'in_flight', job_id = ?, updated_at = ?
             WHERE repo_full_name = ? AND issue_number = ? AND status IN ('pending', 'buffered')`,
          )
          .run(jobId, now, repoFullName, issueNumber);
      }

      this.db.exec("COMMIT");

      const requests: ThreadMessageRecord[] = [];
      const candidates: ThreadMessageRecord[] = [];
      for (const row of rows) {
        const mapped = this.mapThreadMessageRow({
          ...row,
          status: "in_flight",
          job_id: jobId,
          updated_at: now,
        });
        if (mapped.level === "candidate") {
          candidates.push(mapped);
        } else {
          requests.push(mapped);
        }
      }
      return { requests, candidates };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  finalizeThreadMessagesForJob(jobId: number, outcome: "consumed" | "requeue"): void {
    const now = new Date().toISOString();
    if (outcome === "consumed") {
      this.db
        .prepare(
          `UPDATE thread_messages
           SET status = 'consumed', updated_at = ?
           WHERE job_id = ? AND status = 'in_flight'`,
        )
        .run(now, jobId);
    } else {
      this.db
        .prepare(
          `UPDATE thread_messages
           SET status = CASE WHEN level = 'candidate' THEN 'buffered' ELSE 'pending' END,
               job_id = NULL,
               updated_at = ?
           WHERE job_id = ? AND status = 'in_flight'`,
        )
        .run(now, jobId);
    }
  }

  markThreadMessagesSteered(
    deliveryIds: readonly string[],
    jobId: number,
  ): ThreadMessageRecord[] {
    if (deliveryIds.length === 0) return [];
    const now = new Date().toISOString();
    const placeholders = deliveryIds.map(() => "?").join(", ");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          `SELECT id, delivery_id, repo_full_name, issue_number, installation_id, owner, repo,
                  is_pull_request, title, issue_body, actor, actor_id, user_prompt, raw_body,
                  level, via_trigger, trigger_item_type, trigger_comment_id, eyes_reaction_id,
                  review_comment_path, review_comment_line, review_comment_diff_hunk,
                  status, job_id, created_at, updated_at
           FROM thread_messages
           WHERE delivery_id IN (${placeholders})
           ORDER BY id ASC`,
        )
        .all(...deliveryIds) as Array<Parameters<ControlDb["mapThreadMessageRow"]>[0]>;

      this.db
        .prepare(
          `UPDATE thread_messages
           SET status = 'steered', job_id = ?, updated_at = ?
           WHERE delivery_id IN (${placeholders}) AND status IN ('pending', 'in_flight', 'buffered')`,
        )
        .run(jobId, now, ...deliveryIds);

      this.db.exec("COMMIT");
      return rows.map((row) =>
        this.mapThreadMessageRow({
          ...row,
          status: "steered",
          job_id: jobId,
          updated_at: now,
        }),
      );
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  consumeDeliveryId(deliveryId: string, jobId: number): void {
    this.db
      .prepare(
        `UPDATE thread_messages
         SET status = 'consumed', job_id = COALESCE(job_id, ?), updated_at = ?
         WHERE delivery_id = ? AND status IN ('pending', 'in_flight', 'buffered')`,
      )
      .run(jobId, new Date().toISOString(), deliveryId);
  }

  consumeBufferedCandidatesUpTo(
    repoFullName: string,
    issueNumber: number,
    maxMessageId: number,
    jobId: number,
  ): void {
    this.db
      .prepare(
        `UPDATE thread_messages
         SET status = 'consumed', job_id = ?, updated_at = ?
         WHERE repo_full_name = ? AND issue_number = ? AND level = 'candidate'
           AND status = 'buffered' AND id <= ?`,
      )
      .run(jobId, new Date().toISOString(), repoFullName, issueNumber, maxMessageId);
  }

  findQueuedMentionJobForIssue(
    repoFullName: string,
    issueNumber: number,
  ): JobRecord | undefined {
    if (issueNumber <= 0) return undefined;
    const row = this.db
      .prepare(
        `SELECT id, delivery_id, repo_full_name, status, phase, attempt, run_after,
                lease_expires_at, heartbeat_at, payload_json, error, published_sha,
                published_url, duration_ms, remote_session_id, callback_token_hash,
                dispatch_meta_json, created_at, updated_at
         FROM jobs
         WHERE repo_full_name = ? AND issue_number = ? AND status = 'queued'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(repoFullName, issueNumber) as Parameters<ControlDb["mapJobRow"]>[0] | undefined;
    return row ? this.mapJobRow(row) : undefined;
  }

  findRunningMentionJobForIssue(
    repoFullName: string,
    issueNumber: number,
  ): JobRecord | undefined {
    if (issueNumber <= 0) return undefined;
    const row = this.db
      .prepare(
        `SELECT id, delivery_id, repo_full_name, status, phase, attempt, run_after,
                lease_expires_at, heartbeat_at, payload_json, error, published_sha,
                published_url, duration_ms, remote_session_id, callback_token_hash,
                dispatch_meta_json, created_at, updated_at
         FROM jobs
         WHERE repo_full_name = ? AND issue_number = ? AND status = 'running'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(repoFullName, issueNumber) as Parameters<ControlDb["mapJobRow"]>[0] | undefined;
    return row ? this.mapJobRow(row) : undefined;
  }

  getNextQueuedRunAfterMs(): number | null {
    const row = this.db
      .prepare(
        `SELECT run_after FROM jobs
         WHERE status = 'queued' AND run_after IS NOT NULL
         ORDER BY run_after ASC
         LIMIT 1`,
      )
      .get() as { run_after?: string | null } | undefined;
    if (!row?.run_after) return null;
    const ms = Date.parse(row.run_after);
    return Number.isFinite(ms) ? ms : null;
  }

  upsertOrMergeMentionJob(
    payload: MentionJobPayload,
    options: { readonly debounceMs: number; readonly maxDebounceWaitMs?: number },
  ): { enqueued: boolean; merged: boolean; id: number; runAfter: string | null } {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const debounceMs = Math.max(0, options.debounceMs);
    const maxWaitMs = Math.max(
      debounceMs,
      options.maxDebounceWaitMs ?? Math.max(debounceMs * 4, 10_000),
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (payload.issueNumber > 0) {
        const existing = this.db
          .prepare(
            `SELECT id, created_at FROM jobs
             WHERE repo_full_name = ? AND issue_number = ? AND status = 'queued'
             ORDER BY id DESC
             LIMIT 1`,
          )
          .get(payload.repoFullName, payload.issueNumber) as
          | { id: number; created_at: string }
          | undefined;

        if (existing) {
          const createdMs = Date.parse(existing.created_at);
          const capMs = Number.isFinite(createdMs) ? createdMs + maxWaitMs : nowMs + debounceMs;
          const runAfter =
            debounceMs > 0
              ? new Date(Math.min(nowMs + debounceMs, capMs)).toISOString()
              : null;
          this.db
            .prepare("UPDATE jobs SET run_after = ?, updated_at = ? WHERE id = ?")
            .run(runAfter, now, existing.id);
          this.db.exec("COMMIT");
          return { enqueued: true, merged: true, id: existing.id, runAfter };
        }
      }

      const runAfter = debounceMs > 0 ? new Date(nowMs + debounceMs).toISOString() : null;
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO jobs (
             delivery_id, repo_full_name, issue_number, status, phase, attempt, run_after,
             payload_json, created_at, updated_at
           ) VALUES (?, ?, ?, 'queued', 'queued', 0, ?, ?, ?, ?)`,
        )
        .run(
          payload.deliveryId,
          payload.repoFullName,
          payload.issueNumber,
          runAfter,
          JSON.stringify(payload),
          now,
          now,
        );

      if (res.changes === 0) {
        const dup = this.db
          .prepare("SELECT id, run_after FROM jobs WHERE delivery_id = ? LIMIT 1")
          .get(payload.deliveryId) as { id: number; run_after: string | null } | undefined;
        this.db.exec("COMMIT");
        return {
          enqueued: false,
          merged: false,
          id: dup?.id ?? 0,
          runAfter: dup?.run_after ?? null,
        };
      }

      const id = Number(res.lastInsertRowid);
      this.db.exec("COMMIT");
      return { enqueued: true, merged: false, id, runAfter };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  enqueueJob(
    payload: JobPayload,
    options?: { readonly runAfter?: string | null },
  ): { enqueued: boolean; id?: number } {
    const now = new Date().toISOString();
    const issueNumber = payload.kind === "mention" ? payload.issueNumber : 0;
    const runAfter = options?.runAfter ?? null;
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs (
           delivery_id, repo_full_name, issue_number, status, phase, attempt, run_after,
           payload_json, created_at, updated_at
         ) VALUES (?, ?, ?, 'queued', 'queued', 0, ?, ?, ?, ?)`,
      )
      .run(
        payload.deliveryId,
        payload.repoFullName,
        issueNumber,
        runAfter,
        JSON.stringify(payload),
        now,
        now,
      );
    if (res.changes === 0) {
      return { enqueued: false };
    }
    return { enqueued: true, id: Number(res.lastInsertRowid) };
  }

  supersedeQueuedForIssue(
    repoFullName: string,
    issueNumber: number,
    keepDeliveryId: string,
  ): MentionJobPayload[] {
    if (issueNumber <= 0) return [];
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          `SELECT payload_json FROM jobs
           WHERE repo_full_name = ? AND issue_number = ? AND status = 'queued' AND delivery_id != ?`,
        )
        .all(repoFullName, issueNumber, keepDeliveryId) as Array<{ payload_json: string }>;

      this.db
        .prepare(
          `UPDATE jobs
           SET status = 'failed', phase = 'superseded', error = 'Superseded by newer request', updated_at = ?
           WHERE repo_full_name = ? AND issue_number = ? AND status = 'queued' AND delivery_id != ?`,
        )
        .run(now, repoFullName, issueNumber, keepDeliveryId);

      this.db.exec("COMMIT");
      const superseded: MentionJobPayload[] = [];
      for (const row of rows) {
        const parsed = parseJobPayload(row.payload_json);
        if (parsed.kind === "mention") {
          superseded.push(parsed);
        }
      }
      return superseded;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private mapJobRow(row: {
    id: number;
    delivery_id: string;
    repo_full_name: string;
    status: JobStatus;
    phase: JobPhase;
    attempt: number;
    run_after: string | null;
    lease_expires_at: string | null;
    heartbeat_at: string | null;
    payload_json: string;
    error: string | null;
    published_sha: string | null;
    published_url: string | null;
    duration_ms: number | null;
    remote_session_id: string | null;
    callback_token_hash: string | null;
    dispatch_meta_json: string | null;
    created_at: string;
    updated_at: string;
  }): JobRecord {
    let dispatchMeta: JobDispatchMeta | null = null;
    if (row.dispatch_meta_json) {
      try {
        dispatchMeta = JSON.parse(row.dispatch_meta_json) as JobDispatchMeta;
      } catch {
        dispatchMeta = null;
      }
    }
    return {
      id: row.id,
      deliveryId: row.delivery_id,
      repoFullName: row.repo_full_name,
      status: row.status,
      phase: row.phase,
      attempt: row.attempt,
      runAfter: row.run_after,
      leaseExpiresAt: row.lease_expires_at,
      heartbeatAt: row.heartbeat_at,
      payload: parseJobPayload(row.payload_json),
      error: row.error,
      publishedSha: row.published_sha,
      publishedUrl: row.published_url,
      durationMs: row.duration_ms,
      remoteSessionId: row.remote_session_id,
      callbackTokenHash: row.callback_token_hash,
      dispatchMeta,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  claimNextJob(leaseSeconds = 900): JobRecord | undefined {
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const leaseExpiresAt = new Date(nowDate.getTime() + leaseSeconds * 1000).toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE thread_messages
           SET status = 'consumed', updated_at = ?
           WHERE status = 'in_flight'
             AND job_id IN (
               SELECT id FROM jobs
               WHERE status = 'running' AND phase != 'dispatched'
                 AND lease_expires_at IS NOT NULL AND lease_expires_at < ? AND attempt >= ?
             )`,
        )
        .run(now, now, this.maxAttempts);

      this.db
        .prepare(
          `UPDATE jobs
           SET status = 'failed', phase = 'failed', lease_expires_at = NULL,
               error = 'crash_loop: lease expired after max attempts', updated_at = ?
           WHERE status = 'running' AND phase != 'dispatched'
             AND lease_expires_at IS NOT NULL AND lease_expires_at < ? AND attempt >= ?`,
        )
        .run(now, now, this.maxAttempts);

      const row = this.db
        .prepare(
          `SELECT id, delivery_id, repo_full_name, status, phase, attempt, run_after,
                  lease_expires_at, heartbeat_at, payload_json, error, published_sha,
                  published_url, duration_ms, remote_session_id, callback_token_hash,
                  dispatch_meta_json, created_at, updated_at
           FROM jobs j
           WHERE (
             (j.status = 'queued' AND (j.run_after IS NULL OR j.run_after <= ?))
             OR (
               j.status = 'running' AND j.phase != 'dispatched'
               AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at < ? AND j.attempt < ?
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM jobs r
             WHERE r.repo_full_name = j.repo_full_name
               AND r.id != j.id
               AND r.status = 'running'
               AND (
                 r.phase = 'dispatched'
                 OR r.lease_expires_at IS NULL
                 OR r.lease_expires_at >= ?
               )
           )
           ORDER BY j.id ASC
           LIMIT 1`,
        )
        .get(now, now, this.maxAttempts, now) as
        | Parameters<ControlDb["mapJobRow"]>[0]
        | undefined;

      if (!row) {
        this.db.exec("COMMIT");
        return undefined;
      }

      const nextAttempt = row.attempt + 1;
      const updated = this.db
        .prepare(
          `UPDATE jobs
           SET status = 'running', phase = 'sync', attempt = ?,
               lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextAttempt, leaseExpiresAt, now, now, row.id);

      // If reclaiming an expired running job, revert its in_flight messages so this attempt re-claims them.
      if (row.status === "running") {
        this.db
          .prepare(
            `UPDATE thread_messages
             SET status = CASE WHEN level = 'candidate' THEN 'buffered' ELSE 'pending' END,
                 job_id = NULL,
                 updated_at = ?
             WHERE job_id = ? AND status = 'in_flight'`,
          )
          .run(now, row.id);
      }

      this.db.exec("COMMIT");
      if (updated.changes === 0) return undefined;

      return this.mapJobRow({
        ...row,
        status: "running",
        phase: "sync",
        attempt: nextAttempt,
        lease_expires_at: leaseExpiresAt,
        heartbeat_at: now,
        updated_at: now,
      });
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  renewLease(jobId: number, leaseSeconds = 900): void {
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const leaseExpiresAt = new Date(nowDate.getTime() + leaseSeconds * 1000).toISOString();
    this.db
      .prepare(
        `UPDATE jobs
         SET lease_expires_at = ?, heartbeat_at = ?, updated_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(leaseExpiresAt, now, now, jobId);
  }

  updateJobPhase(jobId: number, phase: JobPhase): void {
    this.db
      .prepare("UPDATE jobs SET phase = ?, updated_at = ? WHERE id = ?")
      .run(phase, new Date().toISOString(), jobId);
  }

  markJobDispatched(
    jobId: number,
    input: {
      readonly remoteSessionId: string;
      readonly callbackTokenHash: string;
      readonly dispatchMeta: JobDispatchMeta;
      readonly leaseSeconds: number;
    },
  ): void {
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const leaseExpiresAt = new Date(nowDate.getTime() + input.leaseSeconds * 1000).toISOString();
    this.db
      .prepare(
        `UPDATE jobs
         SET phase = 'dispatched',
             remote_session_id = ?,
             callback_token_hash = ?,
             dispatch_meta_json = ?,
             lease_expires_at = ?,
             heartbeat_at = ?,
             updated_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(
        input.remoteSessionId,
        input.callbackTokenHash,
        JSON.stringify(input.dispatchMeta),
        leaseExpiresAt,
        now,
        now,
        jobId,
      );
  }

  updateJobDispatchMeta(jobId: number, dispatchMeta: JobDispatchMeta): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET dispatch_meta_json = ?, updated_at = ?
         WHERE id = ? AND status = 'running' AND phase = 'dispatched'`,
      )
      .run(JSON.stringify(dispatchMeta), new Date().toISOString(), jobId);
  }

  setJobRemoteSessionId(jobId: number, remoteSessionId: string): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET remote_session_id = ?, updated_at = ?
         WHERE id = ? AND status = 'running' AND phase = 'dispatched'`,
      )
      .run(remoteSessionId, new Date().toISOString(), jobId);
  }

  listDispatchedJobs(): JobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, delivery_id, repo_full_name, status, phase, attempt, run_after,
                lease_expires_at, heartbeat_at, payload_json, error, published_sha,
                published_url, duration_ms, remote_session_id, callback_token_hash,
                dispatch_meta_json, created_at, updated_at
         FROM jobs
         WHERE status = 'running' AND phase = 'dispatched'
         ORDER BY id ASC`,
      )
      .all() as Array<Parameters<ControlDb["mapJobRow"]>[0]>;
    return rows.map((r) => this.mapJobRow(r));
  }

  listClaimedThreadMessagesForJob(jobId: number): {
    requests: ThreadMessageRecord[];
    candidates: ThreadMessageRecord[];
  } {
    const rows = this.db
      .prepare(
        `SELECT id, delivery_id, repo_full_name, issue_number, installation_id, owner, repo,
                is_pull_request, title, issue_body, actor, actor_id, user_prompt, raw_body,
                level, via_trigger, trigger_item_type, trigger_comment_id, eyes_reaction_id,
                review_comment_path, review_comment_line, review_comment_diff_hunk,
                status, job_id, created_at, updated_at
         FROM thread_messages
         WHERE job_id = ? AND status = 'in_flight'
         ORDER BY id ASC`,
      )
      .all(jobId) as Array<Parameters<ControlDb["mapThreadMessageRow"]>[0]>;

    const requests: ThreadMessageRecord[] = [];
    const candidates: ThreadMessageRecord[] = [];
    for (const row of rows) {
      const mapped = this.mapThreadMessageRow(row);
      if (mapped.level === "candidate") {
        candidates.push(mapped);
      } else {
        requests.push(mapped);
      }
    }
    return { requests, candidates };
  }

  markJobInterrupted(jobId: number): void {
    const row = this.db
      .prepare("SELECT attempt FROM jobs WHERE id = ?")
      .get(jobId) as { attempt: number } | undefined;
    if (!row) return;

    const now = new Date().toISOString();
    if (row.attempt < this.maxAttempts) {
      this.db
        .prepare(
          `UPDATE thread_messages
           SET status = CASE WHEN level = 'candidate' THEN 'buffered' ELSE 'pending' END,
               job_id = NULL,
               updated_at = ?
           WHERE job_id = ? AND status = 'in_flight'`,
        )
        .run(now, jobId);
      this.db
        .prepare(
          `UPDATE jobs
           SET status = 'queued', phase = 'interrupted', lease_expires_at = NULL,
               remote_session_id = NULL, dispatch_meta_json = NULL, updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(now, jobId);
    } else {
      this.db
        .prepare(
          `UPDATE thread_messages
           SET status = 'consumed', updated_at = ?
           WHERE job_id = ? AND status = 'in_flight'`,
        )
        .run(now, jobId);
      this.db
        .prepare(
          `UPDATE jobs
           SET status = 'failed', phase = 'failed', lease_expires_at = NULL,
               remote_session_id = NULL, dispatch_meta_json = NULL,
               error = 'crash_loop: interrupted after max attempts', updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(now, jobId);
    }
  }

  completeJob(
    jobId: number,
    meta?: { publishedSha?: string; publishedUrl?: string; durationMs?: number },
  ): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'done', phase = 'done', lease_expires_at = NULL, error = NULL,
             remote_session_id = NULL, dispatch_meta_json = NULL,
             published_sha = COALESCE(?, published_sha),
             published_url = COALESCE(?, published_url),
             duration_ms = COALESCE(?, duration_ms),
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        meta?.publishedSha ?? null,
        meta?.publishedUrl ?? null,
        meta?.durationMs ?? null,
        new Date().toISOString(),
        jobId,
      );
  }

  failJob(jobId: number, error: string, durationMs?: number): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'failed', phase = 'failed', lease_expires_at = NULL,
             remote_session_id = NULL, dispatch_meta_json = NULL,
             error = ?, duration_ms = COALESCE(?, duration_ms), updated_at = ?
         WHERE id = ?`,
      )
      .run(error, durationMs ?? null, new Date().toISOString(), jobId);
  }

  getJob(jobId: number): JobRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, delivery_id, repo_full_name, status, phase, attempt, run_after,
                lease_expires_at, heartbeat_at, payload_json, error, published_sha,
                published_url, duration_ms, remote_session_id, callback_token_hash,
                dispatch_meta_json, created_at, updated_at
         FROM jobs WHERE id = ?`,
      )
      .get(jobId) as Parameters<ControlDb["mapJobRow"]>[0] | undefined;

    return row ? this.mapJobRow(row) : undefined;
  }

  getThread(repoFullName: string, issueNumber: number): ThreadRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT repo_full_name, issue_number, session_revision, session_bytes,
                work_branch, last_published_url, updated_at
         FROM threads WHERE repo_full_name = ? AND issue_number = ?`,
      )
      .get(repoFullName, issueNumber) as
      | {
          repo_full_name: string;
          issue_number: number;
          session_revision: number;
          session_bytes: number;
          work_branch: string | null;
          last_published_url: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) return undefined;
    return {
      repoFullName: row.repo_full_name,
      issueNumber: row.issue_number,
      sessionRevision: row.session_revision,
      sessionBytes: row.session_bytes,
      workBranch: row.work_branch,
      lastPublishedUrl: row.last_published_url,
      updatedAt: row.updated_at,
    };
  }

  upsertThread(record: {
    readonly repoFullName: string;
    readonly issueNumber: number;
    readonly sessionRevision?: number;
    readonly sessionBytes?: number;
    readonly workBranch?: string | null;
    readonly lastPublishedUrl?: string | null;
  }): ThreadRecord {
    const updatedAt = new Date().toISOString();
    const existing = this.getThread(record.repoFullName, record.issueNumber);
    const sessionRevision = record.sessionRevision ?? existing?.sessionRevision ?? 0;
    const sessionBytes = record.sessionBytes ?? existing?.sessionBytes ?? 0;
    const workBranch =
      record.workBranch !== undefined ? record.workBranch : (existing?.workBranch ?? null);
    const lastPublishedUrl =
      record.lastPublishedUrl !== undefined
        ? record.lastPublishedUrl
        : (existing?.lastPublishedUrl ?? null);

    this.db
      .prepare(
        `INSERT INTO threads (
           repo_full_name, issue_number, session_revision, session_bytes,
           work_branch, last_published_url, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo_full_name, issue_number) DO UPDATE SET
           session_revision = excluded.session_revision,
           session_bytes = excluded.session_bytes,
           work_branch = excluded.work_branch,
           last_published_url = excluded.last_published_url,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.repoFullName,
        record.issueNumber,
        sessionRevision,
        sessionBytes,
        workBranch,
        lastPublishedUrl,
        updatedAt,
      );

    return {
      repoFullName: record.repoFullName,
      issueNumber: record.issueNumber,
      sessionRevision,
      sessionBytes,
      workBranch,
      lastPublishedUrl,
      updatedAt,
    };
  }

  getMagpiePolicy(repoFullName: string): MagpiePolicyRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT repo_full_name, enabled, model_override, allowed_skills_json,
                instructions_active, version, updated_by, updated_at
         FROM magpie_policies WHERE repo_full_name = ?`,
      )
      .get(repoFullName) as MagpiePolicyRow | undefined;
    return row ? rowToMagpiePolicy(row) : undefined;
  }

  listMagpiePolicies(): MagpiePolicyRecord[] {
    const rows = this.db
      .prepare(
        `SELECT repo_full_name, enabled, model_override, allowed_skills_json,
                instructions_active, version, updated_by, updated_at
         FROM magpie_policies ORDER BY repo_full_name ASC`,
      )
      .all() as unknown as MagpiePolicyRow[];
    return rows.map(rowToMagpiePolicy);
  }

  /**
   * Create or replace a repository policy, bumping its version and appending an audit entry.
   * The caller is responsible for validating field values before persisting them.
   */
  upsertMagpiePolicy(record: {
    readonly repoFullName: string;
    readonly enabled: boolean;
    readonly modelOverride: string | null;
    readonly allowedSkills: readonly string[] | null;
    readonly instructionsActive: string | null;
    readonly updatedBy: string;
  }): MagpiePolicyRecord {
    const updatedAt = new Date().toISOString();
    const previous = this.getMagpiePolicy(record.repoFullName);
    const version = (previous?.version ?? 0) + 1;
    const allowedSkillsJson =
      record.allowedSkills === null ? null : JSON.stringify([...record.allowedSkills]);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO magpie_policies (
             repo_full_name, enabled, model_override, allowed_skills_json,
             instructions_active, version, updated_by, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_full_name) DO UPDATE SET
             enabled = excluded.enabled,
             model_override = excluded.model_override,
             allowed_skills_json = excluded.allowed_skills_json,
             instructions_active = excluded.instructions_active,
             version = excluded.version,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.repoFullName,
          record.enabled ? 1 : 0,
          record.modelOverride,
          allowedSkillsJson,
          record.instructionsActive,
          version,
          record.updatedBy,
          updatedAt,
        );

      const after: MagpiePolicyRecord = {
        repoFullName: record.repoFullName,
        enabled: record.enabled,
        modelOverride: record.modelOverride,
        allowedSkills: record.allowedSkills,
        instructionsActive: record.instructionsActive,
        version,
        updatedBy: record.updatedBy,
        updatedAt,
      };

      this.db
        .prepare(
          `INSERT INTO magpie_policy_audit (
             repo_full_name, version, actor, before_json, after_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.repoFullName,
          version,
          record.updatedBy,
          previous ? JSON.stringify(previous) : null,
          JSON.stringify(after),
          updatedAt,
        );

      this.db.exec("COMMIT");
      return after;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listMagpiePolicyAudit(repoFullName: string, limit = 20): MagpiePolicyAuditRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, repo_full_name, version, actor, before_json, after_json, created_at
         FROM magpie_policy_audit
         WHERE repo_full_name = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(repoFullName, Math.max(1, limit)) as Array<{
      id: number;
      repo_full_name: string;
      version: number;
      actor: string;
      before_json: string | null;
      after_json: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      repoFullName: row.repo_full_name,
      version: row.version,
      actor: row.actor,
      before: row.before_json ? (JSON.parse(row.before_json) as MagpiePolicyRecord) : null,
      after: JSON.parse(row.after_json) as MagpiePolicyRecord,
      createdAt: row.created_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
