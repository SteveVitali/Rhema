import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  absorbMeteredGap,
  applyTransition,
  commitStep,
  createRun,
  failRun,
  heartbeat,
  provisionRun,
  resolveGate,
  sweepStrandedRuns,
  STUCK_PROVISIONING_MS,
  type CreateRunInput,
  type JobLauncher,
  type OrchestratorDeps,
  type ProvisionArgs,
  type ProvisionResult,
  type StrandedSweepOutcome,
} from "@rhema/orchestrator";
import { createOrchestratorTestDb, makeDeps, seedProject, type TestDeps } from "@rhema/orchestrator/testing";
import { assertBalances } from "./assertion.js";
import { grant } from "./entries.js";
import { SqlHoldLedger } from "./sql-ledger.js";
import { readBalances, readLedgerRows, testEntryDeps, type LedgerTestDb } from "./testing/index.js";

// R6FIX.60 — a run that dies in `provisioning` settles like every other failed run (§12.4 step 9; DEF.2/F5:
// "failed/refused runs refund their debits"). Two paths end a run there without `failRun`: the stranded
// sweep's leg A (no first heartbeat inside the launch SLO) and `provisionRun`'s own launch give-up. Both are
// reachable by a run that ALREADY committed phases — a gate approval or a reaper resume sends it back through
// `queued → provisioning` — so "nothing to refund yet" does not hold. These tests drive the real orchestrator
// against the real `SqlHoldLedger` and assert on the balance rows, not on recorded calls. They live here
// because the dependency direction is ledger → orchestrator.

const GRANT = 5000;
const CAP = 840;
const PHASE_CREDITS = 300;

let db: LedgerTestDb;
let seed: Awaited<ReturnType<typeof seedProject>>;
let deps: Omit<TestDeps, "ledger"> & OrchestratorDeps;

beforeEach(async () => {
  db = await createOrchestratorTestDb();
  seed = await seedProject(db, { draftN: 1 });
  deps = { ...makeDeps(db), ledger: new SqlHoldLedger(testEntryDeps()) };
  // Fund through the ledger (not a raw balance row) so `assertBalances` can rebuild every balance.
  await db.txRunner.run(seed.workspaceId, (tx) =>
    grant(tx, testEntryDeps(), {
      workspaceId: seed.workspaceId,
      billingAccountId: seed.billingAccountId,
      bucket: "included",
      credits: GRANT,
      idempotencyKey: "grant:seed",
    }),
  );
});
afterEach(() => db.close());

// ------------------------------------------------------------------------------------------------ drivers

const okLauncher: JobLauncher = { launch: () => Promise.resolve({ jobId: "job" }) };
const badLauncher: JobLauncher = { launch: () => Promise.reject(new Error("no capacity")) };

async function queueRun(over: Partial<CreateRunInput> = {}): Promise<string> {
  const res = await createRun(deps, {
    idempotencyKey: "idem-1",
    workflow: "review",
    workspaceId: seed.workspaceId,
    billingAccountId: seed.billingAccountId,
    requestedBy: seed.userId,
    projectId: seed.projectId,
    seat: "editor",
    modelProfile: { tier: "balanced" },
    modelTier: "balanced",
    rigor: "standard",
    estimateCredits: 560,
    capCredits: CAP,
    rateTableVersion: 1,
    phaseClassesUsed: ["research", "judge", "generate", "package"],
    inputs: { draftId: seed.draftId, phases: {}, sidecar: true },
    inputSnapshot: { draftSha256: "abc", wordCount: 5180, claimCount: 21 },
    sheetLaunched: true,
    lockSetSpec: { projectId: seed.projectId, draftId: seed.draftId, corrKind: "review", corrK: 1 },
    ...over,
  });
  if (!res.ok) throw new Error(`createRun: ${res.reason}`);
  return res.runId;
}

