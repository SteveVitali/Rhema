# R6FIX.60 — runs that die in `provisioning` settle like any other failed run

Harness: claude-code (claude-opus-5-6)
Base: `main` @ `6e279c60d916f5dfa4d9479247cf1e1d410ba2e4`; rebased on `90ebaab2a843120826833009bea7870f8e2a11a4` (#453) with only
the records changed

## Reproduction (tests written first, unfixed code)

`packages/ledger/src/failed-start-settle.test.ts`: 19 of 20 failed. Account funded with 5000 credits, cap 840,
one committed phase of 300.

| Path | Case | Expected available / held | Unfixed |
|---|---|---|---|
| launch-SLO timeout | first start | 5000 / 0 + notice | 5000 / 0, no notice |
| launch-SLO timeout | resumed run | 5000 / 0 + notice | **4700 / 0**, no notice |
| three failed launches | first start | 5000 / 0 + notice | **4160 / 840**, no notice |
| three failed launches | resumed run | 5000 / 0 + notice | **4160 / 540**, no notice |

Two more defects showed up in the same code:

- The launch-failure path revoked the credential and then attempted the transition even when the pod's first
  heartbeat had already made the run live. The live run lost its credential and the job threw.
- A redelivered start job for a run that had already failed took the project's writer lock again before the
  transition refused it. A terminal run has no later edge to clear that lock.

## Fix

- `internal-api.ts`: `failRun` split into `failRunInTx` + `afterRunFailed` (same order, same behaviour); new
  `failProvisioningRun` = locked re-read + both halves.
- `stranded-sweep.ts` leg A and `provision.ts` `provisionRun` call it. `admitRun` checks for `queued` first.
- `failStep`'s terminal branch keeps its own copy (hot path, already correct).

## Checks

- New: 20/20 on PGlite; 2/2 on a throwaway local Postgres 18. With `for update` removed, both of the latter fail.
- Existing, unchanged: `stranded-sweep`, `provision`, `internal-api`, `finalize-wakeup`, `phase-loop`, worker
  `run-jobs`: 119/119. No existing expectation was edited. Full suites are left to CI.
- Not run: any deployed or paid leg (D-R6FIX.60-1).

## Notes for the operator

- **Golden rule:** treated as protocol-affecting, because the diff edits the run-dispatch path and the rule says
  "When in doubt, treat the deploy as protocol-affecting". No change to what a started Review produces is expected.
- **Runs already affected in prod are not repaired** by this change, and prod was not inspected.
- **Separate defect, not fixed here (F-R6FIX.60-1):** `packages/ledger/src/parked.ts`
  `sweepExpiredParkedRuns` releases the hold even when its cancel callback declined because the user had just
  approved the gate. A scratch test reproduced it: the live run's 840 hold was released, and a later 200
  `hold-delta` could never be released because `release:<run>` was already used.

Closed: 2026-12-30
