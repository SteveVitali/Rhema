# R8COST.3 — the prod sandbox node runs only while a Review does

Harness: claude-code (claude-opus-5-6)
Base: `main` @ `9633f5063903a0a64a7a7234efc94594cdf82d9f` · PR #460 (draft)
Ticket: `docs/tickets/346_R8COST.3__sandbox-on-demand.md` · Decision: ADR-142

`docs/tickets/DEFERRALS.md` was read first. D-COST.1-3 (b) is the parked item this builds; it stays open until prod
runs it. Nothing else there was unblocked.

## What changed

| Part | Where |
|---|---|
| The pod waits for its node; "do not evict" | `packages/live-clients/src/node-ready.ts`, `k8s-launcher.ts` |
| Pool 0 to 1 on prod, preview-only keys | `infra/config/stages.ts`, `infra/pulumi/compute.ts`, `index.ts` |
| Slow starts read apart | `packages/orchestrator/src/slo.ts`, `apps/worker/src/env.ts`, `main.ts` |
| Two alerts | `infra/pulumi/monitoring.ts` |
| Wording | `packages/ui/src/run-card.tsx`, `apps/web/src/copy.ts`, `dossier-labels.tsx`, `dom-contract.ts` |
| The 5-minute figure, used by the wording and the weekly limit | `packages/contracts/src/domain/durations.ts` |
| Cost read says "at most" for a pool that can empty | `scripts/live/billing-read.mjs` |

Already there, so not added: the failed-start notice. `failProvisioningRun` (R6FIX.60) queues it for both ways a run
can die in `provisioning`.

## Why the pool is updated and not replaced

- **Provider source** (terraform-provider-google-beta `6a9e0f0ba0f123402036a8b34ae4cc86163d2a27`, the upstream of
  the pinned Pulumi provider 8.41.1), `resource_container_node_pool.go`: `autoscaling` is optional and has an update
  path; `node_count` is optional and computed, so leaving it out changes nothing by itself; only
  `initial_node_count` forces a new pool, and the program never sets it. A test pins that.
- **Local plan comparison.** The program ran with mocked resources on `main` and on this branch. No stack was read.

| Stack | Difference from `main` |
|---|---|
| prod, 205 → 207 resources | node pool: `nodeCount` gone, `autoscaling` 0 to 1 · worker VM template: one environment variable · two new alert policies |
| plain preview | one new alert policy |
| preview with both keys | one zone, `e2-medium`, 40 GB, 0 to 1 nodes, GKE version pinned on the cluster and the pool |

Mocks compare inputs, so they can't prove what a real plan will say. The prod preview has to.

## Where the design was off

- GKE's 30-minute pause between tries is documented for quota errors. The design gave it for a zone without capacity.
- The pool can't empty on GKE 1.36: a minimum of 0 alone leaves the last node up. So the pool change is safe to
  deploy before the upgrade.
- On 1.37 turning the setting on is not enough either: the running autoscaler ignores it until the control plane
  restarts. The same goes for turning it off. The rehearsal found this.
- The rehearsal's first explanation was wrong. It blamed the default autoscaling profile, because GKE's own pods use
  54% of an `e2-medium` and the pool emptied right after the profile was changed. Putting the default profile back
  showed that the restart was the cure.
- The design doesn't mention that a failed run's Job stays `Pending` for up to six hours and keeps asking for a node.
  The runbook covers it.

## Checks

Run on this Mac, on the touched packages:

- Tests: node-ready 7, launcher 24, AppArmor 6, SLO 35, stages 46, monitoring 32, compute 46, run card and
  dossier surfaces, copy, DOM contract, run-state parity, demo effects, worker env, contracts, and all of
  `packages/security-checks` (222).
- Lint and typecheck of contracts, orchestrator, live-clients, ui, web, worker, security-checks and infra, and the
  separate `infra/pulumi` typecheck.
- `check:dom-contract`, `check:spa-budget`, `check:spa-entry-graph`, `check:protocol-markers`, append-only, gitleaks
  on the staged diff.
