# R6SOAK.2 — Worker right-size redesign soak on a preview (0.5 vCPU / 512Mi) (run ledger)

- **Spec:** REQ-ENG-7 via `docs/tickets/185_R6SOAK.1__worker-rightsize-soak.md` (same soak contract,
  second execution against the redesigned cold-start path)
- **Normative loads:** DEFERRALS `D-COST.1-3` (a) (conditional worker-rightsize authorization —
  this run produces the soak condition) + `D-P0.15h-3` (the throttled cold-import failure mode);
  LEDGER GATE DECISIONS 2026-10-20 batch-2 cost-lever ruling; anchors
  `scripts/live/worker-soak.mjs`, `apps/worker/src/main.ts`, `infra/pulumi/compute.ts`,
  `packages/orchestrator/src/provision.ts`; prior run `docs/build/runs/R6SOAK.1.md`.
- **Base/branch:** `stevenvitali/347-records-tail` @ `d0218659` (PR #442 — carries the redesign)
- **Started:** 2026-11-30T00:0xZ · **Closed:** 2026-11-30T03:0xZ
- **Live stage:** owned `pr-442` preview; worker pinned 0.5 vCPU/512Mi/request-billed/concurrency-1
  at the LIVE layer per iteration (driver `--right-size` — no stage-fact drift); destroyed at closeout.
- **Production mutations:** none.

## The redesign under test (commit `d0218659`)

R6SOAK.1 RED'd on two compounding defects, both addressed before this soak:

1. `health.listen()` bound BEFORE init → the startup probe passed in ~1 s → `startupCpuBoost`
   ended before secrets/DB/pg-boss ran → the whole of init ran on the throttled baseline
   (the cold `pg-boss connect timeout → exit(1)` crashes). **Fix:** the health port now binds at
   the end of `startWorker`, after consumers register; an explicit `startupProbe` budget in
   `infra/pulumi/compute.ts` covers real init.
2. The lazy `import("@kubernetes/client-node")` inside the first `run.start` handler blocks the
   event loop — `withTimeout` cannot fire while the loop stalls (the 10–26 min hangs past
   `expire_seconds=900`). **Fix:** `createGkeJobLauncher` warms during startup BEFORE
   `boss.start()`/consumers (P0.15h's "eager" attempt ran after consumers registered and starved
   the poller; the import is cheap — the constructor defers token fetch to per-launch).

Driver addition: `--right-size` applies `cpu=0.5 / 512Mi / --cpu-throttling / --concurrency=1`
via `run services update` on every iteration (each new revision carries it; the next ordinary
deploy reverts — the stage fact stays at the authorized default).

## Bring-up

- `preview-stack.mjs up pr-442` — ~217 resources; two operator fixes along the way:
  - api revision `00001` raced the migrate Job (`database "rhema" does not exist` → exit(1)) —
    ran the migrate Job, then minted a fresh revision via `gcloud run services replace` with a
    throwaway annotation (the service was wedged on its terminal failed revision; an identical
    template produces no new revision). Reverted by the next `up`.
  - `apparmor-loader` image built+pushed to the fresh AR repo (`@sha256:371d5f8f…`) —
    `infra/k8s/apply.sh` applied namespace/KSA/WI + egress policy + launcher RBAC + both
    DaemonSets (prewarm + loader rolled out on `rhema-pr-442-run-task-pool-1256ed0`).
- Images: Cloud Build `ad0989f7` at `d0218659` (worker `f6b1c175…`, run-task `b97cbf88…`, all 10
  digests pinned into stack config).
- DB access: IAP SSH tunnel through `rhema-pr-442-proxy-4t78` → AlloyDB `10.38.23.2:5432`
  (`rhema-pr-442-iap-ssh` firewall added, 35.235.240.0/20 → tcp:22); `RHEMA_SOAK_DATABASE_URL` from
  the stack's `system-database-url` secret (never printed).

## Result — RED, on a new and structural failure mode

| # | Revision | job_launch | Markers | Class |
|---|----------|-----------|---------|-------|
| 1 | 00002 | 270 ms | 0 | clean |
| 2 | 00003 | 25,001 ms | 0 | clean |
| 3 | 00004 | 26,899 ms | 0 | clean |
| 4 | 00005 | 20,400 ms | 0 | clean |
| 5 | 00006 | — (stuck `provisioning`) | 0 | failed |
| 6 | 00007 | — (stuck `provisioning`) | 0 | failed |

- **The redesign works — every R6SOAK.1 marker class is gone.** `00007`'s startup log: `keys
  loaded → building GKE launcher → warmed (~5.5 s under boost) → pg-boss → consumers → health
  bound`. No job-path import, no `timeout after`, no `launch attempt`, no connect-timeout `exit(1)`.
- **All six launches physically landed** — all six `run.start` pg-boss jobs `completed` and all
  six GKE Jobs/pods exist in namespace `runs`.
- Iters 5–6: the awaited-but-caught `slo_samples` insert (`provision.ts`) timed out and was
  swallowed on an instance whose DB queries were failing (`pause-drain failed` pg-pool errors
  02:43–02:52); `run.reap` crons ran 10–35 s; a `run.cancel` needed 2 retries/18 min.
- **Root cause:** `<1 vCPU` forces request-based billing ⇒ ~0.03 vCPU baseline between requests;
  the worker's pg-boss fetches, crons, drain queries, and telemetry writes are not requests and
  starve. Iter 1's 270 ms ran on residual boost; 2–4 degraded 20–29 s; 5–6 lost DB writes outright.

**Disposition:** the (a) flip is evidence-DISPROVEN, not merely unproven — no sub-1 vCPU shape can
run a consumer-loop worker under request-billing. Prod stays 1 vCPU/1Gi instance-billed; the
conditional authorization does not fire. The cold-start fix ships regardless — it removes the
crash/hang class at any size. A cheaper worker now needs a different axis (e.g. memory-only at
1 vCPU) — a new lever, not this one.

## Artifacts

`docs/build/reports/2026-11-30_R6SOAK.2/` (`worker-soak.json`, `soak-report.md`); live evidence in
the pg-boss job ledger, GKE `runs` pods, and worker revision logs.

## Teardown

`preview-stack.mjs destroy` removed all 218 resources across three runs. The final run blocked on
Cloud Run's Direct-VPC-egress `serverless-ipv4-cloudrun-*` address reservations, which GCP releases
asynchronously and which hold the private subnetwork (first released ~70 min after the services
deleted, the second ~135 min); no user-facing delete exists for them — teardowns should expect a
poll-and-retry tail on the subnetwork/network pair. Post-destroy orphan sweep was zero across every
class (networks, subnetworks, addresses, firewalls — including the manually-created
`rhema-pr-442-iap-ssh` rule deleted during teardown — instances, routes, proxies, certs, Cloud Run
services/jobs, GKE, Redis, AlloyDB, secrets, AR repos, service accounts, DNS zones, buckets,
monitoring policies). `preview-stack.mjs rm pr-442` removed the stack; `Pulumi.pr-442.yaml` stays
committed as the config-of-record per convention.
