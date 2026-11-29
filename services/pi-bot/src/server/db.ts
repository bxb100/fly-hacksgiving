import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface RepoSpriteRecord {
  readonly repoFullName: string;
  readonly spriteName: string;
  readonly baseCheckpointId: string;
  readonly repoRev: string;
  readonly magpieLibraryEtag: string;
  readonly runnerHash: string;
  readonly defaultBranch: string;
  readonly updatedAt: string;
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
  | "running"
  | "publishing"
  | "interrupted"
  | "superseded"
  | "done"
  | "failed";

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
  readonly userPrompt: string;
  readonly triggerItemType: "issue" | "issue_comment" | "pr_review_comment";
  readonly triggerCommentId?: number;
  readonly eyesReactionId?: number;
  readonly reviewCommentPath?: string;
  readonly reviewCommentLine?: number;
  readonly reviewCommentDiffHunk?: string;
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
  readonly leaseExpiresAt: string | null;
  readonly heartbeatAt: string | null;
  readonly payload: JobPayload;
  readonly error: string | null;
  readonly publishedSha: string | null;
  readonly publishedUrl: string | null;
  readonly durationMs: number | null;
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
        lease_expires_at TEXT,
        heartbeat_at TEXT,
        payload_json TEXT NOT NULL,
        error TEXT,
        published_sha TEXT,
        published_url TEXT,
        duration_ms INTEGER,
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
    `);

    this.migrateRepoSpritesColumns();
    this.ensureColumn("jobs", "issue_number", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("jobs", "phase", "TEXT NOT NULL DEFAULT 'queued'");
    this.ensureColumn("jobs", "attempt", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("jobs", "lease_expires_at", "TEXT");
    this.ensureColumn("jobs", "heartbeat_at", "TEXT");
    this.ensureColumn("jobs", "published_sha", "TEXT");
    this.ensureColumn("jobs", "published_url", "TEXT");
    this.ensureColumn("jobs", "duration_ms", "INTEGER");

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'failed', phase = 'failed', lease_expires_at = NULL,
             error = 'crash_loop: exceeded max attempts', updated_at = ?
         WHERE status = 'running' AND attempt >= ?`,
      )
      .run(now, this.maxAttempts);

    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'queued', phase = 'interrupted', lease_expires_at = NULL, updated_at = ?
         WHERE status = 'running' AND attempt < ?`,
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
                magpie_library_etag, runner_hash, default_branch, updated_at
         FROM repo_sprites WHERE repo_full_name = ?`,
      )
      .get(repoFullName) as
      | {
          repo_full_name: string;
          sprite_name: string;
          base_checkpoint_id: string;
          repo_rev: string;
          magpie_library_etag: string;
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
      runnerHash: row.runner_hash,
      defaultBranch: row.default_branch,
      updatedAt: row.updated_at,
    };
  }

  upsertRepoSprite(record: Omit<RepoSpriteRecord, "updatedAt">): RepoSpriteRecord {
    const updatedAt = new Date().toISOString();
    const cols = this.db.prepare("PRAGMA table_info(repo_sprites)").all() as Array<{
      name: string;
    }>;
    const hasLegacyBaseSha = cols.some((c) => c.name === "base_sha");

    if (hasLegacyBaseSha) {
      this.db
        .prepare(
          `INSERT INTO repo_sprites (
             repo_full_name, sprite_name, base_checkpoint_id, repo_rev, base_sha,
             magpie_library_etag, runner_hash, default_branch, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_full_name) DO UPDATE SET
             sprite_name = excluded.sprite_name,
             base_checkpoint_id = excluded.base_checkpoint_id,
             repo_rev = excluded.repo_rev,
             base_sha = excluded.base_sha,
             magpie_library_etag = excluded.magpie_library_etag,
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
          record.runnerHash,
          record.defaultBranch,
          updatedAt,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO repo_sprites (
             repo_full_name, sprite_name, base_checkpoint_id, repo_rev,
             magpie_library_etag, runner_hash, default_branch, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(repo_full_name) DO UPDATE SET
             sprite_name = excluded.sprite_name,
             base_checkpoint_id = excluded.base_checkpoint_id,
             repo_rev = excluded.repo_rev,
             magpie_library_etag = excluded.magpie_library_etag,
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
          record.runnerHash,
          record.defaultBranch,
          updatedAt,
        );
    }
    return { ...record, updatedAt };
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

  enqueueJob(payload: JobPayload): { enqueued: boolean; id?: number } {
    const now = new Date().toISOString();
    const issueNumber = payload.kind === "mention" ? payload.issueNumber : 0;
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs (
           delivery_id, repo_full_name, issue_number, status, phase, attempt,
           payload_json, created_at, updated_at
         ) VALUES (?, ?, ?, 'queued', 'queued', 0, ?, ?, ?)`,
      )
      .run(
        payload.deliveryId,
        payload.repoFullName,
        issueNumber,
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

  claimNextJob(leaseSeconds = 900): JobRecord | undefined {
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const leaseExpiresAt = new Date(nowDate.getTime() + leaseSeconds * 1000).toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE jobs
           SET status = 'failed', phase = 'failed', lease_expires_at = NULL,
               error = 'crash_loop: lease expired after max attempts', updated_at = ?
           WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ? AND attempt >= ?`,
        )
        .run(now, now, this.maxAttempts);

      const row = this.db
        .prepare(
          `SELECT id, delivery_id, repo_full_name, status, phase, attempt, lease_expires_at,
                  heartbeat_at, payload_json, error, published_sha, published_url,
                  duration_ms, created_at, updated_at
           FROM jobs j
           WHERE (
             j.status = 'queued'
             OR (j.status = 'running' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at < ? AND j.attempt < ?)
           )
           AND NOT EXISTS (
             SELECT 1 FROM jobs r
             WHERE r.repo_full_name = j.repo_full_name
               AND r.id != j.id
               AND r.status = 'running'
               AND (r.lease_expires_at IS NULL OR r.lease_expires_at >= ?)
           )
           ORDER BY j.id ASC
           LIMIT 1`,
        )
        .get(now, this.maxAttempts, now) as
        | {
            id: number;
            delivery_id: string;
            repo_full_name: string;
            status: JobStatus;
            phase: JobPhase;
            attempt: number;
            lease_expires_at: string | null;
            heartbeat_at: string | null;
            payload_json: string;
            error: string | null;
            published_sha: string | null;
            published_url: string | null;
            duration_ms: number | null;
            created_at: string;
            updated_at: string;
          }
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

      this.db.exec("COMMIT");
      if (updated.changes === 0) return undefined;

      return {
        id: row.id,
        deliveryId: row.delivery_id,
        repoFullName: row.repo_full_name,
        status: "running",
        phase: "sync",
        attempt: nextAttempt,
        leaseExpiresAt,
        heartbeatAt: now,
        payload: parseJobPayload(row.payload_json),
        error: row.error,
        publishedSha: row.published_sha,
        publishedUrl: row.published_url,
        durationMs: row.duration_ms,
        createdAt: row.created_at,
        updatedAt: now,
      };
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

  markJobInterrupted(jobId: number): void {
    const row = this.db
      .prepare("SELECT attempt FROM jobs WHERE id = ?")
      .get(jobId) as { attempt: number } | undefined;
    if (!row) return;

    const now = new Date().toISOString();
    if (row.attempt < this.maxAttempts) {
      this.db
        .prepare(
          `UPDATE jobs
           SET status = 'queued', phase = 'interrupted', lease_expires_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(now, jobId);
    } else {
      this.db
        .prepare(
          `UPDATE jobs
           SET status = 'failed', phase = 'failed', lease_expires_at = NULL,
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
             error = ?, duration_ms = COALESCE(?, duration_ms), updated_at = ?
         WHERE id = ?`,
      )
      .run(error, durationMs ?? null, new Date().toISOString(), jobId);
  }

  getJob(jobId: number): JobRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, delivery_id, repo_full_name, status, phase, attempt, lease_expires_at,
                heartbeat_at, payload_json, error, published_sha, published_url,
                duration_ms, created_at, updated_at
         FROM jobs WHERE id = ?`,
      )
      .get(jobId) as
      | {
          id: number;
          delivery_id: string;
          repo_full_name: string;
          status: JobStatus;
          phase: JobPhase;
          attempt: number;
          lease_expires_at: string | null;
          heartbeat_at: string | null;
          payload_json: string;
          error: string | null;
          published_sha: string | null;
          published_url: string | null;
          duration_ms: number | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return undefined;
    return {
      id: row.id,
      deliveryId: row.delivery_id,
      repoFullName: row.repo_full_name,
      status: row.status,
      phase: row.phase,
      attempt: row.attempt,
      leaseExpiresAt: row.lease_expires_at,
      heartbeatAt: row.heartbeat_at,
      payload: parseJobPayload(row.payload_json),
      error: row.error,
      publishedSha: row.published_sha,
      publishedUrl: row.published_url,
      durationMs: row.duration_ms,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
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

  close(): void {
    this.db.close();
  }
}
