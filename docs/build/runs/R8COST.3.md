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

**Not proven anywhere yet:** a start from an empty pool, GKE emptying the pool, and the wording in a real browser.
These are D-R8COST.3-1 and D-R8COST.3-2.

## Golden re-run

Skipped. The deploy of this change would count as protocol-affecting, because it touches the run launch path. The
operator's ruling of 2026-12-30T09:48:05Z applies: "no more paid quality tests, you can deploy without them though"
(`docs/ops/golden-rerun-rule.md`). No golden validation is claimed.
