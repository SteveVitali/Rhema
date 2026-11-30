import { bigint, boolean, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

// Indexes live in the SQL (the authoritative DDL), as for every other table in this barrel.

// The live-coordination stores (migration 0066; 342_R7REDIS.1; ADR-139) — the three Postgres homes of
// what Memorystore Redis used to hold. Tiny and volatile by construction; none carries user content.

// The reaper's liveness signal: one row per running run, upserted by the api's internal heartbeat
// route, read by `run.reap` (stale = `beat_at` older than 3 min), deleted by the terminal paths and
// the reaper. System tier (system pools only — no user-role grant); NOT under RLS.
export const runHeartbeats = pgTable("run_heartbeats", {
  runId: text("run_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  attempt: integer("attempt").notNull(),
  beatAt: timestamp("beat_at", { withTimezone: true }).notNull(),
  cancelRequested: boolean("cancel_requested").notNull().default(false),
});

// The shared throttle counters (signup / magic-link / oauth / test-identity): one anchored fixed
// window per pre-hashed key, counted by one atomic upsert. Swept daily by the worker.
export const rateLimitBuckets = pgTable("rate_limit_buckets", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// The presign→preview-ready first-seen clock (`import_preview_p95_s`): first sight wins for 15 min.
export const importPreviewStamps = pgTable("import_preview_stamps", {
  quarantineKey: text("quarantine_key").primaryKey(),
  firstSeenMs: bigint("first_seen_ms", { mode: "number" }).notNull(),
});
