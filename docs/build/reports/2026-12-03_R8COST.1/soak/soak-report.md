# R8COST.1 Tier 3 — VM worker soak on `pr-446` (2026-12-03)

**Target.** The preview stack `pr-446`, run through `scripts/live/preview-stack.mjs`.
- `rhema:workerRuntime=gce`, so the VM MIG is the only worker.
- Images pinned to prod's live digests (worker `sha256:92d9ed32…`, equal to the live prod Cloud Run
  worker).
- The program writes a deliberately invalid provider key on previews, so inference spend was $0.

**Pre-registered.** N = 3 iterations, GREEN only if every iteration meets all three conditions:
- it lands a `job_launch` sample,
- that sample is ≤ 60 s (`LAUNCH_BUDGET_MS`),
- and no launch-failure markers appear.

Each iteration resets the VM, which re-runs the COS startup script: image pull, Secret Manager
resolution, then a fresh Node process. The driver waits for the worker's own
`pg-boss started` line, then sends the api-shaped `run.start` and cancels once the launch lands.
Driver: `scripts/live/worker-soak.mjs --runtime gce`.

## Run 1 — RED (`soak-run1-red.txt`, `worker-soak-run1-red.json`)

All three launches failed:

```
secrets is forbidden: User "107744450972200380315" cannot create resource "secrets" … in the namespace "runs"
```

GKE identified the worker's service account by its **numeric id**, not its email. Kubernetes RBAC
sees a Google SA's email only when the access token carries the `userinfo.email` scope. Cloud Run
tokens carry it implicitly; the VM template had only `cloud-platform`. So the
`30-worker-job-rbac` RoleBinding, which is keyed on the email, never matched.

**Fix:** add the `userinfo.email` scope to the template (`compute.ts`, pinned in
`compute.test.ts`). Rolled with surge, no perpetual diff (`preview` → 220 unchanged).

## Run 2 — GREEN (`soak-run2.txt`, `worker-soak.json`)

| Iteration | Fresh boot → pg-boss ready | `job_launch` | `admit_mint` | Failure markers |
| --------- | -------------------------- | ------------ | ------------ | --------------- |
| 1         | 09:33:47Z                  | 2063 ms      | 40 ms        | 0 (1 benign `building GKE launcher`) |
| 2         | 09:35:39Z                  | 1975 ms      | 39 ms        | 0               |
| 3         | 09:37:15Z                  | 1973 ms      | 38 ms        | 0               |

On the cluster side, three `run-run-r8cost-pr-446-<i>-a1` Jobs appeared in `runs`
(`gke-runs-jobs.txt`). The MIG instance was `RUNNING` / `HEALTHY` (`mig-instances.txt`).

**Monitoring on `gce`, measured live:**
- `rhema_pr_446_slo_weekly` held 30 series / 315 points on `gce_instance`.
- `rhema_pr_446_worker_cron_ticks`, the dead-worker absence arm, held points.

Boot log excerpt: `vm-worker-log-excerpt.txt`. It was checked: no DSN, key or password appears.

**Teardown.**
- The hand-added `rhema-pr-446-iap-ssh` rule was deleted in-window.
- Then `destroy`, an orphan check, and `rm`, recorded in the run's closing notes.
- The project-global `ciPreviewSweepBucketsList` custom role was confirmed `retainOnDelete` in
  pr-446's state before `destroy` (journeys.ts fix), so the teardown left it in place.

## Teardown — executed (dated note, 2026-12-03)

- The first `destroy` stopped on the preview subnet, which the `serverless-ipv4-cloudrun-*`
  reservation keeps pinned after Cloud Run services are deleted (the R6SOAK.1 precedent). A retry
  loop checked every 15 min. The reservation released at about 11:15Z.
- `preview-stack.mjs destroy pr-446` deleted 101 resources at 11:18Z.
- `preview-orphan-sweep.mjs` returned: `CLEAN — no live pr-<n> resources`.
- `preview-stack.mjs rm pr-446` removed the stack and its `Pulumi.pr-446.yaml`.
