// The live shared `ThrottleStore` (SEC.2 / ADR-039; 342_R7REDIS.1 / ADR-139): the signup, magic-link,
// OAuth sign-in and test-identity throttles count in the Postgres `rate_limit_buckets` table (migration
// 0066) instead of Memorystore Redis. One bucket per pre-hashed key across every api instance.
//
// `incrWithTtl` is ONE `insert … on conflict do update` — the statement Postgres guarantees resolves to
// exactly one insert-or-update per call even under concurrency (the conflicting row is locked and the
// update re-evaluated against its latest version), so N concurrent hits on one key return exactly the
// counts 1..N, the same atomicity the Redis INCR+PEXPIRE Lua gave. The window is anchored at the first hit
// after expiry and judged by the DATABASE clock (one clock for every instance, as Redis's was): an expired
// row restarts at 1 with a fresh window, so stale rows are reused in place and never need a request-path
// DELETE (the worker's daily `run_events.retention` sweep removes the leftovers).
//
// Failures throw; `createFallbackIpEmailThrottle` (ADR-039) owns the per-instance degraded posture.

import type { ThrottleStore } from "@rhema/contracts";
import type { SqlClient } from "@rhema/orchestrator";

const INCR_WINDOW_SQL = `
  insert into rate_limit_buckets as b (key, count, expires_at)
  values ($1, 1, now() + $2::bigint * interval '1 millisecond')
  on conflict (key) do update
     set count = case when b.expires_at <= now() then 1 else b.count + 1 end,
         expires_at = case when b.expires_at <= now() then excluded.expires_at else b.expires_at end
  returning count,
            greatest(0, ceil(extract(epoch from (expires_at - now())) * 1000))::bigint as ttl_ms`;

export function createPgThrottleStore(db: SqlClient): ThrottleStore {
  return {
    async incrWithTtl(key, windowMs) {
      const res = await db.query(INCR_WINDOW_SQL, [key, Math.max(1, Math.round(windowMs))]);
      const row = res.rows[0] as { count: number | string; ttl_ms: number | string } | undefined;
      if (!row) throw new Error("rate_limit_buckets upsert returned no row");
      return { count: Number(row.count), ttlMs: Number(row.ttl_ms) };
    },
  };
}

