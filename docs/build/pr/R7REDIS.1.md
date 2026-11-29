## Summary

Cost-audit item #8 (~$35.77/mo): **retire Memorystore Redis**. Its four consumers move onto Postgres,
and the instance, `ioredis`, and all `REDIS_URL` plumbing are removed. Over the 7-day measurement Redis
used 0.4% of 1 GiB, held 12–51 keys, and served ~0.07 commands/s. The heartbeat store, which has no
fallback, was migrated first and carries the reaper tests.

- **Authority:** operator, 2026-11-29, AskUserQuestion in the GCP cost-audit session ("#8 Rhema Redis →
  Postgres"; its own spec-driven PR, ready for review). This is the per-lever ruling `D-COST.1-3` (d) was
  parked on.
- **Spec:** `docs/tickets/342_R7REDIS.1__redis-to-postgres.md` · **Decision:** ADR-139 · **Run ledger:**
  `docs/build/runs/R7REDIS.1.md`

## What changed

| Consumer (degradation analysis #) | Before | After |
|---|---|---|
| 3 · run heartbeats → `run.reap` (no fallback) | `hb:<run>` keys + `hb:index` set, 15-min TTL | `run_heartbeats` table, system pools only: one atomic upsert per 20 s beat (a pending cancel survives inside the statement), single-statement cancel/clear, indexed `beat_at < cutoff` scan, **no TTL** |
| 1 · signup / magic-link / OAuth / test-identity throttles | INCR+PEXPIRE Lua | `rate_limit_buckets`: one `insert … on conflict do update` (atomic, DB clock, anchored window); ADR-039 per-instance fallback kept |
| 2 · SSE run-event wakeup | Redis pub/sub (2 connections per process) | LISTEN/NOTIFY: `pg_notify('rhema_run_events', '<run>:<seq>')` on existing pools; **one** lazy LISTEN connection per api instance (opened on first tail, closed after 60 s idle, backoff reconnect, wakes all tails on every (re)LISTEN); worker is publish-only |
| 4 · import-preview first-seen stamp | `SET NX EX 900` | `import_preview_stamps`: one upsert with the same first-wins / 15-min semantics |

- `packages/db/migrations/0066_live_coordination.sql` is additive (the lint passes). It adds a Drizzle
  schema and the census entries (`run_heartbeats` B / `-`, `rate_limit_buckets` D / `siu`,
  `import_preview_stamps` D / `siud`).
- `packages/live-clients`: `PgHeartbeatStore`, `PgRunEventBus` + `pgListenConnector`,
  `createPgThrottleStore`, and `createImportPreviewTracker(db)`. The Redis classes are removed, and so are
  `ioredis` and `createRedisThrottleStore` (contracts).
- `PgPoolTxRunner` now drains deferred wakeups **after** releasing the transaction's connection. A
  wakeup is now a `pg_notify` from the same pool, so this prevents a bounded-pool deadlock. The
  independent review found it, and `tx.test.ts` has a capacity-1 pool leg that fails on the old order.
- `apps/api/src/server.ts` and `apps/worker/src/main.ts` are rewired. `REDIS_URL` is gone from both env
  readers. Expired throttle/stamp rows are swept by the existing daily `run_events.retention` cron.
- `infra/pulumi`: the `gcp.redis.Instance`, the `redisHost` output, the `REDIS_URL` envs and the
  `rhema:*RedisUrl` reads are removed. **The PSA range/peering is kept**, because Cloud SQL and AlloyDB
  use it. `billing-read.mjs` tolerates the instance being absent.
- Docs and comments that described Redis as live are updated. Records: ADR-139, a dated note on
  `D-COST.1-3`, a new `D-R7REDIS.1-1`, and manifest row 342.

## Connection / load budget (Cloud SQL `db-g1-small`)

- Redis connections removed: 2 per api instance and 2 per worker.
- New Postgres connections: worker **+0** (publish on its pool; heartbeats on its system pool). api
  **+1**, held only while an SSE tail is open.
- Writes: one heartbeat upsert per *running* run per 20 s (plus the route's existing read). One upsert per
  throttled auth request and one per import poll. All tables hold tens of rows.

## Rollout: operator, after merge (order matters)

1. Build images at the merge SHA (standard).
2. Run the migrate Job, which applies `0066`. It is additive and the old code ignores it.
3. **Worker first:** `pulumi up --target <the worker Cloud Run service URN>` with the new worker image.
   *Why:* the OLD worker's reaper reads Redis. If a new api, which writes beats to Postgres, serves for
   more than 3 min next to an old worker, that reaper sees live runs' Redis beats go stale and
   orphans/re-enqueues them. The reverse pairing (new worker, old api) is safe. The new reaper finds no
   rows and reaps nothing, and SSE wakeups ride the 10 s poll for that window.
4. Full `pulumi up`. The api rolls; the Memorystore instance is deleted (Pulumi deletes last).
5. Post-apply checks (`D-R7REDIS.1-1`):
   - **At least 60 s after the api roll** (one 20 s beat plus margin, so no live pod is mistaken for
     dead), `select id from runs where state in ('running','cancelling') and id not in (select
     run_id from run_heartbeats)` is empty. A pod that died inside the cutover before its first Postgres
     beat shows up here. Seed it with `insert into run_heartbeats select id, workspace_id,
     current_attempt, now() - interval '10 minutes', false from runs where …` and `run.reap` handles it.
     The seed keeps `attempt = current_attempt`; otherwise the reaper skips the row as superseded.
   - `run_heartbeats.beat_at` advances about every 20 s.
   - A signup or magic-link attempt lands a `rate_limit_buckets` row.
   - `event_delivery_latency_p95_s` stays ≤ 2 s.
   - `gcloud redis instances list --region=us-central1` is empty.
   - `billing-read.mjs` drops the Memorystore line.
6. `pulumi config rm rhema:redisUrl` (prod). This also makes a rollback self-wiring.

**Rollback** is a code rollback: `git revert` + redeploy recreates an instance, and the program composes
its URL once the config key is gone. The 0066 tables are inert to old code.

## Verification

- Unit, against PGlite with every migration applied, with app-side legs run as `rhema_app_login`:
  - `heartbeat.test.ts`: 10 store legs, plus 3 reaper legs using the real `reap` (stale → orphaned +
    re-enqueued; fresh untouched; terminal / missing-run rows skipped and cleared; a row older than the
    old TTL still reaped).
  - `throttle-store.test.ts`: 6 legs.
  - `event-bus.test.ts`: 15 legs, run on fake timers (refcount, idle close, backoff, reconnect + wake,
    throwing listener contained).
  - `ingest.test.ts` tracker: 5 legs.
  - `run-events-jobs.test.ts` sweep leg; `rls-catalog`, `schema-parity`, and both env tests.
- **Server Postgres** (`integration/src/live-coordination-pg.test.ts`, which CI's `integration` job runs
  against `postgres:16`; it was run locally against a `postgres:16` container):
  - 50 concurrent hits on one key return exactly 1..50.
  - A 30-way burst admits exactly the limit of 5.
  - NOTIFY on one connection reaches a LISTEN on another, as `rhema_app_login`, in < 2 s.
  - `rhema_app_login` is denied `run_heartbeats`.
  - On a fresh database the whole `vitest run integration` passed: 12 files, 68 tests.
- `pnpm turbo build lint typecheck` is green on api, worker, live-clients, contracts, db, orchestrator,
  integration, security-checks, web and infra. `infra/pulumi` passes `tsc --noEmit` against its own
  dependencies.
- `check-additive-migrations` and `check-append-only` pass. A grep census finds no `ioredis` /
  `REDIS_URL` / `gcp.redis` in code, infra, or the lockfile.
- **Not run (no live surface in this PR):** any preview/prod deploy, `pulumi preview`/`up`, or a live
  SSE latency read. That is the operator's apply (`D-R7REDIS.1-1`).

## Acceptance criteria → evidence

| AC | Status | Evidence |
|---|---|---|
| AC1 heartbeat store | met | `heartbeat.test.ts` (PgHeartbeatStore block) |
| AC2 reaper over PG | met | `heartbeat.test.ts` ("the reaper over the Postgres store") |
| AC3 throttle atomicity | met | `throttle-store.test.ts` + integration legs 1–2 |
| AC4 LISTEN/NOTIFY bus | met | `event-bus.test.ts` + integration leg 3 |
| AC5 import stamp | met | `ingest.test.ts` tracker block |
| AC6 retention sweep | met | `run-events-jobs.test.ts` |
| AC7 census / migration | met | `rls-catalog.test.ts`, `schema-parity.test.ts`, additive lint, integration leg 4 |
| AC8 removal + green | met | grep census; build/lint/typecheck; CI (below) |
| AC9 rollout stated | met | this section; `D-R7REDIS.1-1` |
| live apply | met-engineered(D-R7REDIS.1-1) | operator act |

## Notes for review

- Ticket number 342 / `R7REDIS.1` was chosen as the next free row. If a concurrent cost PR also takes 342,
  renumber at merge.
- `scripts/live/preview-orphan-sweep.mjs` still lists Memorystore instances, and the journeys SA keeps
  `roles/redis.viewer`. Both are deliberate: they keep proving that no instance is left behind.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
