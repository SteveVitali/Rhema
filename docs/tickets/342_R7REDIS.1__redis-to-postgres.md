# 342_R7REDIS.1 — retire Memorystore Redis: move its four consumers onto Postgres

**Status:** in flight
**Class:** run-time insert — operator-approved cost change (GCP cost-audit item #8)
**Base:** `origin/main` (`2b189360`)
**Branch:** `stevenvitali/cost-redis-to-postgres`
- **Run:** `implement-spec spec=docs/tickets/342_R7REDIS.1__redis-to-postgres.md`
- **Authority:** operator, 2026-11-29, AskUserQuestion in the GCP cost-audit session
  ("#8 Rhema Redis → Postgres"; done as its own spec-driven PR, ready for review). This is
  the per-lever ruling `D-COST.1-3` (d) was parked on (the no-fallback design is this ticket).
- **Gate status:** none (ruled above)
- **Live stage:** operator-run rollout after merge (migrate Job → worker-first `pulumi up` →
  full `pulumi up` → the post-apply checks below). This run makes no cloud call.
- **Production mutations:** none in this run. The `pulumi up` that deletes the instance is the
  operator's act (`D-R7REDIS.1-1`).
- **Decision record:** ADR-139.

## Goal

`rhema-prod-redis` (Memorystore BASIC M1, 1 GiB, ~$35.77/mo) is the second-largest fixed line.
Measured over 7 days (2026-11-29 audit): 0.4% memory, 12–51 keys, ~0.07 commands/s. Postgres
(Cloud SQL `db-g1-small`, ~15% CPU, ≤ ~37 connections) already carries the job queue. Move the
four consumers `docs/ops/redis-degradation-analysis.md` lists onto Postgres, then delete the
instance, the `ioredis` dependency, and the `REDIS_URL` plumbing.

## Requirements

- **R1 heartbeats (the blocker — no fallback today).** A `run_heartbeats` table replaces
  `RedisHeartbeatStore` behind the unchanged `HeartbeatStore` interface: one row per run,
  `beat` is a single atomic upsert that keeps a pending cancel, `requestCancel` is a single
  `UPDATE`, `clear` deletes, `listStale(now, staleMs)` is an indexed range read. No row expires
  on its own: a run's liveness evidence lasts until a terminal path or the reaper clears it.
  System-tier: the api and the worker reach it only on their system pools; the user-serving
  role is granted nothing on it. Write load stays at one upsert per running run per 20 s beat.
- **R2 rate limits.** A `rate_limit_buckets` table backs `ThrottleStore.incrWithTtl` with one
  atomic `INSERT … ON CONFLICT DO UPDATE` (anchored fixed window, DB clock, as the Redis Lua
  did). Keys stay pre-hashed (invariant #10). ADR-039's per-instance outage fallback is kept.
  Expired rows are swept by an existing daily cron.
- **R3 live run events.** `PgRunEventBus` replaces `RedisRunEventBus`: publish is
  `pg_notify('rhema_run_events', '<runId>:<seq>')` on an existing pool (ids only, far under the
  8 000-byte payload limit); subscribe multiplexes every tailed run over ONE `LISTEN`
  connection per api instance, opened on the first subscriber and closed after an idle grace,
  reconnecting with backoff. Every (re)established LISTEN wakes all local tails once so
  anything published while it was down is read at once. Postgres rows stay the only source
  of truth; the 10 s safety poll stays. The worker only publishes (no listener).
- **R4 import-preview stamp.** An `import_preview_stamps` table backs
  `createImportPreviewTracker` with the same first-seen-wins, 15-minute-expiry semantics as
  `SET NX EX 900`, in one statement; errors still degrade to `null`. Expired rows are swept by
  the same daily cron.
- **R5 removal.** Delete `ioredis` from api/worker/live-clients, `REDIS_URL` from both env
  readers and both service envs, the `rhema:*RedisUrl` config reads, the
  `gcp.redis.Instance`, and the `redisHost` stack output. Keep the PSA range/connection
  (Cloud SQL and AlloyDB use it). Update the docs and comments that describe Redis as live.
- **R6 migration.** One additive, forward-only migration (`0066`), with its Drizzle schema,
  the RLS/grant census, and the additive-migration lint passing.
- **R7 records.** ADR-139; a dated note on `D-COST.1-3` (d); a new deferral for the
  operator's live apply; the manifest row; run ledger and PR body.

## Acceptance criteria

- AC1 heartbeat store unit legs (PGlite): beat→get round trip; a beat keeps a pending cancel;
  `requestCancel` on a missing run is a no-op; `clear` removes; `listStale` returns only rows
  older than the cutoff, including ones older than the old 15-min TTL.
- AC2 the reaper over the Postgres store (PGlite, real `reap`): a running run whose beat is
  stale is orphaned and re-enqueued; a fresh beat is not; a stale row for a terminal run is
  skipped and cleared.
- AC3 throttle store: unit legs (PGlite) for count, window reset, TTL; integration leg on
  server Postgres: N concurrent `incrWithTtl` calls on one key return exactly the counts
  1..N (no lost update), and the shared throttle blocks at exactly the limit under
  concurrency.
- AC4 event bus unit legs (fake listen session): refcount, payload parse, malformed payload
  ignored, idle close, reconnect + wake-all; integration leg on server Postgres: a publish
  from one connection wakes a subscriber on the LISTEN connection in well under 2 s, and the
  user-serving role can both NOTIFY and LISTEN.
- AC5 import-preview tracker legs (PGlite): first claim wins, later claims return the first
  stamp, an expired stamp is replaced, `release` clears, a dead DB yields `null`.
- AC6 the daily retention handler deletes expired throttle and stamp rows only.
- AC7 census: the three tables are classified (`run_heartbeats` bucket B, the other two
  bucket D) and granted (`-` / `siu` / `siud`); additive-migration lint and schema parity
  green; `rhema_app_login` is denied `run_heartbeats` on server Postgres.
- AC8 no `ioredis`, `REDIS_URL`, `redisUrl`, or `gcp.redis` reference remains in code, infra,
  or lockfile; build, typecheck, lint, and the affected test suites are green; CI green.
- AC9 the PR states the rollout order and rollback, and the operator's post-apply checks.

## Out of scope

- Collab multi-instance sync (it never used Redis; still single-writer).
- Changing the reaper's thresholds, the SSE poll cadence, or the throttle limits.
- Running the migrate Job, `pulumi up`, or any other cloud mutation.
- `scripts/live/preview-orphan-sweep.mjs`'s Redis listing and the journeys SA's
  `roles/redis.viewer` (they keep proving no Memorystore instance is left behind).
