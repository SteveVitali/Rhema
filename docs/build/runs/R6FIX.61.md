# R6FIX.61 — the parked-run sweep never releases a live run's hold

Harness: claude-code (claude-opus-5-6)
Base: `stevenvitali/failed-start-refunds` @ `4d5a48b0eeac3815f9dfffffd806ea5b7c81a9f6` (PR #455)

## Reproduction (tests written first, unfixed code)

Five new tests failed and the eight existing ones in the same two files passed. Account of 1000 credits, 840 held:

| Case | Expected | Unfixed |
|---|---|---|
| Gate approved right after the scan | run `queued`, 160 available / 840 held | hold released: 1000 / 0 |
| Same, then a 100-credit top-up hold and the final release | 1000 / 0 | 900 / 100, stuck |
| Run already parked again with a new deadline | still `waiting_gate`, hold kept | run cancelled |
| One run moved on, another still expired | 1 swept | 2 swept |
| The worker's own handler, gate approved after the scan | 0 swept | 1 swept |

## Fix

`packages/ledger/src/parked.ts`: `sweepExpiredParkedRuns` re-reads each run under a row lock (state and deadline)
before it cancels or releases anything.

## Checks

- `parked.test.ts` 7/7, worker `ledger-jobs.test.ts` 6/6; no existing test edited.
- `parked-sweep-race-pg.test.ts` 1/1 on a throwaway local Postgres 18; it fails with `for update` removed.
- Build, typecheck and lint for ledger and worker. Full suites are left to CI. Nothing deployed.

## Notes for the operator

- **Golden rule:** not protocol-affecting on its own terms. The change is in the ledger's park-expiry sweep, not
  in "the run/dispatch path (protocol resolution, phase-default layering, URL policy freezing, delivery)".
- **Runs already affected in prod are not repaired**, and prod was not inspected.
- **Read, not tested, not changed:** unlike a user cancel, this sweep does not resolve the run's open gate, absorb
  the metered gap or settle a metered debit when it cancels a run.

Closed: 2026-12-30
