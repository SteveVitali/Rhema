# ADR-139 — Retire Memorystore Redis: live coordination moves onto Postgres

- **Status:** Accepted
- **Date:** 2026-11-29
- **Ticket:** 342_R7REDIS.1
- **Requirement ids:** REQ-COST-4 (the degradation analysis this resolves), REQ-RUN-14 (the orphan reaper), REQ-ARCH-34 (`import_preview_p95_s`), REQ-BETA-19 / ADR-039 (the shared throttle)
- **Spec:** DS §12.4 (heartbeats, reaper), §12.5 (run events, SSE), §13.5 (`event_delivery_latency_p95_s` ≤ 2 s); `docs/ops/redis-degradation-analysis.md`; `docs/tickets/342_R7REDIS.1__redis-to-postgres.md`
- **Authority:** operator, 2026-11-29, AskUserQuestion in the GCP cost-audit session ("#8 Rhema Redis → Postgres"; its own spec-driven PR). This is the per-lever ruling `D-COST.1-3` (d) was parked on.

## Context

`rhema-prod-redis` (Memorystore BASIC M1, 1 GiB) costs ~$35.77/mo, the second-largest fixed line.
The 2026-11-29 audit measured 7 days of it: 0.4% memory, 12–51 keys, ~0.07 commands/s. Postgres
(Cloud SQL `db-g1-small`, ~15% CPU, peak ~37 connections) already carries the job queue.

The 2026-10-16 degradation analysis lists four consumers and blocked removal on the third:

1. signup / magic-link / OAuth / test-identity throttles (api) — fall back to per-instance limits;
2. the SSE run-event wakeup (worker publishes, api tails) — falls back to the 10 s safety poll,
   which would breach the 2 s delivery target;
3. run heartbeats read by `run.reap` — **no fallback**: a blind reaper never orphans a dead pod's
   run, so its concurrency slot and hold never release;
4. the import-preview first-seen stamp (api) — fails soft, so `import_preview_p95_s` would
   silently measure only the last poll hop.

Two forces shape every choice. The database is small and shared (be frugal with connections and
writes). Each store must keep or improve the guarantee its Redis version gave.

## Decision

All four move to Postgres; the Redis instance, `ioredis`, `REDIS_URL` and the
`rhema:*RedisUrl` config reads are removed. Migration 0066 is additive.

