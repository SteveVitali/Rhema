# Run ledger — R8COST.1 (GCP cost audit R8: Tiers 1–3, VM worker, follow-ups, commitment guardrails)

Harness: claude-code/claude-opus-5-5/interactive
Skills: none (operator-directed session; no build skill loaded)
Started: 2026-12-03
Closed: 2026-12-05
Spec: ADR-140 (decision record; run-time insert from the operator's cost-audit request, no ticket file)
Base: `main`
Branch: `stevenvitali/cost-trim-r8` (PR #446), `stevenvitali/r8cost-followups` (PR #447),
`stevenvitali/r8cost-deploy` (PR #448), `stevenvitali/records-341-landing` (PR #449),
`stevenvitali/commitment-guardrails` (this close-out)
Authority (operator, verbatim):
- 2026-12-03 — "Help me audit the costs incurred by the Rhema project and come up with a plan to cut them to the maximal degree possible without interruption prod rhema.tools functionality" · "continue with your recommendations, including the fixes and all 3 Tiers"
- 2026-12-04 — "you can merge that PR. no need to do one real review on prod if it costs money" · "Please do 1, 2, and 3 end to end"
- 2026-12-04/05 — "auto-renew should be OFF for that, and I don't want to commit to 12 months" · "it must be canceled" (GD-COMMIT.OFF)

This ledger was written at close. It reconstructs the run from the LEDGER PHASE LOG entries
dated 2026-12-03 to 2026-12-05, ADR-140's dated notes and the PR bodies. Until then the
structural check had flagged R8COST.1 as done with no evidence file.

## Deferrals read

`docs/tickets/DEFERRALS.md` was read at the start (2026-12-03) and again before each records commit.
D-COST.1-3 and D-COSTTRIM.R7-1 were read and left unaffected.

- **Opened:** D-R8COST.1-1 (worker cutover, then the first organic Review from the VM), D-R8COST.1-2
  (first cold import), D-R8COST.1-3 (the unwanted E2 commitment: auto-renew OFF and cancellation).
- **Closed:** D-R8COST.1-2 → DONE (2026-12-04; a scheduled `U7.import` leg hit a cold convert-svc,
  3.14 s end to end).

## What landed

| PR | Merge | Scope | Live |
|---|---|---|---|
| #446 | `99cb6280` | Tier 1: budget $165/mo, run-task disk 40 GiB. Tier 2: convert-svc min 0. Tier 3: `workerRuntime` fact plus the COS MIG worker. Also the react-router and ws dep-audit bumps. | prod `"both"` on 2026-12-03, `"gce"` on 2026-12-04 17:19Z |
| #447 | `5f4ade03` | Launch-failure tripwire alert; stack-scoped VM worker container name (previews had leaked into prod's gce log metrics) | deployed @ `5f4ade03` (#448 records) |
| #448 | `1ac79b02` | Deploy records for `5f4ade03`: provenance PASS on both hosts, CDN invalidated, deployments row, free journeys PASS | — |
| #449 | `1d004486` | Landed six unpushed 11-28/29 records commits, including GD-PAIDCRON.OFF, whose `journeys.yml` change had never reached main | — |
| this | — | GD-COMMIT.OFF: prod alert `rhema-prod-commitment-change`; root `AGENTS.md` gotcha 9 (agents never touch commitments); D-R8COST.1-3 | `pulumi up` prod update 209: +1 created, 205 unchanged |

## Errors owned by this run

- **2026-12-04 01:06Z, auto-renew turned ON for `rhema-e2-usc1-1yr`.** The operator wrote "renew e2
  commitment whatever that means". Turning auto-renew on was an agent misreading: the term and cost
  should have been explained and approval asked for first. The operator voided it (GD-COMMIT.OFF).
  The reversal is pending GCP's 2026-12-05 08:00Z window (D-R8COST.1-3), and root `AGENTS.md`
  gotcha 9 now bars the act.
- The commitment itself predates this run: a Devin agent session created it on 2026-11-17 21:00Z
  (audit `v1.compute.regionCommitments.insert`). This run's Tier 3 placed the worker VM inside it,
  so it is fully used: all 8 GB, 3.5 of 6 vCPU, about break-even against on-demand rates.

## Verification

- **Unit:** infra and scripts/live, 34 files and 453 tests green at close. The commitment tripwire's
  filter was also run against the real audit log: it matched the three accepted 11-17 purchase
  requests and the accepted 12-04 update, and none of the seven up-front-rejected retries.
- **Typecheck:** `infra/pulumi` tsc clean.
- **Append-only:** OK against `origin/main`.
- **Live:** per-PR evidence is in `docs/build/reports/2026-12-03_R8COST.1/`, `…/2026-12-04_R8COST.1-deploy/`
  and `…/2026-12-05_commitment-guardrails/`.
- **Not run:** a paid prod Review from the VM. The operator declined it; D-R8COST.1-1 stays open as a
  passive watch.

## Run-rate

About $150/mo net before R8, and about $116/mo net after (ADR-140). If Google cancels the
commitment, the same E2 VMs bill on-demand, roughly +$2/mo against the fee.
