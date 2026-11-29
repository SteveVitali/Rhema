// Run-event maintenance jobs (§12.5): the two cron consumers that keep the event store healthy. Thin handlers
// over @rhema/orchestrator's pure DB functions; the live pg-boss registration + a SYSTEM db connection are
// wired at deploy. Both are SYSTEM-scoped (not tenant-scoped): retention sweeps `run_events_internal` across
// all runs (that table is deliberately not under RLS); partition maintenance is DDL on the `run_events` parent.

import { RETENTION_SCHEDULE } from "@rhema/infra";
import {
  deleteExpiredInternalEvents,
  ensureRunEventsPartition,
  eventDay,
  nextDay,
  type SqlClient,
  type Clock,
} from "@rhema/orchestrator";

/** The run-event maintenance queue names (registered in WORKER_QUEUES; handlers below). */
export const RUN_EVENT_JOBS = {
  /** daily: delete internal-visibility rows older than 30 days (user rows survive for the project's lifetime). */
  retention: "run_events.retention",
  /** daily: pre-create the upcoming daily `run_events` partitions so appends land in a named partition. */
  partition: "run_events.partition",
} as const;
export type RunEventJobName = (typeof RUN_EVENT_JOBS)[keyof typeof RUN_EVENT_JOBS];

// BL-123 — the §13.3 retention classes' DB-side enforcers beyond the event store. The dead GCS
// `<class>/` lifecycle rules never covered any of these stores (dropped in infra/pulumi/data.ts).
export const RETENTION_JOBS = {
  /** daily: the `audit` class's declared 90-day expiry on `admin_actions` (RETENTION_SCHEDULE). */
  adminActions: "admin_actions.retention",
} as const;

/** A system db connection + clock (no tenant scope — these jobs act across all runs). */
export interface RunEventsJobDeps {
  readonly db: SqlClient;
  readonly clock: Clock;
}

/**
 * `run_events.retention` — delete internal-visibility rows older than the 30-day window. User rows are in a
 * separate, partitioned table and are untouched (project-lifetime retention). Returns the rows deleted.
 */
export async function handleRunEventsRetention(
  deps: RunEventsJobDeps,
  opts: { retentionDays?: number } = {},
): Promise<{
  deleted: number;
  sloSamplesDeleted?: number;
  rateLimitBucketsDeleted?: number;
  importPreviewStampsDeleted?: number;
}> {
  const deleted = await deleteExpiredInternalEvents(deps.db, deps.clock.now(), opts.retentionDays);
  // STB.2 / D-P1.22-1 — `slo_samples` (0042) expires at 7 days (the probes read 10-minute windows).
  // A deploy before 0042 has no table — the delete just fails and is dropped.
  const slo = await deps.db
    .query(`delete from slo_samples where at < now() - interval '7 days'`, [])
    .then((r) => ({ rows: r.rows }))
    .catch(() => ({ rows: [] as unknown[] }));
  // 342_R7REDIS.1 (ADR-139) — the ex-Redis coordination rows have no TTL of their own: sweep the throttle
  // buckets whose window ended over an hour ago (DB clock — the clock the upsert judges expiry by) and the
  // import first-seen stamps a ready sample never released (their 15-min window, plus margin; the api's
  // epoch-ms clock wrote them). Best-effort like the slo_samples leg: a failure is dropped, retried tomorrow.
  const rateLimitBucketsDeleted = await deps.db
    .query(`delete from rate_limit_buckets where expires_at < now() - interval '1 hour'`, [])
    .then(affected)
    .catch(() => 0);
  const importPreviewStampsDeleted = await deps.db
    .query(`delete from import_preview_stamps where first_seen_ms < $1`, [
      deps.clock.now().getTime() - IMPORT_STAMP_SWEEP_AGE_MS,
    ])
    .then(affected)
    .catch(() => 0);
  return { deleted, sloSamplesDeleted: slo.rows.length, rateLimitBucketsDeleted, importPreviewStampsDeleted };
}

/** An import first-seen stamp older than this is dead (its 15-min window ended long ago). */
const IMPORT_STAMP_SWEEP_AGE_MS = 60 * 60 * 1000;

/** node-postgres exposes rowCount; PGlite exposes affectedRows — read whichever is present. */
function affected(res: unknown): number {
  const r = res as { rowCount?: number | null; affectedRows?: number };
  return r.rowCount ?? r.affectedRows ?? 0;
}

/**
 * `admin_actions.retention` (BL-123) — the `audit` class's enforcer: delete `admin_actions` rows
 * older than RETENTION_SCHEDULE.audit.days (90). The table is the operator-CLI audit trail
 * (house-credit grants/voids, suspends, wtp records); it is account-level, not under RLS, so the
 * sweep is SYSTEM-scoped like the event retention above. Rows a legal hold must keep live
 * out-of-band of this table (the schedule, not the job, owns the horizon).
 */
export async function handleAdminActionsRetention(
  deps: RunEventsJobDeps,
): Promise<{ deleted: number }> {
  const days = RETENTION_SCHEDULE.audit.days ?? 90;
  const cutoff = new Date(deps.clock.now().getTime() - days * 24 * 60 * 60 * 1000);
  const res = await deps.db.query("delete from admin_actions where at < $1", [cutoff]);
  // node-postgres exposes rowCount; PGlite exposes affectedRows — read whichever is present.
  const r = res as unknown as { rowCount?: number; affectedRows?: number };
  return { deleted: r.rowCount ?? r.affectedRows ?? 0 };
}

/**
 * `run_events.partition` — ensure today's and the next `daysAhead` daily `run_events` partitions exist, so an
 * append lands in a named daily partition rather than the DEFAULT safety-net partition. Idempotent. Returns the
 * partition names ensured.
 */
export async function handleRunEventsPartition(
  deps: RunEventsJobDeps,
  opts: { daysAhead?: number } = {},
): Promise<{ ensured: string[] }> {
  const daysAhead = opts.daysAhead ?? 1; // today + tomorrow by default
  const ensured: string[] = [];
  let day = eventDay(deps.clock.now());
  for (let i = 0; i <= daysAhead; i++) {
    ensured.push(await ensureRunEventsPartition(deps.db, day));
    day = nextDay(day);
  }
  return { ensured };
}
