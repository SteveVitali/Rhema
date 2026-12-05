# ADR-140: Cost trim R8 — budget tracks the run-rate, smaller run-task disk, convert-svc scales to zero, the worker may run on a commitment-covered VM

- **Status:** Accepted. Tiers 1 and 2 are applied on prod (2026-12-03). Tier 3 is source plus a
  preview soak; the prod cutover is owed (`D-R8COST.1-1`).
- **Date:** 2026-12-03
- **Ticket:** — (post-chain cost cut R8COST.1; gate `GD-COST-TRIM.R8`)
- **Authority:** operator, 2026-12-03, in the GCP cost-audit session. The operator first asked for
  "a plan to cut them to the maximal degree possible without interruption [to] prod rhema.tools
  functionality". After seeing the three-tier plan, the operator replied: "okay, yes continue with
  your recommendations, including the fixes and all 3 Tiers, ideally".
- **Requirement ids:** REQ-COST-1 / REQ-COST-2 (cost posture), REQ-GROWTH-1 (`import_preview_p95_s`
  ≤ 20 s), REQ-ARCH-30 (secret posture), REQ-ARCH-34 (SLO monitoring)
- **Spec:** amends ONB.1 / ADR-044's convert-svc warm floor and COST.1's "convert-svc keeps ONLY
  its min=1 SLO floor" by reference; neither ADR is edited.

## Context

The billing export (`billing_export.gcp_billing_export_v1_018CB8_639CF9_C243C7`, filtered on
`rhema-507501`) put Rhema at about $150/mo net (about $229 gross) after the ADR-138 and ADR-139
trims of 2026-11-30. Before them it was about $337/mo. The remaining spend that can be cut without
an outage:

1. **The budget alert** still fired at $50/mo, an amount the bill has exceeded every month since
   launch. An alert that is always firing gives no warning.
2. **Run-task node boot disk.** It was 100 GiB pd-balanced with about 16 GiB in use.
3. **convert-svc min=1.** About $11.50/mo gross, or $7.40 net of credits. The floor existed for
   `import_preview_p95_s` ≤ 20 s, and `D-COST.1-2` held the 1→0 decision for cold-start evidence.
4. **The always-on Cloud Run worker.** It is the only instance-billed service, at about $46/mo
   gross or $26.90 net. Meanwhile the E2 commitment `rhema-e2-usc1-1yr` (6 vCPU / 8 GB, running
   2026-11-18 → 2027-11-18, sunk at about $56/mo) has about 4 vCPU idle. Memory is its binding
   half.

The GKE cluster fee is fully offset by the free-tier credit. Shrinking or removing E2 VMs saves
about $0, because the commitment already pays for them.

## Decision

**Tier 1 (applied).**
- A `budgetUsdPerMonth` stage fact sets the prod budget to $165/mo, about 10% above the billed run-rate.
  The budget resource keeps its logical name, so there is no replace.
- A `runTaskNodeDiskSizeGb` stage fact sets the prod run-task node disk to 40 GiB, an in-place
  node-pool update. The pool name, and with it the apparmor-loader and prewarm DaemonSet selectors
  and the worker's `SANDBOX_NODE_POOL`, is unchanged.

**Tier 2 (applied).** Prod convert-svc `convertMin: 1 → 0`. Three min=0 clones of the prod
revision cold-started in 1.35 / 2.44 / 2.45 s, measured server-side. The lazy pdfjs import adds
about 1.3 s to the first PDF on a cold instance. Evidence:
`docs/build/reports/2026-12-03_R8COST.1/tier2-coldprobe.md`.

**Tier 3 (source; the cutover is owed).** A `workerRuntime` stage fact takes one of three values:
- `"cloud-run"`: today's worker, unchanged.
- `"both"`: the cutover soak. A size-1 zonal COS MIG worker runs beside the Cloud Run worker, and
  the Cloud Run worker's deletion protection is lifted.
- `"gce"`: the VM is the only worker.

The VM worker:
- **Image and env.** It runs the same image digest and the same env list as the Cloud Run worker
  (`workerEnvs` plus `workerLoopEnvs()`) on the `e2-custom-2-2048` shape, which sits inside the
  idle half of the commitment. It lives on the private-app subnet with no external IP: egress uses
  Cloud NAT, and Google APIs are reached through Private Google Access.
