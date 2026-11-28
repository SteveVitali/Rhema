# R6FIX.59 — regional-MIG maxSurge floor (F-R6FIX.56-1)

Harness: Devin CLI (SWE-2 High)
Parent: 338_R6FIX.56 (PR #432)

## Finding

During the 2026-11-28 prod deploy (`eda1b7d8`, GD-DEPLOY.EDA), the MIG update leg of
`pulumi up` 400'd: `updatePolicy.maxSurge.fixed: '1'` is invalid on a regional MIG —
GCP requires the fixed surge to be 0 or ≥ the distribution zone count. The proxy MIG is
REGIONAL (us-central1, 3 zones, targetSize 2). Every other resource landed; the MIG kept
its old (then-deleted-in-state) template until corrected.

## Fix + live evidence

- `compute.ts`: `maxSurgeFixed: 1 → 3` (+ the zone-floor comment); test pin updated
  (30/30 compute.test.ts green).
- Re-`up` (updates 190–191): updatePolicy applied (PROACTIVE/REPLACE/SUBSTITUTE,
  `maxSurge.calculated: 3`, `maxUnavailable.calculated: 0`), `versions` repointed to
  `rhema-prod-proxy-tmpl-ccabf6c`, old template deleted.
- **Roll observed gapless**: substitute instances `-8t08`/`-kq1r` created and passed
  health-verify before the olds (`-ww75`/`-12ss`) deleted — the exact zero-gap SUBSTITUTE
  posture R6FIX.56 designed, proven on the live prod roll. **F-R7UX.8-1's owed bring-up
  guard is now systemic** (pulumi up alone converges the proxy).
- Deploy completed: all 10 images rolled, provenance `check-deploy-provenance` PASS
  (web+api report `eda1b7d8`), deployments row `prod:eda1b7d8`
  `protocols_version=0.4.0+07b1ad37ddaaa6f4`, k8s state re-applied (prewarm now tracks
  `run-task@sha256:3679271a` — the stale `419f8e86` drift corrected), CDN
  `/bff/p/demo~*` invalidated.

## Note

The prewarm DaemonSet had drifted to a stale digest (`419f8e86` — predating the prior
deploy's `e93b576`) — `infra/k8s/apply.sh` must re-run on every run-task bump; recorded
as an ops-hygiene datum.

Closed: 2026-11-28
