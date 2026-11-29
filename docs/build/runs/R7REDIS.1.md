# Run ledger — 342_R7REDIS.1 (retire Memorystore Redis; consumers → Postgres)

- Spec: `docs/tickets/342_R7REDIS.1__redis-to-postgres.md` · Decision: ADR-139
- Base: `origin/main` `2b189360` · Branch: `stevenvitali/cost-redis-to-postgres` (worktree
  `~/cost-worktrees/rh-redis`; the main checkout was never touched)
- Config: implement-spec full preset; no live verification (hard rule: no pulumi, no mutating gcloud)
- Harness: claude-code/claude-opus-5-5/headless (sub-agent of the GCP cost-audit session)
- Skills: a135161
- Authority: operator, 2026-11-29, AskUserQuestion in the GCP cost-audit session ("#8 Rhema Redis → Postgres")
- Started: 2026-11-29T21:31:08Z
- Closed: 2026-11-29T22:54:54Z

## Deferrals read

`D-COST.1-3` (d) is the parked lever this ticket resolves (dated note appended; the row stays OPEN on
(a)/(b) and on (d)'s live apply). `D-OPS.2-2` was read (its Redis HA arm was declined, and is unaffected).
New: `D-R7REDIS.1-1` (the operator's rollout and post-apply checks).

## Requirements / acceptance criteria

R1–R7 and AC1–AC9 as in the ticket.

## Plan

1. Migration 0066 (three tables) + Drizzle schema + RLS/grant census.
2. `PgHeartbeatStore` (system pools) → reaper tests first.
3. `createPgThrottleStore` (raw pool) — concurrency on server Postgres.
4. `PgRunEventBus` (pg_notify + one lazy LISTEN connection per api instance).
5. `createImportPreviewTracker` over `import_preview_stamps`.
6. Daily sweep in `run_events.retention`.
7. Remove `ioredis`, `REDIS_URL`, the `gcp.redis.Instance`, `redisHost`, and the config reads; update docs.
8. ADR-139, deferral rows, manifest row, PR body.

## Test matrix

| AC | Test |
|---|---|
| AC1 | `packages/live-clients/src/heartbeat.test.ts` — PgHeartbeatStore (10 legs) |
| AC2 | same file — "the reaper over the Postgres store" (3 legs, real `reap`) |
| AC3 | `throttle-store.test.ts` (6 legs, as `rhema_app_login`) + `integration/src/live-coordination-pg.test.ts` (50-way concurrent upsert, burst admits exactly the limit) |
| AC4 | `event-bus.test.ts` (14 legs) + integration NOTIFY→LISTEN as `rhema_app_login` (< 2 s) |
| AC5 | `ingest.test.ts` — createImportPreviewTracker (5 legs, as `rhema_app_login`) |
| AC6 | `apps/worker/src/run-events-jobs.test.ts` — the ex-Redis sweep leg |
| AC7 | `rls-catalog.test.ts`, `schema-parity.test.ts`, `check-additive-migrations.mjs --files …0066…`; integration denies `run_heartbeats` to `rhema_app_login` |
| AC8 | grep census, `pnpm turbo build lint typecheck` on the affected packages, `tsc --noEmit` on `infra/pulumi`, CI |
| AC9 | PR body § Rollout |

## Progress

- 2026-11-29 — spec written; migration, stores, bus and wiring implemented. A paused session left the
  changes in a local WIP commit (never pushed); it was replaced by proper commits via `git reset --soft`.
- 2026-11-29 — tests: live-clients/contracts/db/security-checks/worker env + retention: 21 files,
  167 passed / 1 skipped. Server Postgres (local `postgres:16` container on 127.0.0.1:60116, mirroring
  CI's service): `vitest run integration` on a fresh database — 12 files, 68 passed (the new
  4-leg file included). The first run caught a test bug: the on-LISTEN wake reaches every tail, so the
  "other run" listener has to ignore seq 0.
- 2026-11-29 — lint + typecheck green (api, worker, live-clients, contracts, db, orchestrator,
  integration, security-checks, web, infra); `infra/pulumi` `tsc --noEmit` exit 0 (after a local
  `npm install --no-package-lock` of its own dependencies); additive-migration lint passes.

- 2026-11-29 — independent fresh-context review (sub-agent, diff only). Three findings, all fixed:
  (1, high) `PgPoolTxRunner` drained the deferred wakeups while it still held the tx connection, and
  each wakeup is now a `pg_notify` from the same pool, so the bounded api pool (no wait timeout) could
  deadlock. Fix: release first, then drain. A capacity-1 pool test fails on the old order and passes
  on the new one. (2, low) The post-apply seed instruction now waits ≥ 60 s and keeps
  `attempt = current_attempt`. (3, low) The sweep counters read `rowCount`, which the worker's
  `systemExec` drops, so they count `returning 1` rows instead.

## Gap table

| item | required | achieved | status | evidence |
|---|---|---|---|---|
| R1/AC1/AC2 heartbeats | engineered | fixture-verified (PGlite) + server-Postgres | met | `heartbeat.ts`; `heartbeat.test.ts`; integration leg 4 |
| R2/AC3 throttle | engineered | server-Postgres concurrency | met | `throttle-store.ts`; integration legs 1–2 |
| R3/AC4 LISTEN/NOTIFY | engineered | server-Postgres (NOTIFY→LISTEN) | met | `event-bus.ts`; `event-bus.test.ts`; integration leg 3 |
| R4/AC5 import stamp | engineered | fixture-verified | met | `ingest.ts` createImportPreviewTracker; `ingest.test.ts` |
| AC6 sweep | engineered | fixture-verified | met | `run-events-jobs.ts`; its test |
| R5/AC8 removal | engineered | engineered | met | grep census (no `ioredis`/`REDIS_URL`/`gcp.redis` in code/infra/lockfile) |
| R6/AC7 migration | engineered | fixture-verified | met | 0066; rls-catalog + schema-parity green; additive lint |
| R7 records | engineered | engineered | met | ADR-139; DEFERRALS; manifest row 342 |
| AC9 rollout | engineered | engineered | met | PR body § Rollout; `D-R7REDIS.1-1` |
| live apply | live-executed (operator) | engineered | met-engineered(D-R7REDIS.1-1) | operator act |
| out of scope | — | — | met | no collab change, thresholds unchanged, no cloud call |

## Evidence log

See Progress. CI: recorded in the PR body once checks complete.

## Evidence report

See `docs/build/pr/R7REDIS.1.md`.
