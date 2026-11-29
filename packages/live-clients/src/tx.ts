// The live `TxRunner` binding (D-P0.08-1): one transaction per run, scoped to the RLS tenant, over a
// node-postgres `pg.Pool`. Checks out a dedicated pooled client so `BEGIN` / `SET LOCAL app.tenant_id` /
// `COMMIT` all run on the SAME connection, then releases it. The tenant is set through @rhema/db's `withTenant`
// (the single sanctioned place — REQ-DATA-4), so a state transition and its event append commit or roll back
// together. `pg`'s `PoolClient.query` is structurally the orchestrator's `SqlClient`; a thin adapter narrows it
// to the two-arg shape the seam declares. This is a thin wrapper over a heavy client library — its correctness
// is proven on the wire (a live `pg` round-trip; the offline test skips without `DATABASE_URL`).

import type { Pool, PoolClient } from "pg";
import { withTenant } from "@rhema/db";
import { beginDeferredWakes, drainDeferredWakes } from "@rhema/orchestrator";
import type { SqlClient, TxRunner } from "@rhema/orchestrator";

/** Narrow a `pg` `PoolClient` to the orchestrator's `SqlClient` (query text + params → `{ rows }`). */
export function pgClientToSqlClient(client: Pick<PoolClient, "query">): SqlClient {
  return {
    async query(sql: string, params?: readonly unknown[]): Promise<{ rows: unknown[] }> {
      const res = await client.query(sql, params ? [...params] : undefined);
      return { rows: res.rows as unknown[] };
    },
  };
}

/** `TxRunner` over a `pg.Pool` — the deploy binding behind the orchestrator's tx seam. */
export class PgPoolTxRunner implements TxRunner {
  /**
   * `opts.role` pins a transaction-local `ROLE` inside every tenant transaction (SEC.1; REQ-SPEC-30) —
   * prod passes `USER_SERVING_ROLE` so a `DATABASE_URL` mispointed at a bypass role still cannot see
   * cross-tenant rows on the tenant path.
   */
  constructor(
    private readonly pool: Pool,
    private readonly opts: { role?: string } = {},
  ) {}

  async run<T>(tenantId: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let wakes: ReturnType<typeof beginDeferredWakes>;
    let result: T;
    try {
      // withTenant issues BEGIN / SET LOCAL ROLE / SET LOCAL app.tenant_id / COMMIT|ROLLBACK on this one
      // checked-out connection. D-SLO.1-6 (lever 2): the sql client registers the tx's deferred-wake bag,
      // so `SqlEventWriter.append` queues its fan-out wakeup instead of publishing mid-transaction — an
      // in-tx wakeup lands before the rows are visible and is wasted (the tail then rides the 10 s safety
      // poll). The bag drains only after `withTenant`'s COMMIT resolves; a rollback drains nothing.
      const tx = pgClientToSqlClient(client);
      wakes = beginDeferredWakes(tx);
      result = await withTenant(client, tenantId, () => fn(tx), this.opts);
    } finally {
      client.release();
    }
    // 342_R7REDIS.1 (ADR-139) — drain AFTER the connection is back in the pool: a wakeup is now a
    // `pg_notify` that checks out a connection from this same pool, so draining while still holding the
    // tx's connection could exhaust a bounded pool (N concurrent commits each waiting on an N+1th
    // connection — a deadlock under the api pool's default no-wait-timeout).
    await drainDeferredWakes(wakes);
    return result;
  }
}
