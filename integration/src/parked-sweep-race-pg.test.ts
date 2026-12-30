import { afterAll, beforeAll, expect, it, describe } from "vitest";
import pg from "pg";
import { applyMigrationsPinned, USER_SERVING_ROLE } from "@rhema/db";
import type { SqlClient } from "@rhema/orchestrator";
import { makeDeps, seedProject, seedRun, type OrchestratorTestDb } from "@rhema/orchestrator/testing";
import { SqlHoldLedger, grant } from "@rhema/ledger";
import { PgPoolTxRunner } from "@rhema/live-clients";
import { handleParkedSweep, type WorkerLedgerDeps } from "@rhema/worker";

// R6FIX.61 — the row-lock half of the parked sweep on a SERVER Postgres (the CI `postgres:16` service via
// DATABASE_URL): a gate approval that is still uncommitted when the sweep reaches the run. PGlite is a single
// session and cannot make the sweep wait. Skips when DATABASE_URL is unset.

const DATABASE_URL = process.env.DATABASE_URL;
const admin = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL, max: 6 }) : null;
// unique per run of this file, so it can be re-run against a database that already holds an earlier run's rows.
const TAG = `r6fix61_${Date.now().toString(36)}`;
const WS = `ws_${TAG}`;
const BA = `ba_${TAG}`;
const RUN = `run_${TAG}`;
const NOW = new Date("2026-10-05T00:00:00Z");

let deps: WorkerLedgerDeps;
const system: SqlClient = {
  query: (sql, params) => admin!.query(sql, params ? [...params] : undefined).then((r) => ({ rows: r.rows as unknown[] })),
};

beforeAll(async () => {
  if (!admin) return;
  await applyMigrationsPinned(admin);
  const txRunner = new PgPoolTxRunner(admin, { role: USER_SERVING_ROLE });
  const db = { pg: admin, client: system, txRunner, systemTxRunner: new PgPoolTxRunner(admin) } as unknown as OrchestratorTestDb;
  const base = makeDeps(db, { now: NOW });
  const ids = (prefix = "id") => `${prefix}_${TAG}_${Math.random().toString(36).slice(2)}`;
  deps = { ...base, ids, ledger: new SqlHoldLedger({ ids, clock: base.clock }), systemExec: system };
  const { projectId } = await seedProject(db, { userId: `usr_${TAG}`, billingAccountId: BA, workspaceId: WS, projectId: `prj_${TAG}` });
  await seedRun(db, { runId: RUN, workspaceId: WS, projectId, state: "waiting_gate", capCredits: 840 });
  await txRunner.run(WS, async (tx) => {
    await grant(tx, { ids, clock: base.clock }, {
      workspaceId: WS, billingAccountId: BA, bucket: "included", credits: 1000, idempotencyKey: `grant:${TAG}`,
    });
    const hold = await deps.ledger.hold(tx, { billingAccountId: BA, workspaceId: WS, runId: RUN, credits: 840, idempotencyKey: `hold:${RUN}` });
    await tx.query("update runs set hold_ledger_id = $2, parked_until = $3 where id = $1", [RUN, hold.ledgerId, new Date(NOW.getTime() - 1000)]);
  });
}, 60_000);
afterAll(async () => {
  await admin?.end();
});

describe.skipIf(!DATABASE_URL)("parked sweep under a real row lock (R6FIX.61)", () => {
  it("waits for an uncommitted gate approval, then leaves the run and its hold alone", async () => {
    // only this file's run: the database is shared with the other server-Postgres files.
    const systemExec: SqlClient = {
      query: async (sql, params) => {
        const scan = await system.query(sql, params);
        return { rows: scan.rows.filter((r) => (r as { run_id: string }).run_id === RUN) };
      },
    };
    const user = await admin!.connect();
    try {
      await user.query("begin");
      await user.query("update runs set state = 'queued' where id = $1", [RUN]);
      const sweeping = handleParkedSweep({ ...deps, systemExec });
      await expect
        .poll(async () => (await admin!.query("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%parked_until < $2%'")).rows[0].n, { timeout: 5_000 })
        .toBeGreaterThan(0);
      await user.query("commit");
      expect(await sweeping).toEqual({ swept: 0, runIds: [] });
    } finally {
      user.release();
    }
    expect((await admin!.query("select state from runs where id = $1", [RUN])).rows[0]).toEqual({ state: "queued" });
    expect(
      (await admin!.query("select available::int, held::int from credit_balances where billing_account_id = $1 and bucket = 'included'", [BA])).rows[0],
    ).toEqual({ available: 160, held: 840 });
  }, 30_000);
});
