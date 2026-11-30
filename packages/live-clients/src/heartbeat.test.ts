import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HEARTBEAT_STALE_MS, RUN_JOBS, reap } from "@rhema/orchestrator";
import {
  createOrchestratorTestDb,
  makeDeps,
  seedProject,
  seedRun,
  type OrchestratorTestDb,
} from "@rhema/orchestrator/testing";
import { PgHeartbeatStore } from "./heartbeat.js";

// 342_R7REDIS.1 (ADR-139) — the Postgres heartbeat store over the REAL migrated schema (PGlite applies
// every migration, 0066 included). `db.client` is the system seam (the bootstrap superuser), which is
// what prod binds the store to: the api's and the worker's SYSTEM pools.

let db: OrchestratorTestDb;
let store: PgHeartbeatStore;
const T0 = new Date("2026-11-29T12:00:00.000Z");

beforeEach(async () => {
  db = await createOrchestratorTestDb();
  store = new PgHeartbeatStore(db.client);
});
afterEach(() => db.close());

const beat = (runId: string, at: Date, attempt = 1, extra: { cancelRequested?: boolean } = {}) =>
  store.beat({ runId, attempt, workspaceId: "ws_1", at, ...extra });

describe("PgHeartbeatStore (run_heartbeats, 0066)", () => {
  it("beat → get round-trips every field (the timestamp to the millisecond)", async () => {
    const at = new Date("2026-11-29T12:00:00.123Z");
    await beat("run_1", at, 3);
    expect(await store.get("run_1")).toEqual({
      runId: "run_1",
      attempt: 3,
      workspaceId: "ws_1",
      at,
      cancelRequested: false,
    });
    expect(await store.get("missing")).toBeNull();
  });

  it("a later beat overwrites attempt + time in place (one row per run)", async () => {
    await beat("run_1", T0, 1);
    await beat("run_1", new Date(T0.getTime() + 20_000), 2);
    const rows = (await db.client.query("select attempt from run_heartbeats where run_id = 'run_1'", [])).rows;
    expect(rows).toEqual([{ attempt: 2 }]);
    expect((await store.get("run_1"))?.at).toEqual(new Date(T0.getTime() + 20_000));
  });

  it("a beat keeps a pending cancel (the task's beat must not erase a Stop it has not read)", async () => {
    await beat("run_1", T0);
    await store.requestCancel("run_1");
    await beat("run_1", new Date(T0.getTime() + 20_000));
    expect((await store.get("run_1"))?.cancelRequested).toBe(true);
  });

  it("an explicit cancelRequested on the beat wins over the stored flag", async () => {
    await beat("run_1", T0, 1, { cancelRequested: true });
    expect((await store.get("run_1"))?.cancelRequested).toBe(true);
    await beat("run_1", T0, 1, { cancelRequested: false });
    expect((await store.get("run_1"))?.cancelRequested).toBe(false);
  });

  it("requestCancel without a live heartbeat is a no-op (no row is created)", async () => {
    await store.requestCancel("ghost");
    expect(await store.get("ghost")).toBeNull();
  });

  it("requestCancel does not move beat_at (the staleness window is not extended)", async () => {
    await beat("run_1", T0);
    await store.requestCancel("run_1");
    expect((await store.get("run_1"))?.at).toEqual(T0);
  });

  it("clear removes the row", async () => {
    await beat("run_1", T0);
    await store.clear("run_1");
    expect(await store.get("run_1")).toBeNull();
    await store.clear("run_1"); // idempotent
  });

  it("listStale returns exactly the rows older than the cutoff, oldest first", async () => {
    const now = new Date(T0.getTime() + 10 * 60_000);
    await beat("fresh", new Date(now.getTime() - 20_000));
    await beat("edge", new Date(now.getTime() - HEARTBEAT_STALE_MS)); // == cutoff → not stale (strict <)
    await beat("stale", new Date(now.getTime() - 4 * 60_000));
    await beat("older", new Date(now.getTime() - 5 * 60_000));
    const stale = await store.listStale(now, HEARTBEAT_STALE_MS);
    expect(stale.map((r) => r.runId)).toEqual(["older", "stale"]);
  });

  it("a row older than the retired 15-min Redis TTL is STILL listed (no silent loss of an orphan)", async () => {
    const now = new Date(T0.getTime() + 60 * 60_000);
    await beat("ancient", T0); // an hour old — the Redis key would have evaporated at 15 min
    expect((await store.listStale(now, HEARTBEAT_STALE_MS)).map((r) => r.runId)).toEqual(["ancient"]);
  });

  it("the user-serving role is denied the table (system tier — the census pins it `-`)", async () => {
    await expect(
      db.txRunner.run("ws_1", (tx) => tx.query("select run_id from run_heartbeats", [])),
    ).rejects.toThrow(/permission denied/i);
  });
});