function provision(runId: string, launcher: JobLauncher, over: Partial<ProvisionArgs> = {}): Promise<ProvisionResult> {
  return provisionRun(deps, launcher, {
    runId,
    workspaceId: seed.workspaceId,
    billingAccountId: seed.billingAccountId,
    workflow: "review",
    projectId: seed.projectId,
    concurrencyLimit: 10,
    seat: "editor",
    imageDigest: "sha256:pinned",
    serviceAccount: "sa",
    modelTier: "balanced",
    provider: "anthropic",
    rateTableVersion: 1,
    capCredits: CAP,
    allowlist: {
      endpoints: [{ host: "api.anthropic.com", pathPrefix: "/v1/" }],
      models: ["claude-sonnet-5"],
      urlPolicy: { blockedDomains: [] },
    },
    ...over,
  });
}

/** First start → one committed (and debited) phase → gate → the user approves: `queued`, attempt 2. */
async function resumeAfterApproval(runId: string): Promise<void> {
  expect((await provision(runId, okLauncher)).ok).toBe(true);
  await heartbeat(deps, { runId, attempt: 1, workspaceId: seed.workspaceId });
  const committed = await commitStep(deps, {
    runId,
    attempt: 1,
    workspaceId: seed.workspaceId,
    stepKey: "intake",
    ordinal: 0,
    of: 6,
    credits: PHASE_CREDITS,
    producedVersionIds: [],
    result: { status: "done", sdkSubtype: "success", predicatesPassed: true, compactions: 0 },
    next: { kind: "gate", gateKind: "approve_scope", blocking: true, onExpiry: "proceed_as_proposed" },
  });
  if (!committed.ok || committed.gateId == null) throw new Error("commitStep opened no gate");
  await resolveGate(deps, {
    runId,
    gateId: committed.gateId,
    workspaceId: seed.workspaceId,
    userId: seed.userId,
    action: "approve",
  });
  expect(await runRow(runId)).toMatchObject({ state: "queued", current_attempt: 2 });
}

/** Leg A: launch (no heartbeat ever arrives), wait out the SLO, sweep. */
async function timeOut(runId: string): Promise<StrandedSweepOutcome[]> {
  expect((await provision(runId, okLauncher)).ok).toBe(true);
  deps.clock.advance(STUCK_PROVISIONING_MS + 60_000);
  return sweep();
}

const sweep = (): Promise<StrandedSweepOutcome[]> => sweepStrandedRuns({ ...deps, systemExec: db.client });

async function launchFails(runId: string): Promise<void> {
  expect(await provision(runId, badLauncher)).toMatchObject({ ok: false, reason: "launch_failed", attempts: 3 });
}

const seedUsage = (runId: string, attempt: number, credits: number) =>
  db.client.query(
    `insert into usage_records(id, ts, workspace_id, billing_account_id, run_id, attempt, role, provider, model,
       model_tier, rate_table_version, list_cost_usd, credits, source)
     values ($1, now(), $2, $3, $4, $5, 'editor', 'anthropic', 'claude-x', 'balanced', 1, 0.5, $6, 'proxy')`,
    [`ur_${runId}_${attempt}`, seed.workspaceId, seed.billingAccountId, runId, attempt, credits],
  );

// ------------------------------------------------------------------------------------------------ readers

interface RunFacts {
  state: string;
  current_attempt: number;
  hold_ledger_id: string | null;
  spent_credits: number;
  failure: { code: string } | null;
}
async function runRow(runId: string): Promise<RunFacts> {
  return (
    await db.client.query(
      "select state, current_attempt, hold_ledger_id, spent_credits, failure from runs where id = $1",
      [runId],
    )
  ).rows[0] as RunFacts;
}
const included = async () => (await readBalances(db, seed.billingAccountId)).included;
const rowsOf = async (runId: string, kind: string) => (await readLedgerRows(db, runId)).filter((r) => r.kind === kind);
const creditsOf = async (runId: string, kind: string) => (await rowsOf(runId, kind)).map((r) => Number(r.credits));
const refundEvents = (runId: string) =>
  deps.eventWriter
    .forRun(runId)
    .filter((e) => e.type === "cost.refunded")
    .map((e) => e.payload);
const failedNotices = (runId: string) =>
  deps.queue
    .ofName("notify")
    .filter((j) => j.payload.type === "run_terminal" && j.payload.runId === runId)
    .map((j) => j.payload.outcome);
