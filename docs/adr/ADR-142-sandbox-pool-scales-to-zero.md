# ADR-142: The prod sandbox pool scales to zero; a start from an empty pool is an exception to the 45 s target

- **Status:** Accepted. Rehearsed on a preview. A delivered Review and the prod steps are still owed.
  The rehearsal (2027-01-02) added a control plane restart (decision 9). The open items are `D-R8COST.3-1` and
  `D-R8COST.3-2`.
- **Date:** 2027-01-02
- **Ticket:** 346_R8COST.3 (gate `GD-SANDBOX-DEMAND.R8`)
- **Authority:** operator, 2027-01-02, just before 07:52:28Z, in the GCP cost session: "yes, yes, and yes", to
  (1) the first Review after a quiet spell may take 2 to 5 minutes to start, and the work starts now instead of
  in February, including upgrading prod to GKE 1.37 by hand; (2) one real Review on a test copy, $3 at most.
- **Requirement ids:** REQ-COST-1 / REQ-COST-2 (cost posture), REQ-ARCH-2 (sandbox isolation), REQ-ARCH-34 (SLO review)
- **Spec:** amends §13.5 by a dated note (run start, gate resume). Carries out option A of ADR-141's
  assessment; ADR-140 and ADR-141 are not edited.

## Context

The sandbox node costs about $28 a month (`e2-medium` $24.46 and its 40 GB disk $3.93, billing export, two weeks
to 2026-12-28) and ran all of December without a single Review. ADR-141 named running it only during a Review
as the first step, with three obstacles. Two are gone:

| ADR-141 said | Now |
| --- | --- |
| GKE does not empty a cluster's only pool, so the worker would resize it, with a wider IAM grant and an idle timer | From 1.37.1-gke.3020000 GKE does it itself, behind a cluster setting with a delay of up to 3 hours. No new grant, no timer |
| The UI needs a "starting" state | It has one. It needed words |
| The first Review after a quiet spell waits for a node | Still true: an estimated 2 to 5 minutes, which the operator has accepted. The rehearsal measured 1 min 47 s to 3 min 31 s |

A new node also exposes a weakness that an always-on node hides. The run process makes its first network call
once and the Job is never restarted, while DNS and Google sign-in on a new node can come up after the run image.
On 2026-12-16 the DNS helper started 2 seconds after it. Such a Review would fail after 15 minutes.

## Decision

1. **The pool is 0 to 1 on prod**, as the stage fact `runTaskCluster.autoscale`. GKE owns the node count, and
   Pulumi sets only the limits. Dev and previews keep their fixed size.
2. **The run pod waits for its node.** An init container, `wait-for-node`, holds the run process back until the
   api's and Cloud Storage's names resolve and the pod's own Google sign-in works, for at most 5 minutes. It uses
   the same pinned image, so there is nothing else to pull. It runs as the harness uid under the same AppArmor
   profile, with no capabilities, no mounts and no secrets. The run image and its container do not change.
3. **The autoscaler never evicts a run pod** (`cluster-autoscaler.kubernetes.io/safe-to-evict: "false"`).
4. **A start from an empty pool is an exception to the run-start and gate-resume targets.** Both targets and their
   alerts stay as they are and read only starts that were sure to find a node. The others get their own weekly
   reading, `run_start_from_zero_latency_p95_s`, with a limit of 300 s, which never pages. "Sure to find a node"
   means some run was `running` within the three hours before, which is the cluster's delay.
5. **Real failures alert.** A run failed at the 15-minute limit pages on every stage. GKE failing to add a node
   pages where the pool scales to zero. The 15-minute limit does not change.
6. **The user is told.** While a run waits for its machine, the card says so and gives the 5-minute limit. It adds
   that nothing has been charged only if no phase has finished and no credits were spent, so a Review resuming
   after an approval never says it. Since the rehearsal the page's lock banner says it too, without the charge note,
   and the status under the title reads "Starting".
7. **A preview can take prod's shape** with `rhema:runTaskPoolShape: prod` and `rhema:gkeVersion`. Only previews
   accept them.
8. **The cluster setting and the 1.37 upgrade stay manual** (`docs/ops/run-task-pool.md`), because the pinned
   Pulumi provider has no field for the setting.
9. **Changing the setting is followed by a control plane restart** (added after the rehearsal). A running autoscaler
   ignores the setting, on or off, until it restarts. Changing the autoscaling profile to `optimize-utilization` is
   the restart we use: one command, about 4½ minutes, and that profile also removes an idle node sooner. To undo, turn
   the setting off and change the profile back, in that order.

## What the rehearsal showed

