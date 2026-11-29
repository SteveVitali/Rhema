# ADR-138: GCP cost trim — ZONAL Cloud SQL, one pinned direct-ip proxy VM, no GKE Managed Prometheus, bounded image retention

- **Status:** Accepted (source; the prod apply is owed — `D-COSTTRIM.R7-1`)
- **Date:** 2026-11-29
- **Ticket:** — (post-chain cost cut; gate `GD-COST-TRIM.R7`)
- **Authority:** operator, 2026-11-29, AskUserQuestion in the GCP cost-audit session
  ("#3–5 small cleanups", "#9 Rhema SQL single-zone", "#10 Rhema single proxy VM"; the operator
  also said Rhema prod Postgres HA is optional; delivery as one ready-for-review PR per repo).
- **Requirement ids:** REQ-DEP-3 (the HA posture this partly reverses), REQ-ARCH-2 (the sandbox's
  one-way egress, unchanged), REQ-ARCH-28 (backups/PITR, unchanged)
- **Spec:** reverses the SQL and proxy arms of `GD-HA.R6` (2026-10-20) and the ×2/ILB shape of
  ADR-122 (`GD-REMAINING.R6`); reshapes the BL-122 Artifact Registry cleanup (`285_R6FIX.22`);
  amends ADR-082's cost posture by reference (ADR-082 is not edited)

## Context

A GCP spend audit on 2026-11-29 (billing export, 7-day run-rate to 2026-11-28) put Rhema's project
`rhema-507501` at about $340/mo, including the preview/dev stacks that share it. The operator
ruled four Rhema items. (A fifth, Memorystore Redis → Postgres, is a separate change and ADR.)

1. **Cloud SQL REGIONAL** (`GD-HA.R6`, live since R6INF.1 on 2026-10-22) roughly doubles the
   instance and storage price: the audit measured about $51.1/mo against about $25.6/mo for ZONAL.
   The operator ruled prod Postgres HA optional.
2. **Egress-proxy HA** (ADR-122, live since R6INF.2 on 2026-10-24) is a 2-instance MIG behind an
   internal passthrough NLB. The forwarding rule `rhema-prod-proxy-fr-*` carries the per-rule
   minimum of about $18/mo. ADR-122's revisit trigger already anticipated this case: "if the
   operator rules the +$18/mo LB delta unnecessary (revert to size-1-with-autoheal …)". The second
   e2-small saves about $0, because the E2 commitment (below) already pays for it.
3. **GKE Managed Prometheus.** It was never configured in `compute.ts`, so GKE's defaults applied:
   managed collection on, plus the kube-state, cAdvisor, kubelet, DCGM and JobSet packages. Those
   bill as Prometheus samples (about $1.97/week, roughly $8.5/mo). Every alert policy, SLO and
   dashboard in `monitoring.ts` reads log-based metrics, Cloud Run or LB metrics, or uptime
   checks. None reads a Prometheus or GKE package metric.
4. **Artifact Registry.** The BL-122 policy kept every tagged version forever and pinned the 30
   most recent digests. Every deploy tags its images, so `rhema-prod` still grew without bound: on
   2026-11-29 it held about 38 GB, about 535 versions of which about 430 were tagged, the oldest
   from 2026-09-17. The currently deployed prod `api` digest was an **untagged** version, so a
   policy based on tags alone could never protect what is actually deployed.

**Unrecorded commitment (fact, no change).** The billing account holds a 1-year resource-based
commitment, `rhema-e2-usc1-1yr`: 6 vCPU + 8 GB of E2 in us-central1, 2026-11-18 → 2027-11-18. It
appears nowhere in this repo. Shared-core e2-small and e2-medium machines count fractional vCPU
against it, so its vCPU half was about 33% used (about 48 of 144 billed vCPU-h/day). The RAM half
is fully used. The commitment cannot be cancelled. Dropping to one proxy VM lowers E2 usage
further, but the VM itself saves about $0, because the commitment bills regardless. Size future
commitments from billed vCPU-hours, not machine shapes. Running more E2 vCPU work in us-central1
would use the capacity that is already paid for.

## Decision

1. **Cloud SQL → ZONAL** (`STAGES.prod.database.cloudSqlAvailabilityType: "ZONAL"`). The change is
   an in-place `settings.availabilityType` patch with one instance restart. The standby goes; the
   primary zone (`us-central1-a`, the same zone as the GKE cluster), the private IP, the 35 daily
   backups and the 7-day PITR window stay. A `pulumi preview` showing `+-` (replace) on
   `rhema-prod-postgres` aborts the apply, as it did for the original flip.
2. **One proxy VM on the direct-ip frontend, no ILB** (`egressProxyTargetSize: 1`,
   `egressProxyFrontend: "direct-ip"`, `egressProxyIpPin: true`):
   - The `proxy-vip` Address, the `proxy-be` RegionBackendService and the `proxy-fr`
     ForwardingRule are no longer declared, so the apply deletes them.
   - The template pins a reserved internal `proxy-ip` Address, auto-assigned. A pinned
     `networkIp` follows the instance through autoheal and template rolls: the pre-ILB prod shape
     ran this way from PRB.15 to R6INF.2.
   - **Consumers self-wire.** `rhema:proxyBaseUrl` is removed from `Pulumi.prod.yaml`, so the
     worker `ANTHROPIC_BASE_URL` (handed to run pods) and the api `EGRESS_PROXY_URL` (the DEF.2
     estimate pre-pass) both resolve through the existing `(proxyVip ?? proxyIp)!.address`
     fallback. The new address is in the Pulumi graph before the revisions roll, so no literal can
     dangle. That literal-dangling was the reason ADR-122 rejected reusing an address.
   - The sandbox NetworkPolicy (`10.8.16.0/20`) and the tag-based firewall rules already admit any
     private-app address on 8443, so nothing else re-points. The autoheal health-check prober
     ranges stay open.
   - **A pinned template rolls by RECREATE** (`maxSurgeFixed: 0`, `maxUnavailableFixed: 3`,
     `instanceRedistributionType: "NONE"` so the lone instance is never moved between zones;
     3 is the regional-MIG zone floor). The F-R7UX.8-1 SUBSTITUTE surge would need a second holder
     for the one IP, which is the F-R6INF.1-1 trap. The unpinned ILB posture keeps SUBSTITUTE.
   - New eval-time guard: `"direct-ip"` without the pin throws, because an ephemeral NIC with no
     VIP dangles every consumer. The `> 1` guard is unchanged. `stages.test.ts` now requires
     direct-ip ⇒ pinned ×1.
   - Dev and previews stay on the ILB posture. They are not part of this ruling.