const liveCredentials = async (runId: string) =>
  (
    (
      await db.client.query(
        "select count(*)::int as n from proxy_credentials where run_id = $1 and revoked_at is null",
        [runId],
      )
    ).rows[0] as { n: number }
  ).n;
const writerLock = async () =>
  (
    (await db.client.query("select active_writer_run_id from projects where id = $1", [seed.projectId]))
      .rows[0] as { active_writer_run_id: string | null }
  ).active_writer_run_id;

/** The user is whole: every credit back in `available`, nothing held, and the ledger re-folds to the table. */
async function expectUserWhole(): Promise<void> {
  expect(await included()).toEqual({ available: GRANT, held: 0 });
  expect((await assertBalances(db.client, { billingAccountId: seed.billingAccountId })).divergences).toEqual([]);
}

// ------------------------------------------------------------------------------------------------- tests

const PATHS = [
  { name: "provisioning timeout (stranded sweep, leg A)", code: "provisioning_timeout", die: timeOut },
  { name: "three failed launches (provisionRun)", code: "infra", die: launchFails },
] as const;

describe.each(PATHS)("a run that dies in provisioning settles in full — $name", ({ code, die }) => {
  it("a first start releases the whole hold, refunds nothing, and queues the failed notice", async () => {
    const runId = await queueRun();
    expect(await included()).toEqual({ available: GRANT - CAP, held: CAP });

    await die(runId);

    expect(await runRow(runId)).toMatchObject({ state: "failed", failure: { code } });
    await expectUserWhole();
    expect(await creditsOf(runId, "release")).toEqual([CAP]);
    // nothing was ever charged: no zero-credit refund row, no "Refunded 0 cr" event.
    expect(await rowsOf(runId, "refund")).toEqual([]);
    expect(refundEvents(runId)).toEqual([]);
    expect(await liveCredentials(runId)).toBe(0);
    expect(failedNotices(runId)).toEqual(["failed"]);
  });

  it("a resumed run refunds its committed phases, releases the rest, and queues the failed notice", async () => {
    const runId = await queueRun();
    await resumeAfterApproval(runId);
    expect(await included()).toEqual({ available: GRANT - CAP, held: CAP - PHASE_CREDITS });

    await die(runId);

    expect(await runRow(runId)).toMatchObject({ state: "failed", failure: { code } });
    await expectUserWhole();
    expect(await creditsOf(runId, "refund")).toEqual([PHASE_CREDITS]);
    expect(await creditsOf(runId, "release")).toEqual([CAP - PHASE_CREDITS]);
    // the same whitelisted fact `failRun` emits — `reason` is the failure code.
    expect(refundEvents(runId)).toEqual([{ credits: PHASE_CREDITS, reason: code }]);
    expect(await liveCredentials(runId)).toBe(0);
    expect(failedNotices(runId)).toEqual(["failed"]);
  });

  it("the refunded run's metered burn books absorbed, and spent_credits keeps the metered figure", async () => {
    const runId = await queueRun();
    await seedUsage(runId, 1, PHASE_CREDITS);
    await resumeAfterApproval(runId);

    await die(runId);

    await expectUserWhole();
    // the platform ate the refunded phase: Σ absorbed = Σ metered (REQ-SPEC-24.8).
    expect(await rowsOf(runId, "adjustment")).toMatchObject([{ credits: PHASE_CREDITS, reason: "absorbed" }]);
    expect(Number((await runRow(runId)).spent_credits)).toBe(PHASE_CREDITS);
    // …so the late-arrival re-settle (leg F) finds no residue on the next pass.
    expect((await sweep()).filter((o) => o.kind === "metered_resettled")).toEqual([]);
  });

  it("a second sweep pass and a retried job change nothing", async () => {
    const runId = await queueRun();
    await resumeAfterApproval(runId);
    await die(runId);
    const before = await readLedgerRows(db, runId);

    deps.clock.advance(STUCK_PROVISIONING_MS + 60_000);
    expect(await sweep()).toEqual([]);
    // pg-boss redelivers `run.resume` for the run that already failed: refused, and nothing launches.
    let launches = 0;
    const counting: JobLauncher = { launch: () => Promise.resolve({ jobId: `job-${++launches}` }) };
    await expect(provision(runId, counting)).rejects.toThrow(/concurrent transition/);

    expect(launches).toBe(0);
    expect(await readLedgerRows(db, runId)).toEqual(before);
    await expectUserWhole();
    expect(refundEvents(runId)).toHaveLength(1);
    expect(failedNotices(runId)).toEqual(["failed"]);
  });

  it("an earlier partial refund under another key is netted out, never returned twice", async () => {
    const runId = await queueRun();
    await resumeAfterApproval(runId);
    // the nightly provider-report reconcile returned 40 credits while the run was parked/resuming.
    await db.txRunner.run(seed.workspaceId, (tx) =>
      deps.ledger.refund(tx, {
        billingAccountId: seed.billingAccountId,
        workspaceId: seed.workspaceId,
        runId,
        credits: 40,
        idempotencyKey: `reconcile:${runId}:rep-1`,
      }),
    );

    await die(runId);

    await expectUserWhole();
    expect((await creditsOf(runId, "refund")).sort((a, b) => a - b)).toEqual([40, PHASE_CREDITS - 40]);
    expect(refundEvents(runId)).toEqual([{ credits: PHASE_CREDITS - 40, reason: code }]);
  });

  it("a run without a hold writes no ledger rows but still fails and notifies", async () => {
    const runId = await queueRun({ sheetLaunched: false });
    // consent never placed a hold on this row (the legacy / zero-cost shape): send it straight to `queued`.
    await db.txRunner.run(seed.workspaceId, (tx) =>
      applyTransition(tx, deps, { runId, from: "awaiting_consent", to: "queued" }),
    );
    expect((await runRow(runId)).hold_ledger_id).toBeNull();

    await die(runId);

    expect((await runRow(runId)).state).toBe("failed");
    expect(await readLedgerRows(db, runId)).toEqual([]);
    expect(refundEvents(runId)).toEqual([]);
    await expectUserWhole();
    expect(failedNotices(runId)).toEqual(["failed"]);
  });

  it("a trial-entitlement run settles exactly as failRun settles it: no credit rows, entitlement untouched", async () => {
    await db.client.query(
      `insert into trial_entitlements(id, billing_account_id, state) values ('ent_1', $1, 'unused')`,
      [seed.billingAccountId],
    );
    const entitlement = async () =>
      (await db.client.query("select state, consumed_by_run_id from trial_entitlements where id = 'ent_1'")).rows[0];
    const runId = await queueRun({ entitlementId: "ent_1" });
    await resumeAfterApproval(runId);

    await die(runId);

    expect((await runRow(runId)).state).toBe("failed");
    // the phase was "Included" (no debit row), so there is nothing to refund and no refund event.
    expect(await readLedgerRows(db, runId)).toEqual([]);
    expect(refundEvents(runId)).toEqual([]);
    await expectUserWhole();
    // a failed trial run keeps its entitlement consumed today on EVERY failure path; this one is no exception.
    expect(await entitlement()).toEqual({ state: "consumed", consumed_by_run_id: runId });
    expect(failedNotices(runId)).toEqual(["failed"]);
  });

  it("matches failRun row for row on an identical run", async () => {
    const runId = await queueRun();
    await resumeAfterApproval(runId);
    await die(runId);

    // the control: the same history, ended by failRun from `provisioning`.
    const control = await queueRun({ idempotencyKey: "idem-control" });
    await resumeAfterApproval(control);
    expect((await provision(control, okLauncher)).ok).toBe(true);
    await failRun(deps, {
      runId: control,
      workspaceId: seed.workspaceId,
      billingAccountId: seed.billingAccountId,
      from: "provisioning",
      failure: { code, message: "control", retryable: false },
      holdLedgerId: (await runRow(control)).hold_ledger_id!,
    });

    const shape = async (id: string) =>
      (await readLedgerRows(db, id)).map((r) => ({ kind: r.kind, credits: Number(r.credits), bucket: r.bucket, reason: r.reason }));
    expect(await shape(runId)).toEqual(await shape(control));
    expect(refundEvents(runId)).toEqual(refundEvents(control));
    expect(failedNotices(runId)).toEqual(failedNotices(control));
    await expectUserWhole();
  });
});

