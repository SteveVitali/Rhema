import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlClient } from "@rhema/orchestrator";
import { SqlHoldLedger } from "./sql-ledger.js";
import { findExpiredParkedRuns, sweepExpiredParkedRuns, type ParkedRunRef } from "./parked.js";
import {
  createLedgerTestDb,
  seedProject,
  seedRun,
  seedBalances,
  testEntryDeps,
  readBalances,
  type LedgerTestDb,
} from "./testing/index.js";

// REQ-SPEC-24.4 / §12.4: a run parked ≤ 30 days auto-cancels with its hold released. P0.08 stamps
// `parked_until`; this sweep finds the expired ones and cancels + releases each in one transaction.

let db: LedgerTestDb;
const WS = "ws_seed";
const BA = "ba_seed";
const NOW = new Date("2026-10-05T00:00:00Z");

beforeEach(async () => {
  db = await createLedgerTestDb();
  await seedProject(db, { workspaceId: WS, billingAccountId: BA });
});
afterEach(() => db.close());

async function seedParkedHeldRun(runId: string, parkedUntil: Date, state = "waiting_gate"): Promise<void> {
  await seedBalances(db, { billingAccountId: BA, balances: { included: 1000 } });
  await seedRun(db, { runId, workspaceId: WS, state, capCredits: 840, holdLedgerId: `h_${runId}` });
  const led = new SqlHoldLedger(testEntryDeps());
  await db.txRunner.run(WS, (tx) => led.hold(tx, { billingAccountId: BA, workspaceId: WS, runId, credits: 840, idempotencyKey: `hold:${runId}` }));
  await db.txRunner.run(WS, (tx) => tx.query("update runs set parked_until = $2 where id = $1", [runId, parkedUntil]));
}

const sweepDeps = (cancel: (tx: SqlClient, ref: ParkedRunRef) => Promise<void>) => ({
  ledger: new SqlHoldLedger(testEntryDeps()),
  runTx: (ws: string, fn: (tx: SqlClient) => Promise<void>) => db.txRunner.run(ws, fn),
  cancel,
});

describe("parked-run auto-cancel with release", () => {
  it("finds only runs whose 30-day park has elapsed", async () => {
    await seedParkedHeldRun("expired", new Date(NOW.getTime() - 1000));
    await seedParkedHeldRun("fresh", new Date(NOW.getTime() + 1000));
    const found = await findExpiredParkedRuns(db.client, NOW);
    expect(found.map((r) => r.runId)).toEqual(["expired"]);
    expect(found[0]).toMatchObject({ workspaceId: WS, billingAccountId: BA, holdLedgerId: "h_expired" });
  });

  it("cancels the expired run AND releases its hold in one pass", async () => {
    await seedParkedHeldRun("expired", new Date(NOW.getTime() - 1000));
    // before: 840 held, 160 available
    expect((await readBalances(db, BA)).included).toEqual({ available: 160, held: 840 });

    const cancel = vi.fn(async (tx: SqlClient, ref: ParkedRunRef) => {
      await tx.query("update runs set state = 'cancelled', ended_at = now() where id = $1", [ref.runId]);
    });
    const res = await sweepExpiredParkedRuns(db.client, sweepDeps(cancel), NOW);

    expect(res).toEqual({ swept: 1, runIds: ["expired"] });
    expect(cancel).toHaveBeenCalledOnce();
    // the hold is fully released — no leaked reservation (REQ-SPEC-24.4)
    expect((await readBalances(db, BA)).included).toEqual({ available: 1000, held: 0 });
    const state = (await db.client.query("select state from runs where id='expired'")).rows[0];
    expect(state).toEqual({ state: "cancelled" });
  });

  it("leaves fresh parked runs untouched", async () => {
    await seedParkedHeldRun("fresh", new Date(NOW.getTime() + 24 * 60 * 60 * 1000));
    const cancel = vi.fn(async () => {});
    const res = await sweepExpiredParkedRuns(db.client, sweepDeps(cancel), NOW);
    expect(res.swept).toBe(0);
    expect(cancel).not.toHaveBeenCalled();
    expect((await readBalances(db, BA)).included).toEqual({ available: 160, held: 840 });
  });
});

