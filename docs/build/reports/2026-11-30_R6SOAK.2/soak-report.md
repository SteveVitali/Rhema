# R6SOAK.2 — Worker right-size soak report (pr-442)

**Verdict: RED — but on a new, structural failure mode. The D-P0.15h-3 cold-import failure class is
fixed; the 0.5 vCPU candidate fails anyway because request-billing starves the worker's
poll-driven DB work. D-COST.1-3's soak condition is NOT met; prod stays 1 vCPU / 1Gi.**

## What changed since R6SOAK.1 (the fix under test)

`apps/worker/src/main.ts` (chain tip `d0218659`) carries the cold-start redesign:

1. **Health port binds last.** It previously bound before all init, so the startup probe passed
   in ~1 s and `startupCpuBoost` ended before secrets/DB/pg-boss ran — the whole of init ran on the
   throttled baseline (the `pg-boss connect timeout → exit(1)` cold crashes).
2. **Eager launcher warm before `boss.start()`/consumers.** `createGkeJobLauncher` runs during
   startup — while nothing polls — so the blocking `import("@kubernetes/client-node")` is off the
   job path entirely. (P0.15h's earlier "eager" attempt ran *after* consumers registered and starved
   the poller; ordering, not eagerness, was the bug.)
3. **Explicit `startupProbe` budget** in `infra/pulumi/compute.ts` (failureThreshold × periodSec)
   sized to real init, now that readiness is honest.

The soak driver gained `--right-size`: it applies `cpu=0.5 / memory=512Mi / --cpu-throttling /
--concurrency=1` at the **live layer per iteration** (idempotent, no stage-fact drift; the next
ordinary deploy reverts).

## What was measured

- Stack `pr-442`, project `rhema-507501`, region `us-central1`, worker `rhema-pr-442-worker-f0483f8`.
- Same contract as R6SOAK.1: N=6 iterations, each a fresh revision (benign `RHEMA_SOAK_ITER` bump)
  → cold instance at the candidate shape → real `run.start` pg-boss job on a seeded `is_test`
  fixture → watch `run_start_stage_ms` samples + launcher log markers → `run.cancel` to bound spend.
- GREEN iff every iteration lands `job_launch` ≤ 60 s with zero timeout/attempt markers.

## Per-iteration results (machine form in worker-soak.json)

| # | Revision | job_launch | Run state at watch end | Markers | Class |
|---|----------|-----------|------------------------|---------|-------|
| 1 | 00002-6xf | 270 ms | provisioning | 0 | clean |
| 2 | 00003-j6v | 25,001 ms | provisioning | 0 | clean |
| 3 | 00004-xww | 26,899 ms | provisioning | 0 | clean |
| 4 | 00005-l4d | 20,400 ms | provisioning | 0 | clean |
| 5 | 00006-9zt | — | provisioning (stuck) | 0 | failed |
| 6 | 00007-2gn | — | provisioning (stuck) | 0 | failed |

## The signature — and why it differs from R6SOAK.1

- **The fix works.** Revision `00007`'s startup log shows the new order: `keys loaded → building
  GKE launcher → warmed (k8s client imported, ~5.5 s under boost) → pg-boss → queues → consumers →
  health port bound`. Zero `building GKE launcher` on the job path, zero `timeout after`,
  zero `launch attempt`, zero connect-timeout `exit(1)` across all six iterations — every
  R6SOAK.1 marker class is gone.
- **All six `run.start` pg-boss jobs `completed`**, and **all six GKE Jobs/pods exist**
  (`run-run-r6soak-pr-442-{1..6}-a1-*` in namespace `runs`). The launches physically landed.
- Iters 5–6's missing samples are the *awaited-but-caught* `slo_samples` insert in
  `packages/orchestrator/src/provision.ts` timing out and being swallowed — telemetry can never
  fail a launch — on an instance whose DB queries were already failing (`[worker] pause-drain
  failed: Error` from `pg-pool` throughout 02:43–02:52).
- Steady-state crawl is visible in the job ledger: `run.reap` crons took 10–35 s each, iter 5/6's
  handlers ran 126–174 s (iter 1: 0.35 s), and run 2's `run.cancel` needed 2 retries over 18 min.

## Root cause of the RED

`<1 vCPU` on Cloud Run requires request-based billing (`--cpu-throttling`). Between "requests" the
instance keeps ~6.25 % of its CPU — **~0.03 vCPU** at the candidate. The worker is a poll-driven
background daemon: pg-boss fetches, `run.reap` crons, `drainPauseSignals`, and telemetry writes are
not requests, so they starve. Iter 1's 270 ms launch ran on residual startup boost; iters 2–4
degraded to 20–29 s; iters 5–6 lost their DB writes outright. This is not a drain artifact —
the failures reproduce on the live revision between iterations.

**Consequence:** the worker's floor is structural, not tuning — any sub-1 vCPU shape forces
request-billing, which is incompatible with a consumer-loop workload. The 0.5 vCPU / 512Mi flip is
disproven by evidence; prod keeps 1 vCPU / 1Gi instance-billed. The cold-start fix is independently
correct and ships regardless — it removes the crash class R6SOAK.1 documented at any size.

## Artifacts

- `worker-soak.json` — driver output (verdict + per-iteration records).
- Live evidence: Cloud Build `ad0989f7` (images at `d0218659`), pg-boss `pgboss.job` ledger,
  GKE `runs` namespace pods, worker revision logs (`rhema-pr-442-worker-f0483f8-0000{2..7}`).
