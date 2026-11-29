import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { applyMigrationsPinned } from "@rhema/db";
import { createSharedIpEmailThrottle } from "@rhema/contracts";
import {
  PgHeartbeatStore,
  PgRunEventBus,
  createPgThrottleStore,
  pgListenConnector,
} from "@rhema/live-clients";

// 342_R7REDIS.1 (ADR-139) — the ex-Redis coordination seams on a SERVER Postgres (the CI `postgres:16`
// service via DATABASE_URL): the legs PGlite cannot prove because it is a single in-process session —
// real concurrency on the throttle upsert, and a NOTIFY from one connection reaching a LISTEN on another.
// Every app-side leg connects AS `rhema_app_login` (the prod user-serving role) so the 0066 grants are what
// is exercised, not the bootstrap superuser's. Skips when DATABASE_URL is unset.

const DATABASE_URL = process.env.DATABASE_URL;
const admin = DATABASE_URL ? new pg.Pool({ connectionString: DATABASE_URL }) : null;
let userUrl = "";
let user: pg.Pool | null = null;

const exec = (p: pg.Pool) => ({
  query: (sql: string, params?: readonly unknown[]) =>
    p.query(sql, params ? [...params] : undefined).then((r) => ({ rows: r.rows as unknown[] })),
});

beforeAll(async () => {
  if (!admin) return;
  await applyMigrationsPinned(admin);
  // the SAME throwaway password server-postgres.test.ts sets — the two files run in parallel on one DB.
  await admin.query(`alter role rhema_app_login login password 'sec1-ci-probe'`);
  userUrl = DATABASE_URL!.replace(/\/\/[^@]+@/, "//rhema_app_login:sec1-ci-probe@");
  user = new pg.Pool({ connectionString: userUrl, max: 20 });
  await admin.query("delete from rate_limit_buckets; delete from run_heartbeats");
});
afterAll(async () => {
  await user?.end();
  await admin?.end();
});

describe.skipIf(!DATABASE_URL)("live coordination on a server Postgres (342_R7REDIS.1)", () => {
  it("throttle upsert is atomic: 50 concurrent hits on ONE key return exactly the counts 1..50", async () => {
    const store = createPgThrottleStore(exec(user!));
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.incrWithTtl("rl:ci:ip:concurrent", 60_000)),
    );
    expect(results.map((r) => r.count).sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    // one anchored window: every hit saw the same expiry (±1 ms rounding)
    const ttls = results.map((r) => r.ttlMs);
    expect(Math.max(...ttls) - Math.min(...ttls)).toBeLessThan(5_000);
    const rows = (await admin!.query("select count from rate_limit_buckets where key = 'rl:ci:ip:concurrent'")).rows;
    expect(rows).toEqual([{ count: 50 }]);
  });

  it("the shared throttle admits EXACTLY the limit under a concurrent burst (no lost update, no overshoot)", async () => {
    const th = createSharedIpEmailThrottle(createPgThrottleStore(exec(user!)), {
      perIp: 5,
      perEmail: 1_000,
      windowMs: 60_000,
      keyPrefix: "rl:ci-burst",
    });
    const verdicts = await Promise.all(Array.from({ length: 30 }, () => th.attempt("198.51.100.7")));
    expect(verdicts.filter((v) => v.allowed)).toHaveLength(5);
    expect(verdicts.filter((v) => !v.allowed).every((v) => (v.retryAfterSec ?? 0) >= 1)).toBe(true);
  });

  it("NOTIFY on one connection wakes a LISTEN on another, as the user role, well inside the 2 s target", async () => {
    const sub = new PgRunEventBus({ publishDb: exec(user!), connectListener: pgListenConnector(userUrl) });
    const pub = new PgRunEventBus({ publishDb: exec(user!) }); // publish-only, like the worker
    try {
      const got: number[] = [];
      let connected!: () => void;
      const ready = new Promise<void>((r) => (connected = r));
      let seen!: (ms: number) => void;
      const delivered = new Promise<number>((r) => (seen = r));
      let t0 = 0;
      sub.subscribe("run_ci_1", (seq) => {
        if (seq === 0) return connected(); // the on-LISTEN wake
        got.push(seq);
        seen(Date.now() - t0);
      });
      sub.subscribe("run_ci_other", (seq) => {
        if (seq !== 0) got.push(-1); // 0 is the on-LISTEN wake every tail gets
      });
      await ready;
      t0 = Date.now();
      await pub.publish("run_ci_1", 17);
      const ms = await delivered;
      expect(got).toEqual([17]); // routed to its run only
      expect(ms).toBeLessThan(2_000);
    } finally {
      await sub.close();
      await pub.close();
    }
  });

  it("the user-serving role is denied run_heartbeats; the system role runs the store", async () => {
    await expect(user!.query("select run_id from run_heartbeats")).rejects.toThrow(/permission denied/i);
    const store = new PgHeartbeatStore(exec(admin!));
    const at = new Date("2026-11-29T12:00:00.000Z");
    await store.beat({ runId: "run_ci_hb", attempt: 1, workspaceId: "ws_ci", at });
    await store.requestCancel("run_ci_hb");
    await store.beat({ runId: "run_ci_hb", attempt: 1, workspaceId: "ws_ci", at: new Date(at.getTime() + 20_000) });
    expect(await store.get("run_ci_hb")).toMatchObject({ cancelRequested: true, attempt: 1 });
    expect((await store.listStale(new Date(at.getTime() + 10 * 60_000), 3 * 60_000)).map((r) => r.runId)).toEqual([
      "run_ci_hb",
    ]);
    await store.clear("run_ci_hb");
  });
});
