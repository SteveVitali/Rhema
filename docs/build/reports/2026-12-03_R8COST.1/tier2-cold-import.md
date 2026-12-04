# R8COST.1 Tier 2 — first import through the cold convert-svc path (2026-12-04)

The `D-R8COST.1-2` unblock condition: "the next organic import, or the `U7.import` leg on its next
scheduled run". The scheduled free journeys run (`journeys.yml`, 2026-12-04T06:22Z, `success`)
drove the imports below on prod, on `is_test` journey workspaces (`+RhemaJourney` UA). They are not
organic cohort evidence. They are real traffic through api → convert-svc on the `convertMin: 0`
revision.

| Fact | Value | Source |
| --- | --- | --- |
| convert-svc idle before the leg | last request 2026-12-03T06:48:33Z (≈23.6 h idle) | convert-svc request log |
| Cold instance start | `Starting new instance. Reason: AUTOSCALING` at 06:24:32.89Z | convert-svc `varlog/system` |
| Startup probe | `Default STARTUP TCP probe succeeded after 1 attempt` at 06:24:35.33Z (≈2.4 s) | same |
| Cold `/convert` (service side) | 2.90 s, 200 | convert-svc request log |
| Cold `import/preview` (api, end to end) | **3.14 s**, 200, against `import_preview_p95_s` ≤ 20 s | api request log |
| Warm `/convert` after that | 0.30–0.44 s (7 requests) | convert-svc request log |
| Warm `import/preview` | 0.11–0.60 s | api request log |
| `convert-svc → Job fallback` | none: no api fallback line. The two convert Job executions at 06:30Z match the same journey-window pair on 2026-12-03 and 2026-12-02, when convert-svc was still at min=1, so they are not cold-start fallbacks. | api logs; `gcloud run jobs executions list` |

**Verdict.** The cold path costs about 2.5 s once per idle period, inside the 20 s target with
large headroom. It matches the clone probe (`tier2-coldprobe.md`: 1.35 / 2.44 / 2.45 s). The
standing tripwire is the `import_preview_p95_s` alert (rolling p95 > 40 s).
