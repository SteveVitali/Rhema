# Golden rerun rule — re-run the minimal cohort on every protocol-affecting deploy

> **Standing rule (ADR-111 §17, amended; REQ-DISC-3; GD-GOLDEN-CAP.R6).** Launch requires a green
> golden validation on all four protocols at the launch-candidate SHA, **and the validation must be
> re-run after every subsequent protocol-affecting deploy** — including the classes the spec names
> verbatim: REQ-ENG-3 fixes and REQ-SEC-3 (security) fixes. This is a rerun rule, not a recurring
> cadence — the nightly schedule was declined (GD-R5OPS.1-1) and stays declined.

> **2026-12-30 — operator ruling: no more paid quality tests.** The operator, at 09:48:05Z: "no more
> paid quality tests, you can deploy without them though." Until the operator says otherwise, a
> protocol-affecting deploy goes ahead **without** the golden re-run described on this page. Its deploy
> record still classifies the deploy, says the re-run was skipped on this ruling, and claims no golden
> validation. The text above and below is kept as written, as the procedure to follow if the operator
> brings the re-run back.

## What counts as protocol-affecting

A deploy is protocol-affecting when it can change what a golden Review produces: protocol seeds,
manifests, rubrics, phase defaults or phase behavior (`packages/protocols`), the run/dispatch path
(protocol resolution, phase-default layering, URL policy freezing, delivery), the harness/skill
phase machinery, the egress proxy's research/fetch policy, or any security fix that touches the
boundary a run executes behind (REQ-SEC-3 class). When in doubt, treat the deploy as
protocol-affecting — the check costs tens of dollars, not the ~$150–300/night cadence that was
declined.

## The cohort

Exactly one fixture per seeded protocol — `golden-essay`, `golden-academic`, `golden-op-ed`,
`golden-memo` (`packages/protocols/src/eval-fixtures.ts` `minimalCohort()`) — each paired with its
primary **Review** workflow at **default tier (`base`)** and **default rigor (`standard`)**,
dispatched on an `is_test` workspace. Four paid runs; never trimmed to fit the cap silently.

## The bound

- **Hard cap: $100 measured** (`GOLDEN_HARD_CAP_USD` — list USD from `usage_records`, the meter of
  record).
- The estimate is computed and **committed before dispatch** (`--estimate`); an estimate over the
  cap means **PAUSE for the operator — never trim protocols silently**.
- `GOLDEN_BUDGET_RULING=approved` is a **one-shot** arm for the run only — set it for the run,
  never left armed.
- A run that partially fails is still reported: per-leg run ids, terminal states, and exact
  metered USD for whatever burned. The dispatch stops at the cap trip and writes partial scores.

## The gate

The measured `--scores` file → `evals/fixtures/nightly-manifest.json` →
`scripts/nightly-golden.mjs` `gateFixtures` → `assertScoreFloors` + `promotionBlocked`. Green means
all four fixtures pass their committed deterministic floors (`GOLDEN_LIVE_FLOORS`) and
`promotionBlocked` is false. An absent manifest exits 0 with an explicit **NON-EVIDENCE** marker —
never read it as a green run.

## Procedure

Run from the repository root after building. Set the system-role `GOLDEN_DATABASE_URL` and
the funded test `GOLDEN_WORKSPACE_ID` in the approved operator environment without printing
them. Choose `EXPECTED_SHA`, a fresh `DISPATCH_TAG`, and an output `SCORES_FILE` for the attempt.
Set `GOLDEN_REPORT_DIR` to a new report directory for this attempt.

```bash
# 0 — provenance + estimate (committed before any paid dispatch)
mkdir -p "${GOLDEN_REPORT_DIR:?set the report directory}"
node scripts/live/nightly-golden-driver.mjs --cohort minimal --estimate \
  > "${GOLDEN_REPORT_DIR}/cohort-estimate.json"   # >$100 → PAUSE + report
curl -s https://api.rhema.tools/healthz   # build.gitSha must equal the deploy under test

# 1 — funded is_test workspace + a session for a pinned test identity (admin-cli house-grant is
#     the audited funding seam; magic-link mint via the pinned test mailbox)

# 2 — one-shot dispatch (exactly four paid runs). --dispatch-tag names THIS attempt and joins
#     each run's idempotency key (golden-<fixture>-<sha>-<tag>): re-invoking with the same tag
#     dedupes mid-cohort retries, but a rerun after a fix MUST use a new tag — otherwise the
#     launches dedupe onto the prior attempt's terminal runs and no new work happens (this
#     failure mode was hit live on 2026-10-23).
GOLDEN_BUDGET_RULING=approved \
API_BASE_URL=https://api.rhema.tools \
GOLDEN_DATABASE_URL="${GOLDEN_DATABASE_URL:?set the approved system-role DSN}" \
GOLDEN_WORKSPACE_ID="${GOLDEN_WORKSPACE_ID:?set the funded test workspace}" \
GOLDEN_MINT_SESSION=1 \
node scripts/live/nightly-golden-driver.mjs --cohort minimal --dispatch \
  --expect-sha "${EXPECTED_SHA:?set the expected SHA}" \
  --dispatch-tag "${DISPATCH_TAG:?set the attempt tag}" --scores-out "${SCORES_FILE:?set the score output path}"

# 3 — gate on the measured scores
GOLDEN_BUDGET_RULING=approved \
node scripts/live/nightly-golden-driver.mjs --cohort minimal --execute --scores "${SCORES_FILE:?set the measured scores path}"
```

## Escalate to the operator when

- the estimate exceeds $100;
- any leg fails, hangs past its 45-minute bound, or trips the cap mid-cohort;
- a model call returns 401 (key/secret regression — stop, flag first-line, do not retry-spend);
- the deployed SHA does not match the deploy being validated;
- any floor fails or `promotionBlocked` is true — the deploy is not validated; a fix deploy
  re-arms this same rule.
