import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { applyMigrationsPinned, USER_SERVING_ROLE } from "@rhema/db";
import { failProvisioningRun, type OrchestratorDeps, type SqlClient } from "@rhema/orchestrator";
import { makeDeps, seedProject, seedRun, type OrchestratorTestDb } from "@rhema/orchestrator/testing";
import { SqlHoldLedger, assertBalances, grant } from "@rhema/ledger";
import { PgPoolTxRunner } from "@rhema/live-clients";

// R6FIX.60 — the row-lock half of the failed-start settle, on a SERVER Postgres (the CI `postgres:16` service
// via DATABASE_URL). `packages/ledger/src/failed-start-settle.test.ts` proves the money on PGlite, which is one
// in-process session and so can never make two transactions wait on each other. Here the contenders hold real
// connections: a first heartbeat that has not committed yet, and several settles arriving at once.
// Skips when DATABASE_URL is unset.

const DATABASE_URL = process.env.DATABASE_URL;
const admin = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL, max: 12 }) : null;

// unique per run of this file, so it can be re-run against a database that already holds an earlier run's rows.
const TAG = `r6fix60_${Date.now().toString(36)}`;
const WS = `ws_${TAG}`;
const BA = `ba_${TAG}`;
const GRANT = 5000;
const CAP = 840;
const DEBITED = 300;
const FAILURE = { code: "provisioning_timeout", message: "race", retryable: false };

let deps: OrchestratorDeps;
let db: OrchestratorTestDb;
let projectId: string;
const system: SqlClient = {
  query: (sql, params) => admin!.query(sql, params ? [...params] : undefined).then((r) => ({ rows: r.rows as unknown[] })),
};

beforeAll(async () => {
  if (!admin) return;
  await applyMigrationsPinned(admin);
  const txRunner = new PgPoolTxRunner(admin, { role: USER_SERVING_ROLE });
  // the PGlite harness's seeds only need a query seam + a tenant runner; bind both to the server pool.
  db = { pg: admin, client: system, txRunner, systemTxRunner: new PgPoolTxRunner(admin) } as unknown as OrchestratorTestDb;
  const base = makeDeps(db);
  const ids = (prefix = "id") => `${prefix}_${TAG}_${Math.random().toString(36).slice(2)}`;
  deps = { ...base, ids, ledger: new SqlHoldLedger({ ids, clock: base.clock }) };
  ({ projectId } = await seedProject(db, { userId: `usr_${TAG}`, billingAccountId: BA, workspaceId: WS, projectId: `prj_${TAG}` }));
  await txRunner.run(WS, (tx) =>
    grant(tx, { ids, clock: base.clock }, {
      workspaceId: WS, billingAccountId: BA, bucket: "included", credits: GRANT, idempotencyKey: `grant:${TAG}`,
    }),
  );
}, 60_000);
afterAll(async () => {
  await admin?.end();
});

/** A resumed run stuck in `provisioning`: the cap held, one phase already debited. */
async function stuckResumedRun(runId: string): Promise<void> {
  const args = { billingAccountId: BA, workspaceId: WS, runId };
  await seedRun(db, { runId, workspaceId: WS, projectId, state: "provisioning", currentAttempt: 2, capCredits: CAP });
  await deps.txRunner.run(WS, async (tx) => {
    const hold = await deps.ledger.hold(tx, { ...args, credits: CAP, idempotencyKey: `hold:${runId}` });
    await tx.query("update runs set hold_ledger_id = $2, hold_bucket = $3 where id = $1", [runId, hold.ledgerId, hold.bucket]);
    await deps.ledger.debit(tx, { ...args, credits: DEBITED, idempotencyKey: `debit:${runId}:intake:1` });
  });
}
const included = async () =>
  (await admin!.query("select available::int, held::int from credit_balances where billing_account_id = $1 and bucket = 'included'", [BA])).rows[0];
const ledgerKinds = async (runId: string) =>
  (await admin!.query("select kind, credits::int as credits from credit_ledger where run_id = $1 order by kind", [runId])).rows;
const stateOf = async (runId: string) => (await admin!.query("select state from runs where id = $1", [runId])).rows[0].state;

describe.skipIf(!DATABASE_URL)("failed-start settle under real row locks (R6FIX.60)", () => {
  it("waits for an uncommitted first heartbeat, then leaves the live run alone", async () => {
    const runId = `run_${TAG}_beat`;
    await stuckResumedRun(runId);
    const pod = await admin!.connect();
    try {
      await pod.query("begin");
      await pod.query("update runs set state = 'running', state_since = now() where id = $1", [runId]);
      let done = false;
      const settling = failProvisioningRun(deps, { runId, workspaceId: WS, failure: FAILURE }).finally(() => (done = true));
      // the settle is provably parked on the pod's row lock before the heartbeat commits.
      await expect
        .poll(async () => (await admin!.query("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%for update of r%'")).rows[0].n, { timeout: 5_000 })
        .toBeGreaterThan(0);
      expect(done).toBe(false);
      await pod.query("commit");
      expect(await settling).toBe(false);
    } finally {
      pod.release();
    }
    expect(await stateOf(runId)).toBe("running");
    expect(await ledgerKinds(runId)).toEqual([{ kind: "debit", credits: DEBITED }, { kind: "hold", credits: CAP }]);
    // settle it for real so the account is whole for the next case.
    await admin!.query("update runs set state = 'provisioning' where id = $1", [runId]);
    expect(await failProvisioningRun(deps, { runId, workspaceId: WS, failure: FAILURE })).toBe(true);
    expect(await included()).toEqual({ available: GRANT, held: 0 });
  }, 30_000);

  it("eight simultaneous settles of one run: exactly one wins, and the money moves once", async () => {
    const runId = `run_${TAG}_race`;
    await stuckResumedRun(runId);
    const won = await Promise.all(
      Array.from({ length: 8 }, () => failProvisioningRun(deps, { runId, workspaceId: WS, failure: FAILURE })),
    );
    expect(won.filter(Boolean)).toHaveLength(1);
    expect(await stateOf(runId)).toBe("failed");
    expect(await ledgerKinds(runId)).toEqual([
      { kind: "debit", credits: DEBITED },
      { kind: "hold", credits: CAP },
      { kind: "refund", credits: DEBITED },
      { kind: "release", credits: CAP - DEBITED },
    ]);
    expect(await included()).toEqual({ available: GRANT, held: 0 });
    expect((await assertBalances(system, { billingAccountId: BA })).divergences).toEqual([]);
  }, 30_000);
});