- The bundle budget holds. Its warning about the entry size is the standing one (+33.8 kB recorded on 2026-11-26,
  +34.0 kB now).

Left to CI: the full suite, the server-Postgres tests, image builds, browser legs and the remaining `check:*` gates.

## Rehearsal on a preview (2027-01-02, `pr-460`)

Full record: `docs/build/reports/2027-01-02_R8COST.3-rehearsal/rehearsal.md`.

| Point | Result |
|---|---|
| 1. Pool empties by itself and stays empty | **Only after a control plane restart**, for which the profile change is used. Then eight times out of eight, and empty for 30 minutes with nine system pods waiting |
| 2. Five starts from zero | Pass: 1 min 47 s to 3 min 31 s. `wait-for-node` really waited twice, 9 s and 15 s. AppArmor refused none of these, and one later start, which began on the retry 13 s on |
| 3. Two Jobs share one node | Pass |
| 4. A Job longer than the delay keeps its node | Pass: 12 minutes against a 1-minute delay |
| 5. Network in the first seconds | Pass: no public access from a new node's first 0.15 s, in every try |
| 6. The real Review | **Fail.** Running 1 min 53 s after the click, then failed in its first phase: the model provider refused the preview's key (HTTP 401). $0. Not retried. The waiting line was in a closed panel, so not on screen |
| 7. The no-machine alert | **Unproven.** Two attempts to cause a real autoscaler error gave none, so the filter has never matched one |
| 8. Output of the settings check | Recorded in the runbook |
| 9. Undo | Pass, but it needs the restart too: about 5 minutes, and the node comes back by itself and stays. A node by hand takes 86 s |

**Still not proven:** a Review that delivers after a start from zero, the no-machine alert, and the prod steps. D-R8COST.3-1 stays open for
the first, D-R8COST.3-2 for the second.

The test account was given 900 credits by running the ledger's own audited grant function in the preview's migrate Job,
the same Job that `seed-invite` uses.

## The wait, made visible (2027-01-02, after the rehearsal)

Operator, 2027-01-02T17:24:07Z, relayed by the coordinating session: "yes you can retry ... and add visible getting machine ready message. i approve 2.-4, continue". It covers this change and one retry of the
real Review on a new preview, $3 at most. **The retry has not started.**

| While the run waits for its machine | Before | Now |
|---|---|---|
| The page's lock banner | "A review run is reading the frozen draft — editing is locked until it finishes." | "Getting a machine ready. This can take up to 5 minutes. Editing is locked until the run finishes." |
| The status under the title | "Running" | "Starting" |

- **How it knows.** The editor's lock now carries `starting` while the run is `provisioning` (`editorLockForRuns`, read
  by the api's document route). A run that will write a draft gets the same line, because the old one was wrong there too.
- **How it changes by itself.** The page already asks for the lock every 10 seconds, and that poll swaps the banner. On
  the signed-in app the run's own events also refetch the page, which updates the status. On a phone page the banner
  changes, and the status waits for the next page load, as it always has.
- **Tests for that:** the 10-second timer alone swaps the banner (`page-collab.dom.test.tsx`), and on the whole page the
  run's state event changes both the banner and the status (`editor.dom.test.tsx`). Neither reloads anything.
- **Deploy order does not matter.** An older api sends no `starting`, and the banner then reads as before.
- The status also shows in the project list, so a waiting project reads "Starting" there, still under "Running".
- It has not been seen in a browser yet. The retry's preview is where that happens.

Checks, on the touched files only: 13 test files (240 tests), typecheck and lint of orchestrator, api-client, ui, api
and web, and `check:dom-contract`. All pass. Left to CI: everything else, including the bundle budget.

## Golden re-run

Skipped. The deploy of this change would count as protocol-affecting, because it touches the run launch path. The
operator's ruling of 2026-12-30T09:48:05Z applies: "no more paid quality tests, you can deploy without them though"
(`docs/ops/golden-rerun-rule.md`). No golden validation is claimed.
