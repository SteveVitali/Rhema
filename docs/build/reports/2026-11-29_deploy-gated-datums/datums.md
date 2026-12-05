# Deploy-gated datums — 2026-11-29 at prod `eda1b7d8`

All reads over the IAP tunnel `BEGIN READ ONLY` seam (AlloyDB 10.46.0.3, postgres role)
+ `gcloud logging` on project `rhema-507501`. Journey legs via the CLI at
`--expect-sha eda1b7d8bfa05b05533970ec53ca023ec2bd21ed`, provenance match, spend $0.
`/healthz` (api): `{"ok":true,"service":"api","build":{"gitSha":"eda1b7d8bfa05b05533970ec53ca023ec2bd21ed"}}`.

## D-R7FIX.7-1 — 8 legs PASS
`--steps P1.project,P1.pill,P1.runsheet,P1.outline,P1.figures,P1.app-new,T4,T5` → all PASS
(`r7fix7-8/report.json` + committed screenshots). P1.project needed one retry: first
run sampled `.ide-phonebar a "◎"` before layout settled ("occluded at center point by
(no element at point)") — a transient sample, not a defect; isolated retry green
(`r7fix7-8/retry-P1.project/report.json`).

## D-R7FIX.8-1 / D-R7DEP.3-1 / D-R7DEP.3-1-dup
`P1.pill` PASS in the same run — R7FIX.8 (the F-R7DEP.3-1 owner fix, head `dc1ba197` ⊆
`eda1b7d8`) resolved the sync-pill/focus-exit overlap; the deployed re-walk proves it.

## D-FIX.1-2
`--steps P1.dossier,T12F,T13F,T15,T16,T17`: P1.dossier PASS, T17 PASS, T12F+T13F PASS
with `JOURNEY_DATABASE_URL` bound to the tunnel read pool (`dfix12/` evidence).
T15/T16 report honest `skip` — paid steps whose carrier (Monday `--paid` cron) is
disabled under GD-PAIDCRON.OFF; no surviving product-side race surfaced.

## D-R6FIX.14-1
`select event, surface, count(*) from acquisition_events where created_at >= '2026-11-28'`
→ `web:auto` rows present post-06:05Z (20 landing.viewed + 4 landing.dropzone_used,
first 2026-11-28T06:22Z, last 2026-11-29T06:32Z — today's nightly firing wrote them);
organic `surface='web'` rows continue (231).

## D-R6OPS.1-1-dup
`pgboss.job usage.reconcile` state=`completed` 2026-11-29T03:15:24.712Z (post-deploy
firing). Worker log 03:15:23: `provider report fetch failed: 403 — report/window arms
skipped (admin key denied upstream); balances still asserted`, then
`report=…403, window=…403, balances ok`. The ops-alert-catcher service logged
`ops_alert_received` body `{"kind":"report_fetch_denied","reportKey":"provider-report",
"detail":"provider report fetch failed: 403"}` at 03:15:24.496Z — the alert reached
the sink. Arm "once the operator's key act lands" still rides D-ECON.1-1.

## D-R6OPS.4-1
(a) `select name,policy from pgboss.queue` → `exclusive` on all 15 send-keyed names
(migration 0063 landed with the deploy): account.export, account.hard-delete,
figure.render, gate.expiry, ingest.reconstruct, ingest.sync, notify, project.purge,
run.cancel, run.deliver, run.finalize, run.resume, run.start, stripe.event, voice.purge.
(b) `hard-delete.sweep` log read: empty — the verified-honest datum (the sweep only
logs on `scanned>0`; zero orphans). `pgboss.job account.hard-delete` shows completed
runs (latest 2026-11-29T09:10Z).

## D-R6BILL.3-1
`billing.period-tick` emits `cancelsCompleted` + `strandedStripeEvents` fields
(2026-11-29 line: `{"includedGrants":0,…,"cancelsCompleted":0,…,"strandedStripeEvents":
{"scanned":0,"requeued":0}}`). `subscriptions` shows the ended row at its paid-through
end (id 01M5Z9XZ…, status=ended, period_end 2026-11-27T18:28Z).
`stripe_events` unprocessed baseline: 0.

## D-MAINT.4-1 (re-probe, already DONE)
The row's own tail records both halves discharged (arm b: the operator's real Google
sign-in 2026-10-27; normalization 2026-11-11). Today's arm-(a) re-probe at the current
tip: 5 rapid `POST /api/auth/sign-in/social` → all `200` (Better Auth's success class
on this transport — no 302 hop), zero 429s and zero `NO_TRUSTED_IP_KEY`/`rate_limited`
lines in the api request log, each request stamped a distinct trusted egress IP.

## Not discharged this pass (honest)
- D-R6BILL.1-1: zero `invoice.%` rows in `stripe_events` — no live renewal yet (clock).
- D-R6BILL.2-1: `auto_reload_events` empty; the operator's `webhook_endpoints update
  --live` remains unverified (their act).
- D-R6OPS.5-2: zero organic 5xx post-deploy (~26h); forcing one needs an approved
  fault path, not ad-hoc probing.
- D-R6SEC.2-1: needs a non-prod `pulumi up` (operator-gated).