describe("the reaper over the Postgres store (§12.4; the no-fallback consumer)", () => {
  let seed: Awaited<ReturnType<typeof seedProject>>;
  const runRow = async (runId: string) =>
    (
      await db.txRunner.run(seed.workspaceId, (tx) =>
        tx.query("select state, current_attempt from runs where id = $1", [runId]),
      )
    ).rows[0] as { state: string; current_attempt: number };

  beforeEach(async () => {
    seed = await seedProject(db);
    await seedRun(db, { runId: "run_dead", workspaceId: seed.workspaceId, projectId: seed.projectId, state: "running", currentAttempt: 1 });
    await seedRun(db, { runId: "run_live", workspaceId: seed.workspaceId, projectId: seed.projectId, state: "running", currentAttempt: 1 });
  });

  it("a stale beat is orphaned + re-enqueued; a fresh beat is untouched; the reaped row is cleared", async () => {
    const deps = { ...makeDeps(db), heartbeats: store };
    const now = deps.clock.now();
    await store.beat({ runId: "run_dead", attempt: 1, workspaceId: seed.workspaceId, at: new Date(now.getTime() - 4 * 60_000) });
    await store.beat({ runId: "run_live", attempt: 1, workspaceId: seed.workspaceId, at: new Date(now.getTime() - 20_000) });

    expect(await reap(deps)).toEqual([{ runId: "run_dead", action: "reenqueued", attempt: 2 }]);
    expect(await runRow("run_dead")).toEqual({ state: "queued", current_attempt: 2 });
    expect(await runRow("run_live")).toEqual({ state: "running", current_attempt: 1 });
    expect(deps.queue.ofName(RUN_JOBS.resume).map((j) => j.singletonKey)).toEqual(["run_dead"]);
    expect(await store.get("run_dead")).toBeNull();
    expect(await store.get("run_live")).not.toBeNull();
    // a second pass is quiet — nothing is reaped twice.
    expect(await reap(deps)).toEqual([]);
  });

  it("a stale row for a run that already went terminal is skipped and cleared (self-healing)", async () => {
    const deps = { ...makeDeps(db), heartbeats: store };
    await db.txRunner.run(seed.workspaceId, (tx) =>
      tx.query("update runs set state = 'completed' where id = 'run_dead'", []),
    );
    await store.beat({
      runId: "run_dead",
      attempt: 1,
      workspaceId: seed.workspaceId,
      at: new Date(deps.clock.now().getTime() - 30 * 60_000),
    });
    expect(await reap(deps)).toEqual([{ runId: "run_dead", action: "skipped", reason: "state completed" }]);
    expect(await store.get("run_dead")).toBeNull();
  });

  it("a stale row for a run that no longer exists is skipped and cleared", async () => {
    const deps = { ...makeDeps(db), heartbeats: store };
    await store.beat({
      runId: "run_purged",
      attempt: 1,
      workspaceId: seed.workspaceId,
      at: new Date(deps.clock.now().getTime() - 4 * 60_000),
    });
    expect(await reap(deps)).toEqual([{ runId: "run_purged", action: "skipped", reason: "not_found" }]);
    expect(await store.get("run_purged")).toBeNull();
  });
});