// R6FIX.61 (F-R6FIX.60-1) — the sweep acts on a list it read earlier, so a run can leave its expired park (the
// user approves the gate) before its own transaction opens. Such a run is live: it must keep its hold.
describe("a run that moves on between the scan and its own transaction", () => {
  /** The system scan as the sweep sees it, with `after` committing right behind it. */
  const scanThen = (after: () => Promise<unknown>): SqlClient => ({
    query: async (sql, params) => {
      const res = await db.client.query(sql, params);
      await after();
      return res;
    },
  });
  /** The worker's real callback: cancels a parked run, declines any other. */
  const cancelIfParked = () =>
    vi.fn(async (tx: SqlClient, ref: ParkedRunRef) => {
      await tx.query(
        "update runs set state = 'cancelled', ended_at = now() where id = $1 and state in ('waiting_gate', 'awaiting_consent')",
        [ref.runId],
      );
    });
  const setRun = (runId: string, state: string, parkedUntil: Date) =>
    db.txRunner.run(WS, (tx) => tx.query("update runs set state = $2, parked_until = $3 where id = $1", [runId, state, parkedUntil]));
  const stateOf = async (runId: string) =>
    ((await db.client.query("select state from runs where id = $1", [runId])).rows[0] as { state: string }).state;
  const EXPIRED = new Date(NOW.getTime() - 1000);

  it("keeps the hold of a run whose gate was just approved, and does not count it as swept", async () => {
    await seedParkedHeldRun("approved", EXPIRED);
    const res = await sweepExpiredParkedRuns(
      scanThen(() => setRun("approved", "queued", EXPIRED)), // approval leaves the old deadline on the row
      sweepDeps(cancelIfParked()),
      NOW,
    );
    expect(await stateOf("approved")).toBe("queued");
    expect((await readBalances(db, BA)).included).toEqual({ available: 160, held: 840 });
    expect(res).toEqual({ swept: 0, runIds: [] });
  });

  it("leaves the run's one release usable: a later top-up hold and the final release still settle to zero held", async () => {
    await seedParkedHeldRun("approved", EXPIRED);
    await sweepExpiredParkedRuns(scanThen(() => setRun("approved", "queued", EXPIRED)), sweepDeps(cancelIfParked()), NOW);
    const led = new SqlHoldLedger(testEntryDeps());
    const args = { billingAccountId: BA, workspaceId: WS, runId: "approved" };
    await db.txRunner.run(WS, (tx) => led.hold(tx, { ...args, credits: 100, idempotencyKey: "hold-delta:approved:g1" }));
    await db.txRunner.run(WS, (tx) => led.release(tx, { ...args, holdLedgerId: "h_approved", idempotencyKey: "release:approved" }));
    expect((await readBalances(db, BA)).included).toEqual({ available: 1000, held: 0 });
  });

  it("leaves a run that has already parked again at a new gate, with a new deadline", async () => {
    await seedParkedHeldRun("reparked", EXPIRED);
    const res = await sweepExpiredParkedRuns(
      scanThen(() => setRun("reparked", "waiting_gate", new Date(NOW.getTime() + 30 * 86_400_000))),
      sweepDeps(cancelIfParked()),
      NOW,
    );
    expect(await stateOf("reparked")).toBe("waiting_gate");
    expect((await readBalances(db, BA)).included).toEqual({ available: 160, held: 840 });
    expect(res.swept).toBe(0);
  });

  it("still sweeps the other expired runs of the same pass, and a second pass changes nothing", async () => {
    // one balance row, two holds of 400: `approved` moves on, `expired` does not.
    await seedBalances(db, { billingAccountId: BA, balances: { included: 1000 } });
    const led = new SqlHoldLedger(testEntryDeps());
    for (const [runId, ago] of [["approved", 2000], ["expired", 1000]] as const) {
      await seedRun(db, { runId, workspaceId: WS, state: "waiting_gate", capCredits: 400, holdLedgerId: `h_${runId}` });
      await db.txRunner.run(WS, (tx) => led.hold(tx, { billingAccountId: BA, workspaceId: WS, runId, credits: 400, idempotencyKey: `hold:${runId}` }));
      await setRun(runId, "waiting_gate", new Date(NOW.getTime() - ago));
    }
    const res = await sweepExpiredParkedRuns(scanThen(() => setRun("approved", "queued", EXPIRED)), sweepDeps(cancelIfParked()), NOW);
    expect(res).toEqual({ swept: 1, runIds: ["expired"] });
    expect(await stateOf("expired")).toBe("cancelled");
    expect((await readBalances(db, BA)).included).toEqual({ available: 600, held: 400 });

    expect((await sweepExpiredParkedRuns(db.client, sweepDeps(cancelIfParked()), NOW)).swept).toBe(0);
    expect((await readBalances(db, BA)).included).toEqual({ available: 600, held: 400 });
  });
});