Preview `pr-460`, 2027-01-02, prod's shape on GKE 1.37.3. Details and times:
`docs/build/reports/2027-01-02_R8COST.3-rehearsal/rehearsal.md`.

- **The setting works only after a control plane restart.** For 37 minutes after it was turned on, GKE never considered
  the idle node. After a restart the node went every time: with the `optimize-utilization` profile seven times, about
  4 minutes after the last Job, and with the default profile once, about 13 minutes after. Turned off without a
  restart, GKE still removed the node. Turned off with one, the node came back by itself and stayed.
- **System pods do not bring a node back.** Nine of them waited without a node for 30 minutes and GKE added none.
- **`wait-for-node` is needed.** On two of five new nodes it held the run back for 9 and 15 seconds, and a probe on
  three nodes found DNS still down 10 seconds or more after the first container started. On a node that is already up
  it adds a second or two.
- **Network rules held from the first moment.** Jobs on three new nodes tried public addresses and got nowhere, from
  0.15 seconds after their first container started. The rules did this work themselves: on one of those nodes a control Job outside them reached two addresses that the
  sandbox Job, tested at the same time, could not.
- **A running Job keeps its node**: 12 minutes with a 1-minute delay, under `optimize-utilization`.
- **Not shown: a Review that delivers.** The one real Review started from zero nodes in 1 min 53 s, then failed in
  its first phase because the model provider refused the preview's key. It cost nothing, and the credit hold was
  released in full.
- **Most people would not see the waiting line.** It is on the run card, in the Timeline tab of the right-hand panel,
  which is closed by default. The page itself said "Running" and that a review was reading the draft. Changed the same
  day (decision 6).

## Consequences

- **Saving:** about $25 to $28 a month (estimate, from replaying prod's real Job times with a 3-hour delay).
- **At today's traffic most first Reviews will be slow ones.** September to November would have had 8 to 17 slow
  starts a month.
- **A Review now depends on the zone having an `e2-medium` free.** All ten node creations on prod since
  2026-09-17 worked. If one does not, the run fails at 15 minutes with a full refund and a notice.
- **A failed run's Job can keep asking for a node** for up to six hours, because nothing deletes it. The run
  process would be refused, and the cost is one idle node for a few hours. The runbook has the command.
- **Every start, warm or not, gains one short step**: the init container's own start. On a node that was already up,
  the run container started 3 seconds after its Job, and the step took one to two of them.
- **The applied change is in place.** In the provider, the node pool's `autoscaling` and `node_count` can be
  updated and only `initial_node_count` forces a new pool (terraform-provider-google-beta `6a9e0f0b`,
  `resource_container_node_pool.go`), and the program never sets that one. A plan that replaces the pool must
  not be applied: the loader, the pre-warmer and the worker select nodes by its name.
- **Turning it on or off interrupts the cluster's API** on and off for about 15 seconds. A Review that starts in those
  seconds could fail to launch. What a running one notices is untested, so the runbook asks for a quiet moment.
- **The setting reads back as changed even when it has no effect.** Only an empty pool, or the autoscaler's own status,
  shows that it works.
- **The alert for a node GKE can't add has never met a real error.** Two attempts to cause one on the preview failed.
- **Nobody is told if the setting gets lost.** The cost would go back to about $28 a month and nothing would
  break. The runbook says when to check.
- **No golden re-run.** The operator's ruling of 2026-12-30T09:48:05Z stands: "no more paid quality tests, you can
  deploy without them though". No golden validation is claimed.

## Alternatives considered

- **The worker resizes the pool.** It needs `container.clusters.update`, which has no narrower form, an idle timer
  and locking. GKE now does this without giving the worker more power.
- **Wait for the channel to reach 1.37 in February.** This was the design's own advice. The operator chose to start now.
- **Retry inside the run process.** That changes the run image, and with it what every Review runs on.
- **A small image only for the wait.** One more image to build, pin and pull on exactly the node that is slowest to start.
- **Raise the 45 s target or the alert threshold.** That would hide a real slowdown on a node that is already up.
- **A shorter delay.** One hour saves at most $1.40 a month more and makes more starts slow. Three hours also
  covers the longest pause seen between two attempts of one run, 104 minutes.

## Revisit trigger

- The pool stops emptying although the setting is on and the control plane has restarted since.
- Starts from zero take more than 5 minutes at p95 in the weekly reading.
- A zone stockout fails a real Review: allow the pool a second zone.
- Traffic grows until the node rarely sits idle for three hours: the saving is gone, so go back to one fixed node.
- The Pulumi provider gains the scale-to-zero field: move both steps into the program. It already has one for the
  profile. They stay together as manual steps because their order matters.