3. **GKE monitoring**: `monitoringConfig { enableComponents: ["SYSTEM_COMPONENTS"],
   managedPrometheus: { enabled: false } }` on the `run-task-gke` cluster, for every stage. This
   is an in-place cluster update with no node recreate. Logging is unchanged, and the free
   `kubernetes.io/*` system metrics stay.
4. **Image retention** (`infra/pulumi/image-cleanup.ts`, a pure function with unit tests). KEEP
   always beats DELETE:
   - KEEP the 10 most recent versions per package (the operator asked for at least 10).
   - KEEP every digest this stack's own config pins in its own repo (`rhema:serviceImages`,
     `rhema:runTaskImageDigest`, `rhema:proxyImage`), matched by full version name with no
     condition on tag or age.
   - KEEP the `apparmor-loader` and `ops-alert-catcher` packages wholesale. Their deployed digests
     are pinned outside Pulumi config (`infra/k8s/apply.sh` and the catcher service).
   - DELETE untagged versions after 14 days and tagged versions after 30 days. Enforcement stays
     live (`cleanupPolicyDryRun: false`).
   - The same code applies to `rhema-dev` and to each `rhema-pr-<n>` repo, each with its own
     stack's pins.

Estimated saving: about $25.5 (SQL) + about $18 (ILB) + about $8.5 (Prometheus) + a few dollars of
storage, so about $50–55/mo. Verify with `scripts/live/billing-read.mjs` and the billing export a
week after the apply.

## Consequences

- **Availability.** A `us-central1-a` zone outage now takes Postgres down until the zone recovers
  or a PITR clone or restore lands in another zone (the R6OPS.1 drill measured an RTO of 579 s).
  Losing the proxy instance, or any proxy template roll, is a fail-closed egress outage of a few
  minutes until autoheal or RECREATE completes (the 2026-10-24 drill measured about 4 min to a
  healthy replacement). Runs that need the provider in that window error; nothing leaks.
- **Live transition (one `pulumi up --stack prod`).** Expect:
  - one Cloud SQL restart, with a writer-unavailable window of a few minutes. R6INF.1 measured
    about 8 min for the opposite flip, with worker `ECONNREFUSED` that recovered on its own;
  - the proxy MIG going 2 → 1 by RECREATE onto the new pinned IP;
  - new worker and api revisions carrying the new proxy URL;
  - the ILB resources and the `10.8.16.7` VIP deleted;
  - an in-place GKE monitoring update;
  - the AR policy update.

  Runs in flight when the proxy rolls lose egress, so apply in a window with no runs in flight.
  If the MIG briefly reports an IP-in-use create error while it shrinks 2 → 1, that is the resize
  racing the roll. It converges once the second instance is removed.
- **Rollback depth.** Rollback to a digest older than the 10-version window, older than 30 days and
  not currently pinned now means a rebuild from git rather than a repin. Deployed digests are never
  eligible.
- **Records.** `GD-HA.R6`'s SQL and proxy arms and ADR-122's ×2/ILB posture are superseded for
  prod by this ADR. Those records stay as written (append-only). D-R6INF.1-1 stays DONE as
  history. The owed live apply and its verification are `D-COSTTRIM.R7-1`.

## Alternatives considered

- **Keep the ILB with one backend.** This keeps the forwarding-rule minimum, which is the
  whole ≈$18. Rejected.
- **A fixed literal `proxy-ip` with `rhema:proxyBaseUrl` kept.** This works, but it needs a
  hand-verified free address in the subnet and keeps the dangling-literal failure mode alive.
  Self-wiring is strictly safer and also needs only one `up`.
- **Reusing the VIP literal `10.8.16.7` as the NIC pin.** The forwarding rule holds that address
  until the end of the same `up`, so the new instance races its deletion. ADR-122 rejected the
  mirror-image case for the same reason.
- **A MIG stateful internal IP** (`statefulInternalIps`). It is supported, but stateful MIGs
  constrain update and redistribution behavior, and the plain pin is the shape this repo has
  already run on prod. Rejected as more moving parts for the same guarantee.
- **AR: keep the BL-122 shape and only shorten the untagged window.** This saves almost nothing,
  because the growth is in tagged versions.
- **AR: protect deployed images by tag.** The deployed prod `api` digest was untagged, so a tag
  rule could not protect it. Pinning by digest can.

## Revisit trigger

Reopen if:

- a zone or proxy outage causes a user-visible incident the operator judges worse than the
  ≈$43/mo saving (restore REGIONAL and/or the ADR-122 ILB ×2: `git revert` + `pulumi up`; the
  order is in `docs/ops/proxy-ha.md`);
- GCP changes forwarding-rule or HA pricing;
- an alert, SLO or dashboard starts needing Prometheus or GKE package metrics;
- or a rollback is ever blocked by the image retention window.