describe("races between a launch that is failing and everything else that can own the run", () => {
  /** A launcher that rejects every attempt, running `during` inside the last one. */
  const failingWhile = (during: () => Promise<unknown>): JobLauncher => {
    let calls = 0;
    return {
      launch: async () => {
        if (++calls === 3) await during();
        throw new Error("launch timed out");
      },
    };
  };

  it("a pod whose first heartbeat lands while its launch reports failure is never failed", async () => {
    // a launch call can time out client-side after the Job was created — the pod then boots and beats.
    const runId = await queueRun();
    await resumeAfterApproval(runId);
    await provision(
      runId,
      failingWhile(() => heartbeat(deps, { runId, attempt: 2, workspaceId: seed.workspaceId })),
    );

    expect((await runRow(runId)).state).toBe("running");
    // the live run keeps its reservation, its charge, and — the part a revoke outside the tx broke — its key.
    expect(await included()).toEqual({ available: GRANT - CAP, held: CAP - PHASE_CREDITS });
    expect(await rowsOf(runId, "refund")).toEqual([]);
    expect(await liveCredentials(runId)).toBe(1);
    expect(failedNotices(runId)).toEqual([]);
  });

  it("the sweep winning against a slow failing launch settles once; the launch path adds nothing", async () => {
    const runId = await queueRun();
    await resumeAfterApproval(runId);
    let swept: StrandedSweepOutcome[] = [];
    const res = await provision(
      runId,
      failingWhile(async () => {
        deps.clock.advance(STUCK_PROVISIONING_MS + 60_000);
        swept = await sweep();
      }),
    );

    expect(swept).toEqual([{ kind: "provisioning_failed", runId, workspaceId: seed.workspaceId }]);
    expect(res).toMatchObject({ ok: false, reason: "launch_failed" });
    expect(await runRow(runId)).toMatchObject({ state: "failed", failure: { code: "provisioning_timeout" } });
    expect(await creditsOf(runId, "refund")).toEqual([PHASE_CREDITS]);
    expect(await creditsOf(runId, "release")).toEqual([CAP - PHASE_CREDITS]);
    await expectUserWhole();
    expect(refundEvents(runId)).toEqual([{ credits: PHASE_CREDITS, reason: "provisioning_timeout" }]);
    expect(failedNotices(runId)).toEqual(["failed"]);
  });

  it("a redelivered start job for a dead writer run does not take the project's writer lock back", async () => {
    const runId = await queueRun({ workflow: "draft", lockSetSpec: { projectId: seed.projectId } });
    expect(await provision(runId, badLauncher, { workflow: "draft" })).toMatchObject({ ok: false, reason: "launch_failed" });
    expect(await writerLock()).toBeNull();

    await expect(provision(runId, okLauncher, { workflow: "draft" })).rejects.toThrow(/concurrent transition/);
    // a terminal run has no later edge to clear the lock on, so a re-taken lock would block the project for good.
    expect(await writerLock()).toBeNull();
  });
});

describe("the refund key stays correct because `failed` is absorbing", () => {
  it("a settled run cannot come back for a second `refund:<run>` episode", async () => {
    const runId = await queueRun();
    await resumeAfterApproval(runId);
    await launchFails(runId);
    for (const to of ["queued", "provisioning", "running", "waiting_gate"] as const) {
      await expect(
        db.txRunner.run(seed.workspaceId, (tx) => applyTransition(tx, deps, { runId, to })),
      ).rejects.toThrow(/illegal run transition/);
    }
    // and with the burn fully booked, another absorb pass is a no-op.
    expect(
      await db.txRunner.run(seed.workspaceId, (tx) =>
        absorbMeteredGap(tx, deps, { runId, workspaceId: seed.workspaceId, billingAccountId: seed.billingAccountId }),
      ),
    ).toBe(0);
  });
});
