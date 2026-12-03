# R8COST.1 Tier 2 — convert-svc cold-start evidence (2026-12-03)

**Question.** Can prod's convert-svc drop its `min=1` floor (the floor ONB.1/ADR-044 kept FOR
`import_preview_p95_s` ≤ 20 s) without breaking the import preview?

**Method.** Three throwaway min=0 clones of the live prod revision (same image digest, service
account, 1 CPU / 1 GiB, startup CPU boost, gcsfuse mount read-only), deployed 08:14Z, idle until
probed. Each probe was a `POST /convert` with a quarantine key that does not exist (request parse +
mount read → 4xx, never a conversion). A `GET /healthz` arm was discarded: the Google front end
intercepts `/healthz` on `run.app` (VERIF.2/F-OPS.1-10), so those rows never reached a container.

| Clone | Cold-start log line                 | Cold request (server latency) | Warm repeat |
| ----- | ----------------------------------- | ----------------------------- | ----------- |
| `-b`  | `Starting new instance` 08:43:31Z   | 2.45 s                        | —           |
| (a)   | `Starting new instance` 08:47:28Z   | 1.35 s                        | 0.002 s     |
| `-c`  | `Starting new instance` 08:47:30Z   | 2.44 s                        | 0.003 s     |

Lazy converter imports on the first PDF/DOCX (`pdfjs-dist` ≈ 1.3 s, `jszip` ≈ 0.2 s, measured
locally) add at most ~1.5 s to the first real conversion on a cold instance.

**Verdict.** Worst-case cold first conversion ≈ 4–6 s: inside the 20 s p95 target, the 40 s
rolling-p95 alert line, and the api's 60 s convert-svc client timeout (whose expiry already falls
back to the convert Job). Flip applied: `convertMin: 1 → 0` (`tier2-up.txt`: 1 updated, 193
unchanged; revision `rhema-prod-convert-svc-a3874fc-00029-5rs` Ready, 100 % traffic, minScale 0).
The three clones were deleted after the probe.

**Not proven here (stated, not inferred).** No real user import was driven through the cold path
after the flip (that needs a signed-in journey; not run). The standing `import_preview_p95_s`
SLO alert is the live tripwire; revert is `convertMin: 1` and one targeted `up`.

Saving: the request-billed floor ≈ $11.50/mo gross (≈ $7.40 net of credits).
