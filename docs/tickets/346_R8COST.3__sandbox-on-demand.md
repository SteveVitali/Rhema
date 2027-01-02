# 346_R8COST.3 — the prod sandbox node runs only while a Review does

Harness: claude-code (claude-opus-5-6) · run-time insert (operator approval, 2027-01-02)
Parent: R8COST.2 (ADR-141 option A) · D-COST.1-3 (b) · 343_R6FIX.60 (a start that fails is refunded)
Decision: ADR-142 · gate `GD-SANDBOX-DEMAND.R8`

## Authority

- Operator, 2027-01-02, just before 07:52:28Z, in the GCP cost session: **"yes, yes, and yes"**, to (1) the first
  Review after a quiet spell may take 2 to 5 minutes to start, and the work starts now instead of in February,
  including upgrading prod to GKE 1.37 by hand; (2) one real Review on a test copy, $3 at most.
- Operator, 2026-12-30T09:48:05Z: **"no more paid quality tests, you can deploy without them though"**. The golden
  re-run is skipped on this ruling.
- Operator, 2027-01-02T17:24:07Z, relayed by the coordinating session: **"yes you can retry ... and add visible getting machine ready message. i approve 2.-4, continue"**. It approves the visible waiting message
  (Scope 9) and one retry of the real Review on a new preview, $3 at most.

The ticket's run writes code, tests and records. Every cloud step is a separate act.

## Scope

1. **Safe start.** The run pod waits, with a limit, until DNS and Google sign-in work on its node. The run image and
   every isolation rule stay as they are.
2. **No eviction** of a run pod by the autoscaler.
3. **Pool size.** Prod 0 to 1 as a stage fact. Pulumi stops setting the node count, and the change applies in place.
4. **A preview with prod's shape**, on a chosen GKE version, through preview-only keys.
5. **Wording** on a run that waits for its machine, without the charge note on a resumed run.
6. **Alerts.** A slow start from zero never pages, a start that fails does, and so does GKE failing to add a node.
7. **The start target.** Slow starts from zero become a recorded exception; the 45 s and 60 s targets stay.
8. **Runbook** `docs/ops/run-task-pool.md`: the cluster setting, its check, the 1.37 upgrade, the undo.
9. **The wait is visible on the page itself** (added 2027-01-02, after the rehearsal). While the run is
   `provisioning`, the page's lock banner says a machine is being made ready and that editing is locked, and the status
   under the title says "Starting". Both change without a reload when the run starts.

Out of scope: the refund and hold fixes (343 and 344, live), the 15-minute limit, and the failed-start notice, which
343 already sends (`failProvisioningRun` in `packages/orchestrator/src/internal-api.ts`).

## Contract

- The init container has no secret, no mount and no capability, and never prints the token it checks for.
- The node pool is updated, never replaced: no `initialNodeCount`, no new name.
- With `autoscale` unset, a stage's cluster, worker environment and SLO queries are exactly what they were.
- Prod and dev refuse `rhema:runTaskPoolShape` and `rhema:gkeVersion`.
- "Nothing has been charged yet" appears only with no finished phase and no credits spent.
- The page never says a run is reading or writing a draft before the run has its machine.

## Verify

- `pnpm exec vitest run packages/live-clients/src/node-ready.test.ts packages/live-clients/src/k8s-launcher.test.ts`
- `pnpm exec vitest run packages/orchestrator/src/slo.test.ts infra/config/stages.test.ts infra/pulumi`
- `pnpm exec vitest run packages/ui/src/run-card.test.tsx apps/web/src/copy.test.ts` and `pnpm check:dom-contract`
- Scope 9: `packages/orchestrator/src/{cancel,project-state}.test.ts`, `apps/api/src/editor-routes.test.ts`,
  `apps/web/src/page.test.ts` and `apps/web/src/spa/{page-collab,editor}.dom.test.tsx`
- Preview: `D-R8COST.3-1`. Prod: `D-R8COST.3-2`.
