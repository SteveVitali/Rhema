# Run ledger — R8COST.2 (worker VM size, and the three-VM question)

Harness: claude-code/claude-opus-5-6/subagent
Skills: none (coordinator-directed session; build-memory's `adr-index` script regenerated the ADR index)
Started: 2026-12-30
Closed: 2026-12-30
Spec: ADR-141 (decision record; run-time insert from the operator's cost-audit request, no ticket file)
Base: `main`
Branch: `stevenvitali/cost-worker-vm-size` (PR #453, draft)
Authority (operator, verbatim, relayed by the cost-audit session):
- 2026-12-30 — "Rhema's worker VM should be shrunk to smallest possible size, and why do we need 3 when perhaps even just 1 works fine?"

## Deferrals read

`docs/tickets/DEFERRALS.md` was read at the start.

- **Read, unchanged:** D-R8COST.1-1 (first organic Review from the VM: still open, no prod run has launched
  since 2026-11-30), D-COST.1-3 (b) and (e) (sandbox node on demand, proxy off: assessed in ADR-141, not
  started).
- **Opened:** D-R8COST.2-1 (prod apply), D-R8COST.2-2 (an alert that catches a stalled worker sooner than
  2 h).

## What changed

- `infra/config/stages.ts`: `WORKER_VM.machineType` `e2-custom-2-2048` → `e2-micro`. The field is shared by dev,
  preview and prod; only prod runs the VM worker by default.
- `infra/config/stages.test.ts`, the expectation that pins it: `{ machineType: "e2-custom-2-2048",
  bootDiskSizeGb: 10 }` → `{ machineType: "e2-micro", bootDiskSizeGb: 10 }`.
- `scripts/live/worker-soak.mjs`: `--cold-boot reset|recreate|none`, and boot time measured from the boot
  command to the worker's own ready line.
- `docs/ops/worker-vm.md` § Machine size, with the prod apply plan; ADR-141.

## Errors owned by this run

- **One soak boot discarded.** A mistaken first start reset the preview VM 17 s before the intended reset,
  while it was unpacking the worker image. The half-written image crash-looped until autoheal rebuilt the VM
  about 2 min later. Any size would do the same. The arm was repeated with one reset and passed.
- **The driver's first `recreate` mode waited forever.** It expected a new instance id, but a MIG recreate
  can keep the id and replace only the disk. Fixed: readiness is a ready line logged after the command.
- **`e2-micro` missed its 06:20Z cron line** because the 500 MB ballast test was starving the VM at that
  moment. It was not seen
  before teardown, so D-R8COST.2-1 checks it on prod.

## Verification

- **Soak:** `docs/build/reports/2026-12-30_R8COST.2/` (`soak-results.md` first). Three gaps are recorded there and
  in ADR-141: the :20 cron line was not seen on `e2-micro`, prod's slow memory rise is unexplained, and a
  starved VM stalls while its health check passes.
- **Prod preview (read-only):** worker template replaced, worker MIG updated, 204 unchanged (`prod-preview.txt`).
- **Local:** infra and `scripts/live` tests, 23 files and 311 tests green; lint on the changed files; Pulumi
  typecheck; append-only; conflict-marker, never-cookies and demo-corpus gates; gitleaks on the staged diff.
- **CI on `eff1b795`** (run 52698766604): unit 638 files passed and 3 skipped, which the integration job covers;
  integration, contracts and image builds green. `public-safe` red on one Vite advisory
  (GHSA-p4f5-76q4-ffq7) this change does not touch; PR #454 owns it.
- **Not run:** the full suite locally (stopped at about 26 %, to free the machine), a paid Review, a large
  `account.export`, and three mount-isolation checks that skip themselves on GitHub's runners.

## Preview

Owned stack `pr-453`: up 05:19Z, teardown started 06:50Z, `destroy` complete 08:49Z, orphan sweep CLEAN, `rm`
done (`teardown.txt`). About $1.20 by list prices, not yet billed; $0 inference. `up` again needed the shared
`ciPreviewSweepBucketsList` role imported by hand (second note of F-R7UX.1-1); the workaround was not committed.
