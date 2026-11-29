// The live `HeartbeatStore` binding (D-P0.08-1; 342_R7REDIS.1 / ADR-139): run heartbeats in the Postgres
// `run_heartbeats` table (migration 0066), one row per running run. The task beats every 20 s through the
// api's internal route (an upsert); terminal paths and the reaper delete the row; the `run.reap` cron reads
// the rows whose `beat_at` is older than the stale threshold (§12.4). `requestCancel` flips the
// `cancelRequested` flag the next heartbeat read returns (Stop reaches the task).
//
// Each operation is ONE statement, so the Redis read-modify-write races are gone: a beat keeps a pending
// cancel inside the upsert itself, and a cancel is a single UPDATE (no get-then-set window in which a
// concurrent beat could erase it). There is no TTL: a row lives until something clears it, so a reaper
// outage longer than the old 15-minute key TTL no longer drops an orphan silently (ADR-139).
//
// System tier: the api and the worker bind this to their SYSTEM pools — the user-serving role holds no
// grant on the table. `beat_at` is the writer's application clock, the clock the reaper's cutoff uses.

import type { HeartbeatRecord, HeartbeatStore, SqlClient } from "@rhema/orchestrator";

interface HeartbeatRow {
  run_id: string;
  workspace_id: string;
  attempt: number;
  beat_at: Date | string;
  cancel_requested: boolean;
}

function toRecord(row: HeartbeatRow): HeartbeatRecord {
  return {
    runId: row.run_id,
    workspaceId: row.workspace_id,
    attempt: Number(row.attempt),
    at: row.beat_at instanceof Date ? row.beat_at : new Date(row.beat_at),
    cancelRequested: Boolean(row.cancel_requested),
  };
}

const COLUMNS = "run_id, workspace_id, attempt, beat_at, cancel_requested";

export class PgHeartbeatStore implements HeartbeatStore {
  constructor(private readonly db: SqlClient) {}

  async beat(rec: Omit<HeartbeatRecord, "cancelRequested"> & { cancelRequested?: boolean }): Promise<void> {
    // `$5` null ⇒ keep whatever cancel is pending (the task's beat must not clear a Stop it has not seen).
    await this.db.query(
      `insert into run_heartbeats (run_id, workspace_id, attempt, beat_at, cancel_requested)
       values ($1, $2, $3, $4, coalesce($5::boolean, false))
       on conflict (run_id) do update
          set workspace_id = excluded.workspace_id,
              attempt = excluded.attempt,
              beat_at = excluded.beat_at,
              cancel_requested = coalesce($5::boolean, run_heartbeats.cancel_requested)`,
      [rec.runId, rec.workspaceId, rec.attempt, rec.at, rec.cancelRequested ?? null],
    );
  }

  async get(runId: string): Promise<HeartbeatRecord | null> {
    const res = await this.db.query(`select ${COLUMNS} from run_heartbeats where run_id = $1`, [runId]);
    const row = res.rows[0] as HeartbeatRow | undefined;
    return row ? toRecord(row) : null;
  }

  async requestCancel(runId: string): Promise<void> {
    // No row ⇒ no live heartbeat ⇒ nothing to flag (a queued/terminal run cancels via the DB path).
    await this.db.query("update run_heartbeats set cancel_requested = true where run_id = $1", [runId]);
  }

  async clear(runId: string): Promise<void> {
    await this.db.query("delete from run_heartbeats where run_id = $1", [runId]);
  }

  async listStale(now: Date, staleMs: number): Promise<HeartbeatRecord[]> {
    const cutoff = new Date(now.getTime() - staleMs);
    const res = await this.db.query(
      `select ${COLUMNS} from run_heartbeats where beat_at < $1 order by beat_at`,
      [cutoff],
    );
    return (res.rows as HeartbeatRow[]).map(toRecord);
  }
}