1. **Heartbeats → `run_heartbeats` (system tier).** One row per running run:
   `(run_id pk, workspace_id, attempt, beat_at, cancel_requested)` plus an index on `beat_at`.
   `beat` is one upsert that keeps a pending cancel (`coalesce($5, existing)`); `requestCancel` is
   one `UPDATE`; `clear` deletes; `listStale` is an indexed range read (`beat_at < cutoff`).
   `beat_at` is the writer's application clock, which is also the clock the reaper's cutoff uses,
   exactly as the Redis value stored it. Load is one upsert per running run per 20 s beat (plus the
   route's existing `get`), which is trivial for the instance. The table has no user-role grant:
   the api's internal heartbeat route writes it on the api's SYSTEM pool, and the worker's reaper
   reads it on the worker's. Every deployed stage mounts `SYSTEM_DATABASE_URL` on the api. There
   is no FK to `runs`, so the liveness path takes no lock on a row the reaper holds `for update`.
   A row for a missing or terminal run heals itself: the reaper skips it and clears it.
   **No TTL.** The Redis key expired 15 min after the last beat, and an index entry whose key had
   expired was pruned *without* reaping. So a reaper outage longer than ~12 min dropped orphans
   silently (the PRB.16 class of bug). A row now lives until a terminal path or the reaper clears
   it. `HEARTBEAT_TTL_MS` is retired. The Redis read-then-write races also go away: before, a beat
   could erase a concurrent Stop, and a cancel could overwrite a concurrent beat. Each operation
   is now one statement.
2. **Throttles → `rate_limit_buckets`.** `createPgThrottleStore` implements the unchanged
   `ThrottleStore.incrWithTtl` with one `insert … on conflict (key) do update`. That statement
   resolves to exactly one insert or update even under concurrency, so N concurrent hits return
   1..N. The window is anchored and judged by the database clock, which is one clock for every
   api instance, as Redis's was. An expired row restarts at 1 in place, so the request path never
   deletes. Keys stay `prefix:ip|em:sha256-prefix` (invariant #10). The store runs on the api's
   raw account-tier pool (grant `siu`). ADR-039's per-instance fallback wrapper is kept. The
   worker's daily `run_events.retention` cron (system pool) sweeps buckets that expired more than
   an hour ago.
3. **Run-event wakeup → LISTEN/NOTIFY (`PgRunEventBus`).** One channel, `rhema_run_events`,
   carries the payload `<runId>:<seq>`. That is ids only, a few dozen bytes against the 8 000-byte
   NOTIFY limit. Publishing is `select pg_notify(...)` on an existing pool, so it needs no new
   connection. Listening needs a session, so each api instance holds **one** dedicated `pg.Client`
   with TCP keepalive. It is opened on the first SSE subscriber and closed 60 s after the last one
   leaves; a reconnecting browser reuses it. If it drops, the bus reconnects with doubling backoff
   (1 s → 30 s). Every time a LISTEN is established, every local tail is woken once, so a publish
   made while no LISTEN was active is read at once instead of after the 10 s poll. The worker only
   publishes and holds no listener. `PgPoolTxRunner` now drains a transaction's deferred wakeups
   *after* releasing its connection. A wakeup is a `pg_notify` from the same pool, so draining while
   still holding the connection could exhaust a bounded pool; the api's default has no wait timeout,
   so that would be a deadlock. Postgres rows stay the only source of truth, and the safety
   poll and the post-commit deferred wake (D-SLO.1-6) are unchanged. Delivery latency matches the
   pub/sub it replaces (measured ~ms on postgres:16), well inside the 2 s target. Connection count:
   −2 Redis connections per process, +0 Postgres for the worker, and +1 for the api, held only
   while a tail is open.
4. **Import-preview stamp → `import_preview_stamps`.** `(quarantine_key pk, first_seen_ms bigint)`.
   `claim` is one upsert that keeps an existing stamp younger than 15 min and replaces an older
   one (the `NX EX 900` semantics), returning the stored stamp. `release` deletes it. Errors still
   degrade to `null`. The api writes it on its raw pool (grant `siud`); the daily cron sweeps
   stamps older than an hour.

## Consequences

- −$35.77/mo, with no new paid resource. Postgres gains three tiny tables (tens of rows), about
  one write per running run per 20 s, and one LISTEN connection per api instance while SSE is in
  use.
- The reaper's evidence no longer expires, and the throttle and cancel paths lose their
  check-then-set windows.
- Redis is no longer a separate failure domain. A Postgres outage now also stops throttle
  counting (ADR-039 degrades it per-instance) and SSE wakeups (the poll serves). Both already
  depended on Postgres for their rows.
- **Rollout ordering matters** (in the PR body and `D-R7REDIS.1-1`). The *old* worker's reaper
  still reads Redis. If the new api, which beats into Postgres, serves for more than 3 min next to
  an old worker, that reaper sees live runs' Redis beats go stale and orphans and re-enqueues them
  (a hiccup and wasted spend, not data loss). So the order is: migrate Job → worker first
  (`pulumi up --target` the worker service) → full `pulumi up` (api roll + instance delete) →
  post-apply checks. Heartbeat rows are not copied from Redis. A pod that dies inside the ~20 s
  cutover before its first Postgres beat has no row. The post-apply check therefore waits at least
  60 s after the api roll (one 20 s beat interval plus margin, so no live pod is mistaken for a dead
  one), lists the `running` runs still without a row, and seeds each with a stale row at
  `attempt = current_attempt` so the reaper handles it.
- Rollback is a code rollback (`git revert` + redeploy), which recreates a Memorystore instance
  with a new IP. Removing `rhema:redisUrl` after the apply makes that self-wiring, because the
  program then composes the URL from the instance.

## Alternatives considered

- **Keep heartbeats in Redis, move the rest.** This saves nothing: the instance is the cost.
- **Derive liveness from `run_events` / `runs.updated_at`.** No extra table, but every 20 s beat
  would append an event or rewrite a hot `runs` row (bloat, lock contention with the reaper's
  `for update`), and cancel would need a second home. A dedicated tiny table is cheaper and
  clearer.
- **The safety poll only (no LISTEN/NOTIFY).** Zero connections, but the tail would land at about
  the 10 s poll period. That breaches the 2 s target unless the poll is tightened to ≤ 2 s per open
  tail, which costs far more database load than one LISTEN connection.
- **A LISTEN per run channel.** This has the same connection cost and adds a LISTEN/UNLISTEN round
  trip per tail. One channel with in-process routing is simpler.
- **Redis on an existing VM/GKE node.** Saves the same money but adds operational burden and keeps
  all four failure modes (rejected in the 2026-10-16 analysis).
- **A worker cron for throttle/stamp cleanup vs. request-path deletes.** The existing daily
  retention cron needs no new queue and keeps DELETE off the user role for the throttle table.

## Revisit trigger

- `event_delivery_latency_p95_s` regresses after the apply, or SSE fan-out grows to where one
  shared channel's notification volume per api instance is material (then use per-workspace
  channels or a payload filter).
- Heartbeat write load becomes visible on the instance (then batch or lengthen the beat), or
  Cloud SQL connection headroom gets tight (then revisit the per-instance listener).
- A multi-instance collab sync tier is designed (it would need its own fan-out decision).
