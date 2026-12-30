# ADR-141: The VM worker shrinks to `e2-micro`; the three always-on VMs stay separate

- **Status:** Accepted. Source plus a preview soak; the prod apply is owed (`D-R8COST.2-1`).
- **Date:** 2026-12-30
- **Ticket:** — (post-chain cost cut R8COST.2; gate `GD-COST-WORKER.R8`)
- **Authority:** operator, 2026-12-30, in the GCP cost-audit session: "Rhema's worker VM should be
  shrunk to smallest possible size, and why do we need 3 when perhaps even just 1 works fine?"
- **Requirement ids:** REQ-COST-1 / REQ-COST-2 (cost posture), REQ-COST-5 (a right-size needs a soak)
- **Spec:** amends ADR-140 (Tier 3's machine shape only) by reference; ADR-140 is not edited.

## Context

ADR-140 put the worker on `e2-custom-2-2048` (2 dedicated vCPU, 2 GiB) because a one-year E2
commitment already paid for the vCPU. Google cancelled that commitment on 2026-12-10, so the VM now
bills on demand at $36.10/mo plus about $1 of disk (billing export, 14 days to 2026-12-30). It uses
very little of it: CPU p99 is 2.6 % and the maximum 3.1 % of 2 vCPU.

Two things argued against simply picking the smallest size:

1. **CPU.** A 0.5 vCPU worker on Cloud Run failed its soak: the cold `@kubernetes/client-node` import
   hung the launcher (`D-P0.15h-3`, R6SOAK.1). Shared-core E2 machines are throttled too, but they
   can burst.
2. **Memory.** Prod's `instance/memory/balloon/ram_used` reads about 0.86 GB, against the 0.94 GiB an
   `e2-micro` has.

## Decision

`WORKER_VM.machineType` goes from `e2-custom-2-2048` to `e2-micro` (2 shared vCPU, 1 GiB). The field is
shared by dev, preview and prod, but only prod runs the VM worker by default. Nothing else about the VM
worker changes, and moving up a size stays a one-field edit. The apply is a surge roll: the MIG starts the
new VM before it stops the old one (`docs/ops/worker-vm.md` § Machine size).

Soaked on the owned preview `pr-453` with prod's worker image. Evidence and the pass rule, which was
written first: `docs/build/reports/2026-12-30_R8COST.2/`.

| | `e2-micro` (chosen) | `e2-small` |
| --- | --- | --- |
| RAM seen by the guest | 967 MiB | 1973 MiB |
| Reset to pg-boss ready, image on disk | 22.7, 22.0, 21.5 s | 26.6, 26.2, 25.4 s |
| Same, with a full image pull | 38.7 s | 45.7 s |
| MIG replaces the VM | 198 s (after the 500 MB test), 103, 123 s | 96 s |
| First launch from cold | 1.6–2.4 s (7 runs) | 0.9–2.2 s (5 runs) |
| `MemAvailable` after a launch | 454–500 MiB (47–52 %) | 1423–1490 MiB (72–76 %) |
| Lowest `MemAvailable` in boot and pull | 429 MiB (44 %) | 1406 MiB (71 %) |
| OOM kills, container restarts | 0 | 0 |
| Restart and launch, burst budget spent | 79 s, 18.5 s | not run |
| Launch with 200 / 400 / 500 MB held | clean / clean / clean, then stalled | not run |
| Hourly cron lines | :05 seen, **:20 not seen** | not observed |

The `e2-micro` :20 line (`billing.auto-reload`) is a gap against the pass rule: the 500 MB test was
starving the VM at 06:20Z, and the preview was torn down before the next one. The :05 line runs on the
same scheduler. The prod apply checks it (`D-R8COST.2-1`).

## Consequences

- **Saving.** About $30/mo at the billed on-demand rates: $36.10 → $6.11 plus the same $1 disk.
- **Memory margin.** The worker, the OS and Docker need about 500 MiB of the 967 MiB; the rest is file
  cache. The soak held 400 MB of extra memory beside the worker and it still restarted and launched
  cleanly. At 500 MB it launched, then stalled.
- **Running out looks like a stall, not a crash.** At the breaking point nothing was OOM-killed and the
  health check kept passing, so autoheal did not act. **No alert watches memory.** The nearest existing
  one is "worker hourly-cron log silence", which fires after 2 h. A failed launch pages through "run
  launch failing". A faster alert is a follow-up, not part of this change (`D-R8COST.2-2`).
- **Prod's balloon metric overstates need.** It is total minus *free*, so it counts file cache. Its 1.5 GB
  on the first day was the image pull: an `e2-small` in the soak showed the same 1.5 GB right after a pull,
  with only 250 MiB of process memory. Prod's peak since 2026-12-13 is 846 MiB *including* cache, after 25
  days without a restart, and even that is below the 967 MiB of an `e2-micro`.
- **Prod's slow rise is not explained.** That metric grew about 2.1 MB/day from 2026-12-13 to 2026-12-30.
  The proxy VM, which runs different code, grew 0.9 MB/day, so part of it is probably the shared OS. The
  metric cannot split process memory from cache, and the worker logs no memory figure. If all of the growth
  were process memory, an `e2-micro` would run out after about 230 days without a restart, starting from the
  soak's figures, or about 60 days if every byte prod uses today, cache included, were also needed. Every
  deploy restarts the worker.
- **Throttled CPU is slower, not broken.** With the burst budget spent, both vCPUs fall to about 15 %. A
  container restart then takes 79 s and a cold launch 18.5 s, against the worker's own 60 s limit. Prod's
  peak is about 0.08 vCPU; an `e2-micro` sustains 0.25.
- **Large account exports are the untested load.** `account.export` builds its zip in memory. All prod
  content together is about 66 MB today.

## Alternatives considered

- **`e2-small` (2 GiB, about $12.23/mo).** Also passes. It costs $6.12/mo more and leaves about three times
  the free memory. It is the next step up, and the choice if the operator would rather buy margin than
  watch for a stall.
- **`e2-medium` (4 GiB, about $24.46/mo).** Not tested: both smaller sizes pass.
- **Staying on `e2-custom-2-2048`.** The commitment that justified it is gone.

## Why three VMs, and could it be one?

The operator also asked: "why do we need 3 when perhaps even just 1 works fine?" This section is an
assessment only. Nothing in it is implemented or authorized here.

**Short answer.** The three are separate for security, not for capacity. Each VM is its own trust zone,
because a GCE VM has **one service account** and any container on it can get that account's token. The way
to one *always-on* VM is to make the other two exist only while a Review runs.

| VM | What it does | Why it is separate | Merging it saves / mo | Merging it risks |
| --- | --- | --- | --- | --- |
| **Worker** (`e2-micro` after this ADR, about $7 with disk) | Takes jobs from the queue, launches Reviews, runs the crons and billing | Holds the system database credential that bypasses tenant isolation, the run-token signing key, and the right to create Jobs. Accepts no inbound traffic except health checks. | about $7 (onto the proxy VM) | The process that handles sandbox traffic could reach the system credential, and the worker could reach the provider key. Every worker deploy would cut off running Reviews. |
| **Egress proxy** (`e2-small`, about $13 with disk) | The sandbox's only route to the model provider. Adds the provider key and meters every call | Root `AGENTS.md` gotcha 3: provider keys live only in the proxy, never in the model's process. ADR-138 already cut it to one VM. | about $13 (onto the sandbox node) | Puts the provider key and the spending meter one container escape from the model's process. |
| **Sandbox node** (GKE, `e2-medium` + 40 GB, about $28) | Runs the model's process for each Review | The model reads untrusted text, so its machine holds no operator secret, has no NAT and no default internet route, and adds AppArmor and uid separation. ADR-140 refused to host the worker here because it "would mix trust zones". | about $21 for all three on one `e2-medium`, if they fit (not tested) | The model's process would share a machine with every secret in the system. The no-NAT rule would also have to go, because the worker needs the internet. |

Prod launched 37 run Jobs from 2026-11-02 to 2026-11-30 and none since (cluster audit log, read
2026-12-30), so the sandbox node sat idle for all of December.

Options that keep every isolation rule:

| Option | Saves / mo | What gets slower or weaker | Work | Verdict |
| --- | --- | --- | --- | --- |
| **A. Sandbox node only while a Review runs** | up to about $28 | The first Review after an idle spell waits an estimated 2–4 min for a node, against the 15 min stuck-provisioning limit. A zone stockout would block Reviews. | Medium. GKE does not empty a cluster's only pool by itself, so the worker would resize it: a wider IAM grant, an idle timer and a "starting" state in the UI. `D-COST.1-3` (b) is parked until such a design exists. | **First** |
| **B. Proxy on Cloud Run, one instance at most, scaling to zero** | about $13 | The first call after idle is slower. The research-limit tracker lives in process memory, so it must move to Postgres or the instance must stay up for the whole run. | Medium. ADR-122 rejected Cloud Run on high-availability grounds, which ADR-138 has since given up. The operator rejected switching the proxy off on 2026-10-20 (`D-COST.1-3` (e)), so this needs a new ruling, its own ADR and a metered proof. | **Second** |
| **C. Spot sandbox node** | about $15 (Spot price not checked) | Google can take the node back with 30 s notice and kill a paid Review midway. | Small | **No.** A saves more without that risk. |
| **D. Smaller sandbox node** | about $12 | The idle node already holds 1.4 GiB that cannot be evicted. An `e2-small` has 2 GiB and GKE reserves part of it, so no Review would fit. | — | **Not possible** |

**Recommendation.** Keep the three separate. Do A, then B. The worker would then be the only always-on VM, for
about another $40/mo saved. Merging machines instead saves at most $21/mo and gives up the isolation that
protects customer data and the provider key.

## Revisit trigger

- `MemAvailable` on the prod worker falls below 25 % of RAM, the VM stalls, or the dead-worker alert fires:
  move to `e2-small`.
- A run launch from the VM takes more than 30 s, or logs a launcher timeout.
- `account.export` starts handling accounts of more than about 100 MB.
- The operator rules on option A or B in the assessment above.

## Dated note — 2026-12-30 (applied on prod)

The `e2-micro` worker VM went live at 10:28:33Z, and both hourly jobs ran on it. The R6FIX.60 release replaced the
VM at 11:27Z, so the 24-hour check runs from there. `D-R8COST.2-1` stays open until that check is done.
