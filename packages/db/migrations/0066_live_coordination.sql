-- 0066_live_coordination.sql — the Memorystore Redis consumers move onto Postgres (342_R7REDIS.1;
-- ADR-139; D-COST.1-3 (d), operator ruling 2026-11-29).
--
-- Redis held four small, volatile signals (7-day measurement: 0.4% of 1 GiB, 12–51 keys,
-- ~0.07 commands/s). Three of them get a table here; the fourth (the run-event wakeup) moves to
-- LISTEN/NOTIFY and needs no schema. Every table is tiny by construction and carries no user
-- content. All three are additive; the old code never reads them.

-- (1) run_heartbeats — the reaper's liveness signal (was `hb:<runId>` + the `hb:index` set).
--
-- One row per running run. The api's internal heartbeat route upserts it every 20 s (the
-- pending cancel survives the upsert); terminal paths and the reaper delete it; `run.reap`
-- reads the rows older than the 3-minute stale threshold through `run_heartbeats_beat_at`.
-- `beat_at` is the writer's application clock — the same clock the reaper's cutoff uses,
-- exactly as the Redis value stored it. Unlike the Redis key there is no TTL: a row stays until
-- something clears it, so a reaper outage longer than the old 15-minute TTL can no longer drop
-- an orphan on the floor. No FK to `runs`: the liveness path must not take row locks on `runs`
-- (the reaper holds `for update` on it), and an orphaned row heals itself — the reaper finds no
-- run, skips it and clears it.
--
-- System tier, like `pause_signals` (0041): written by the api's internal route and read by the
-- worker's reaper, both on their SYSTEM pools; never served on a tenant route. The user-serving
-- role gets no grant at all (the rls-catalog census pins it `-`).
create table run_heartbeats (
  run_id text primary key,
  workspace_id text not null,                -- the reaper opens the run's own tenant tx with it (NOT an RLS key)
  attempt integer not null,
  beat_at timestamptz not null,
  cancel_requested boolean not null default false
);
create index run_heartbeats_beat_at on run_heartbeats (beat_at);

-- (2) rate_limit_buckets — the shared signup / magic-link / oauth / test-identity throttle
-- counters (was `rl:*` INCR + PEXPIRE). One anchored fixed window per key, counted by a single
-- `insert … on conflict do update` (atomic under concurrency, one round trip). `key` arrives
-- already hashed — `<prefix>:<ip|em>:<sha256 prefix>` — so the table never holds a raw IP or
-- email (invariant #10). Expired rows are reused in place by the upsert and swept daily by the
-- worker's `run_events.retention` cron (system pool), so the user role needs no DELETE.
-- Pre-auth account-tier like `invites`: the api counts on its raw user-serving pool.
create table rate_limit_buckets (
  key text primary key,
  count integer not null,
  expires_at timestamptz not null
);
create index rate_limit_buckets_expires_at on rate_limit_buckets (expires_at);
grant select, insert, update on rate_limit_buckets to rhema_app;

-- (3) import_preview_stamps — the presign→preview-ready first-seen clock for
-- `import_preview_p95_s` (was `SET rhema:ipr:<key> <ms> NX EX 900`). First sight wins; a stamp
-- older than 15 minutes is replaced; the ready sample deletes it. `first_seen_ms` is the api's
-- epoch-ms clock, stored as an integer so the sample math round-trips exactly. The quarantine key
-- is an opaque object key, not a tenant row. Expired stamps are swept by the same daily cron.
create table import_preview_stamps (
  quarantine_key text primary key,
  first_seen_ms bigint not null
);
create index import_preview_stamps_first_seen_ms on import_preview_stamps (first_seen_ms);
grant select, insert, update, delete on import_preview_stamps to rhema_app;