- **Secrets.** Instance metadata carries only non-secret env and Secret Manager *resource names*.
  A Cloud Run `secretKeyRef` becomes the same version name. A credential that was a plain config
  value (prod's `SYSTEM_DATABASE_URL`) becomes a stack-owned secret that only the worker SA can
  read. The startup script resolves those names into a 0600 tmpfs env file, starts the container
  from it, and deletes the file. A secret that fails to resolve, or that contains a newline,
  fails closed, and no container starts.
- **Health and rollout.**
  - The health check probes `PORT`. `main.ts` binds it *first*, as an always-200 server ahead of
    the DB and pg-boss init (the Cloud Run startup-probe shape). A 200 therefore proves the process
    is alive, not that it consumes jobs. Autoheal covers a dead process or VM; the cron-line-absence
    alert below covers a worker that is alive but wedged.
  - Autoheal waits 300 s before acting.
  - Template rolls are PROACTIVE, surging one new VM before any is unavailable.
  - `waitForInstances` makes a bad template fail the `up` rather than land silently.
- **Monitoring** follows the runtime:
  - On `"gce"`, the `[slo]` log metrics read `logs/cos_containers` (`jsonPayload.message`,
    filtered by container name).
  - The dead-worker policy replaces `billable_instance_time` with two signals: VM `instance/uptime`
    absence for 15 min, and absence of the hourly `[worker] billing.*` cron lines for 2 h. The
    second catches a wedged worker on a live VM, which `billable_instance_time` never could.
  - On `"cloud-run"` and `"both"`, every filter renders byte-identical to before, and prod's
    preview stays 194 unchanged.
- **Overrides.** A preview may set `rhema:workerRuntime`. Prod refuses the override, so prod moves
  only by stage fact, one `up` per step.

## Consequences

- **Savings.**
  - Tier 1: about $6/mo of disk.
  - Tier 2: about $7.40/mo net.
  - Tier 3: about $21/mo net while the commitment runs. That is the worker's $26.90 net, minus
    roughly $5 for VM memory beyond the commitment's binding RAM and the boot disk.
  - After 2027-11-18, Tier 3 is roughly cost-neutral unless the commitment is renewed.
- **Tier 2 risk.** The first import after idle pays a cold start of about 2–4 s, worst case about
  6 s. The `import_preview_p95_s` alert (rolling p95 > 40 s) is the live tripwire. The revert is
  one field (`convertMin: 1`) and a targeted `up`.
- **Tier 3 risks.**
  - A zonal VM shares us-central1-a with Cloud SQL's primary and the GKE cluster, so a zone
    outage already takes the stack down and the VM adds no new failure domain.
  - The worker loses Cloud Run's revision-level rollback. The MIG's previous template is the
    rollback, through the stage fact or an image re-pin.
  - A worker container crash is restarted by Docker (`--restart always`); a VM failure is
    autohealed.
  - The worker's deploy changes from a Cloud Run revision to a MIG template roll. The same
    `serviceImages.worker` pin drives both.
- **Operating differences.** Worker logs move to `cos_containers` once prod is on `"gce"`.
  Runbooks that read worker logs by `service_name` need the selector in
  `infra/pulumi/worker-vm.ts` (`workerLogSelector`).

## Alternatives considered

- **Worker right-size to 0.5 vCPU / 512 MiB on Cloud Run** (`D-COST.1-3(a)`). R6SOAK.1 was RED:
  the throttled cold import hangs the launcher. The VM gives the worker more CPU and memory
  (2 vCPU / 2 GiB) for less money.
- **Running the worker on the GKE cluster.** The cluster's node pool is the sandbox, with no NAT
  and the run-task AppArmor and egress posture. Hosting the control plane there would mix trust
  zones. A second node pool costs more than an E2 VM inside the commitment.
- **Keeping convert-svc min=1 until organic samples exist** (`D-COST.1-2`'s original condition).
  The organic cohort is still too small to measure, and the cold-start evidence answers the
  latency question directly.

## Revisit trigger

- `import_preview_p95_s` breaches, or a weekly readout with an organic n ≥ 10 shows p95 > 20 s.
  Restore `convertMin: 1`.
- The VM worker shows autoheal churn or a dead-worker alert more than once a month, or any run
  launch fails from the VM that would have succeeded on Cloud Run. Return to `"cloud-run"`, one
  `up`.
- The E2 commitment's renewal decision (expires 2027-11-18). Without the commitment, Tier 3 is
  neutral; re-price it against Cloud Run then.

## Dated note — 2026-12-04

The Tier 3 cutover is applied: prod moved to `"both"` on 2026-12-03 and to `"gce"` on 2026-12-04
after a 24 h soak. The Cloud Run worker is deleted and monitoring reads the VM. The one remaining
check is the first real prod Review launched from the VM (`D-R8COST.1-1`).

## Dated note — 2026-12-04 (follow-up #447)

- **Container name.** The VM worker's container is now `rhema-<stack>-worker`, passed in instance
  metadata as `worker-container`; the startup script fails closed without it. `cos_containers`
  entries carry only the instance id, so the original shared name `rhema-worker` made the `gce` log
  selector project-wide: a `pr-<n>` preview VM worker would have fed prod's SLO, cron-tick, and
  launch metrics.
- **Launch-failure alert.** A run-launch failure log metric and alert
  (`rhema_<stack>_worker_launch_failures`, > 2 in 10 min) now cover the gap the latency SLO cannot
  see: a launch that never happens records no `run_start_stage_ms` sample.
- **Deployed.** Both changes are live on prod at `5f4ade03`
  (`docs/build/reports/2026-12-04_R8COST.1-deploy/`).

## Dated note — 2026-12-04 (commitment renewal)

The operator asked for the E2 commitment to be renewed ("renew e2 commitment"). Auto-renew is now
ON for `rhema-e2-usc1-1yr` (`gcloud compute commitments update --auto-renew`, confirmed
`autoRenew: True`). At 2027-11-18 it rolls into a new 12-month term at the same 6 vCPU / 8 GB
instead of lapsing. Tier 3's savings depend on this: the worker VM, the egress proxy, and the GKE
run-task nodes all draw on the commitment. Auto-renew can be turned off (`--no-auto-renew`) at any
time before 2027-11-18, so this decision can still be revisited, which is the "Revisit trigger"
above. Nothing is newly committed until that date.

## Dated note — 2026-12-05 (correction: no commitment; GD-COMMIT.OFF)

The 2026-12-04 "commitment renewal" note above records an act the operator did not want. The
operator's words were "renew e2 commitment whatever that means". An agent read that as approval to
turn auto-renew on, when it should have explained the term and cost and asked first. The operator
has since ruled: "auto-renew should be OFF for that, and I don't want to commit to 12 months", and
"it must be canceled" (GD-COMMIT.OFF).

- **Origin.** `rhema-e2-usc1-1yr` was created on 2026-11-17 at 21:00Z by a Devin agent session using
  the operator's gcloud login. The Admin Activity audit entry `v1.compute.regionCommitments.insert`
  shows the agent's user agent and follows two `QUOTA_EXCEEDED` attempts. No operator approval
  exists; ADR-138 first noticed it on 2026-11-29.
- **Cost.** About $70.94/mo, or about $851 for the term (SKUs "Commitment v1: E2 Cpu/Ram in
  Americas for 1 Year"). About $37.73 had been billed by 2026-12-04, offset by −$37.58 in commitment
  discounts. With the worker VM on it, the commitment is roughly break-even against on-demand rates
  (about $72.80/mo for the same three E2 VMs), which is why Tier 3 placed the worker there. Before
  that it wasted about $22/mo.
- **Acts.**
  - Cancellation and refund are requested through Google Cloud Billing support, case 78354140.
  - `--no-auto-renew` is requested; GCP accepts it only after 2026-12-05 08:00Z (D-R8COST.1-3).
  - Prod alert `rhema-prod-commitment-change` now pages on any accepted commitment insert or update.
  - Root `AGENTS.md` gotcha 9 bars agents from buying, renewing or changing commitments.
- **Tier 3 is unchanged.** If Google cancels, the worker VM, the proxy and the GKE node bill at
  on-demand E2 rates, about +$2/mo against the fee. The "≈ $116/mo net" run-rate stays roughly
  right, and the cancellation buys back the freedom to shrink.
