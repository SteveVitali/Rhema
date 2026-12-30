# R8COST.2 — worker VM size soak: the plan, written before any live run (2026-12-30)

**Question.** What is the smallest E2 machine that runs the VM worker (ADR-140) reliably? Today it is
`e2-custom-2-2048` (2 dedicated vCPU, 2 GiB, about $36/mo on demand).

**Baseline.** Prod's worker VM over the 14 days to 2026-12-30: `instance/memory/balloon/ram_used` min
819 MB, median 848 MB, max 887 MB (4032 five-minute samples). CPU p99 2.6 %, max 3.1 % of 2 vCPU.

**Target.** One owned preview, `pr-<this PR>`, `rhema:workerRuntime=gce`, every image pinned to prod's
live digests. The size is changed by editing `WORKER_VM` in the working tree and running `up`. Previews
carry a deliberately invalid provider key, and each launch is cancelled as soon as it lands: $0
inference. Infrastructure ceiling: $5.

**Order.** `e2-micro` (1 GiB), `e2-small` (2 GiB), `e2-medium` (4 GiB). A larger size is tested only if
the one below it fails, except that `e2-small` is always measured so there is a comparison.

**Per size** (driver: `scripts/live/worker-soak.mjs --runtime gce`, the pr-446 method):

| Arm | Cold process | n |
| --- | --- | --- |
| reset | `instances reset`: fresh boot, image already on disk (the pr-446 arm) | 3 |
| recreate | the MIG replaces the VM: new disk, full image pull (what a prod roll or autoheal does) | 3 |
| burst-drained | a CPU burner runs until throughput falls to the shared-core baseline, then the worker container restarts and launches | 1 or more |
| hourly crons | the VM stays up across :05 and :20 | 1 |

After each launch, over IAP SSH: `/proc/meminfo`, the worker's peak RSS (`VmHWM`), Docker's restart
count and `OOMKilled`, and kernel OOM lines.

**A size passes only if all of these hold:**

1. Every launch is `clean`: a `job_launch` sample of at most 60 s and no timeout or retry marker.
2. Every boot reaches `pg-boss started` within 200 s of the boot command. Autoheal waits 300 s, so a
   slower boot risks a recreate loop.
3. No OOM kill, no container restart, no autoheal.
4. `MemAvailable` is at least 25 % of RAM after every launch.
5. The hourly `[worker] billing.period-tick` and `billing.auto-reload` lines appear.

The smallest size that passes is the recommendation.
