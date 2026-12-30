# R8COST.2 — worker VM size soak: results (2026-12-30)

Plan and pass rule: `soak-plan.md`, committed before any live run. Decision and table: ADR-141. Raw output:
`e2-micro.txt`, `e2-small.txt`, and the two `*-boot-memory.txt` files.

**Verdict: `e2-micro`, with one gap.** It met rules 1 to 4 on every planned run. Rule 5 is half met: the
06:05Z `billing.period-tick` line arrived, the 06:20Z `billing.auto-reload` line did not.

Departures from the plan:

- **Rule 5 gap.** The 500 MB ballast run was starving the VM at 06:20Z, and the preview was torn down
  before the next :20. `D-R8COST.2-1` checks both lines on prod.
- **Added arms.** One sampled boot with a full image pull per size, and three `e2-micro` launches with 200,
  400 and 500 MB of ballast held beside the worker. Rule 4 does not apply to the ballast runs. After the
  500 MB launch the worker stalled with database errors; memory stalls reached 53 % of wall time, nothing
  was OOM-killed, and the health check still passed.
- **`e2-small`** ran as a comparison only: 3 resets, 1 image pull, 1 replacement. No burst-drained run, no
  ballast, no cron line.
- **`e2-micro` replacement 1 took 198 s** against the 200 s limit. It replaced the VM the ballast had just
  starved, which was slow to shut down. The next two took 103 s and 123 s.
- **One boot discarded.** A mistaken extra reset cut power while the image was unpacking, and the container
  crash-looped on a truncated library until autoheal rebuilt the VM about 2 min later.

The size change itself was exercised twice by `up` (`e2-micro` → `e2-small` and back): 1 template replaced,
1 MIG updated, 221 unchanged. On the first, the new VM logged `pg-boss started` at 06:34:37Z, 24 s before the
MIG began deleting the old one.

Not covered: a real Review, a large `account.export`, and prod's own data. No inference was run ($0).
