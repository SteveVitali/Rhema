import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSharedIpEmailThrottle } from "@rhema/contracts";
import type { SqlClient } from "@rhema/orchestrator";
import { createOrchestratorTestDb, type OrchestratorTestDb } from "@rhema/orchestrator/testing";
import { createPgThrottleStore } from "./throttle-store.js";

// 342_R7REDIS.1 (ADR-139) — the Postgres shared throttle store over the real migrated schema (PGlite),
// queried as the api queries it: the user-serving role (`rhema_app_login`, through the tenant-tx runner),
// so a missing 0066 grant turns this red. The concurrency/atomicity leg needs real parallel sessions and
// lives on the server-Postgres integration suite (integration/src/live-coordination-pg.test.ts).

let db: OrchestratorTestDb;
let asUser: SqlClient;
beforeEach(async () => {
  db = await createOrchestratorTestDb();
  asUser = { query: (sql, params) => db.txRunner.run("ws_rl", (tx) => tx.query(sql, params)) };
});
afterEach(() => db.close());

const expire = (key: string) =>
  db.client.query("update rate_limit_buckets set expires_at = now() - interval '1 second' where key = $1", [key]);

describe("createPgThrottleStore (rate_limit_buckets, 0066)", () => {
  it("counts up inside one window and reports the remaining TTL", async () => {
    const store = createPgThrottleStore(asUser);
    const a = await store.incrWithTtl("rl:signup:ip:abc", 60_000);
    const b = await store.incrWithTtl("rl:signup:ip:abc", 60_000);
    const c = await store.incrWithTtl("rl:signup:ip:abc", 60_000);
    expect([a.count, b.count, c.count]).toEqual([1, 2, 3]);
    for (const r of [a, b, c]) {
      expect(r.ttlMs).toBeGreaterThan(55_000);
      expect(r.ttlMs).toBeLessThanOrEqual(60_000);
    }
  });

  it("the window is ANCHORED: later hits do not extend it", async () => {
    const store = createPgThrottleStore(asUser);
    await store.incrWithTtl("k", 60_000);
    const before = (await db.client.query("select expires_at from rate_limit_buckets where key = 'k'", [])).rows[0];
    await store.incrWithTtl("k", 60_000);
    const after = (await db.client.query("select expires_at from rate_limit_buckets where key = 'k'", [])).rows[0];
    expect(after).toEqual(before);
  });

  it("an expired window restarts at 1 with a fresh TTL (the row is reused in place)", async () => {
    const store = createPgThrottleStore(asUser);
    await store.incrWithTtl("k", 60_000);
    await store.incrWithTtl("k", 60_000);
    await expire("k");
    const r = await store.incrWithTtl("k", 60_000);
    expect(r.count).toBe(1);
    expect(r.ttlMs).toBeGreaterThan(55_000);
    expect((await db.client.query("select count(*)::int n from rate_limit_buckets", [])).rows).toEqual([{ n: 1 }]);
  });

  it("keys are independent", async () => {
    const store = createPgThrottleStore(asUser);
    await store.incrWithTtl("a", 60_000);
    await store.incrWithTtl("a", 60_000);
    expect((await store.incrWithTtl("b", 60_000)).count).toBe(1);
  });

  it("drives the shared dual-dimension throttle: blocks past the limit with a retry hint", async () => {
    const th = createSharedIpEmailThrottle(createPgThrottleStore(asUser), {
      perIp: 3,
      perEmail: 2,
      windowMs: 60_000,
      keyPrefix: "rl:signup",
    });
    expect(await th.attempt("203.0.113.9", "a@x.test")).toEqual({ allowed: true });
    expect(await th.attempt("203.0.113.9", "A@x.test ")).toEqual({ allowed: true }); // email normalized
    const blocked = await th.attempt("203.0.113.9", "a@x.test");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(55);
    // keys carry no raw identifier (invariant #10)
    const keys = (await db.client.query("select key from rate_limit_buckets order by key", [])).rows as { key: string }[];
    expect(keys).toHaveLength(2);
    for (const { key } of keys) {
      expect(key).toMatch(/^rl:signup:(ip|em):[0-9a-f]{24}$/);
      expect(key).not.toContain("203.0.113.9");
      expect(key).not.toContain("x.test");
    }
  });

  it("a database failure THROWS (ADR-039's fallback wrapper owns the degrade)", async () => {
    const store = createPgThrottleStore({ query: () => Promise.reject(new Error("connection terminated")) });
    await expect(store.incrWithTtl("k", 1_000)).rejects.toThrow("connection terminated");
  });
});
