import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PgRunEventBus,
  RUN_EVENTS_CHANNEL,
  decodeRunEventPayload,
  encodeRunEventPayload,
  type ListenSession,
} from "./event-bus.js";

// 342_R7REDIS.1 (ADR-139) — the LISTEN/NOTIFY bus's dispatch/refcount/lifecycle logic against a fake
// session. The wire leg (a real NOTIFY reaching a real LISTEN on postgres:16) is
// integration/src/live-coordination-pg.test.ts.

class FakeSession implements ListenSession {
  readonly channels: string[] = [];
  closed = false;
  private notify: ((channel: string, payload: string | undefined) => void) | null = null;
  private closeHandler: ((err?: unknown) => void) | null = null;
  listen(channel: string): Promise<void> {
    this.channels.push(channel);
    return Promise.resolve();
  }
  onNotification(h: (channel: string, payload: string | undefined) => void): void {
    this.notify = h;
  }
  onClose(h: (err?: unknown) => void): void {
    this.closeHandler = h;
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
  /** test helper: a NOTIFY arriving on this connection. */
  emit(payload: string | undefined, channel = RUN_EVENTS_CHANNEL): void {
    this.notify?.(channel, payload);
  }
  /** test helper: the connection dropping. */
  drop(err: unknown = new Error("terminated")): void {
    this.closeHandler?.(err);
  }
}

function harness(opts: { failFirst?: number } = {}) {
  const sessions: FakeSession[] = [];
  const published: { sql: string; params?: readonly unknown[] }[] = [];
  let failures = opts.failFirst ?? 0;
  const errors: unknown[] = [];
  const bus = new PgRunEventBus({
    publishDb: {
      query: (sql, params) => {
        published.push({ sql, ...(params ? { params } : {}) });
        return Promise.resolve({ rows: [] });
      },
    },
    connectListener: () => {
      if (failures > 0) {
        failures--;
        return Promise.reject(new Error("connect ECONNREFUSED"));
      }
      const s = new FakeSession();
      sessions.push(s);
      return Promise.resolve(s);
    },
    idleCloseMs: 1_000,
    reconnectDelayMs: 100,
    maxReconnectDelayMs: 400,
    onError: (e) => errors.push(e),
  });
  return { bus, sessions, published, errors };
}

/** Let the bus's connect promise chain settle. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("payload codec", () => {
  it("encodes <runId>:<seq> and decodes it back", () => {
    expect(encodeRunEventPayload("01JRUN", 42)).toBe("01JRUN:42");
    expect(decodeRunEventPayload("01JRUN:42")).toEqual({ runId: "01JRUN", seq: 42 });
  });
  it("rejects malformed payloads", () => {
    for (const bad of [undefined, "", "noseq", ":5", "run:", "run:abc"]) {
      expect(decodeRunEventPayload(bad)).toBeNull();
    }
  });
});

describe("PgRunEventBus", () => {
  it("publish is one pg_notify on the shared channel with an ids-only payload", async () => {
    const { bus, published } = harness();
    await bus.publish("run_1", 7);
    expect(published).toEqual([{ sql: "select pg_notify($1, $2)", params: [RUN_EVENTS_CHANNEL, "run_1:7"] }]);
  });

  it("opens NO listen connection until a tail subscribes (publish-only processes hold none)", async () => {
    const { bus, sessions } = harness();
    await bus.publish("run_1", 1);
    await settle();
    expect(sessions).toHaveLength(0);
    expect(bus.listening).toBe(false);
  });

  it("one LISTEN connection multiplexes every run; notifications route by run id", async () => {
    const { bus, sessions } = harness();
    const a: number[] = [];
    const b: number[] = [];
    bus.subscribe("run_a", (s) => a.push(s));
    bus.subscribe("run_b", (s) => b.push(s));
    await settle();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.channels).toEqual([RUN_EVENTS_CHANNEL]);
    a.length = 0; // drop the on-connect wake
    b.length = 0;
    sessions[0]!.emit("run_a:5");
    sessions[0]!.emit("run_b:9");
    sessions[0]!.emit("run_c:1"); // nobody tails run_c
    expect(a).toEqual([5]);
    expect(b).toEqual([9]);
  });

  it("ignores malformed payloads and foreign channels", async () => {
    const { bus, sessions } = harness();
    const got: number[] = [];
    bus.subscribe("run_a", (s) => got.push(s));
    await settle();
    got.length = 0;
    sessions[0]!.emit("garbage");
    sessions[0]!.emit("run_a:NaN");
    sessions[0]!.emit("run_a:3", "some_other_channel");
    expect(got).toEqual([]);
  });

  it("wakes every local tail once when the LISTEN is established (covers the connect window)", async () => {
    const { bus } = harness();
    const got: number[] = [];
    bus.subscribe("run_a", (s) => got.push(s));
    await settle();
    expect(got).toEqual([0]);
  });

  it("refcounts: a run's last unsubscribe stops its delivery; others keep theirs", async () => {
    const { bus, sessions } = harness();
    const a1: number[] = [];
    const a2: number[] = [];
    const off1 = bus.subscribe("run_a", (s) => a1.push(s));
    bus.subscribe("run_a", (s) => a2.push(s));
    await settle();
    off1();
    off1(); // idempotent
    sessions[0]!.emit("run_a:4");
    expect(a1).toEqual([0]);
    expect(a2).toEqual([0, 4]);
  });

  it("closes the LISTEN connection after the idle grace once the last tail leaves", async () => {
    const { bus, sessions } = harness();
    const off = bus.subscribe("run_a", () => undefined);
    await settle();
    off();
    await vi.advanceTimersByTimeAsync(999);
    expect(sessions[0]!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessions[0]!.closed).toBe(true);
    expect(bus.listening).toBe(false);
  });

  it("a tail re-subscribing inside the idle grace reuses the open connection", async () => {
    const { bus, sessions } = harness();
    const off = bus.subscribe("run_a", () => undefined);
    await settle();
    off();
    await vi.advanceTimersByTimeAsync(500);
    bus.subscribe("run_a", () => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.closed).toBe(false);
  });

  it("reconnects after a dropped connection and wakes the tails so the gap is read at once", async () => {
    const { bus, sessions, errors } = harness();
    const got: number[] = [];
    bus.subscribe("run_a", (s) => got.push(s));
    await settle();
    got.length = 0;
    sessions[0]!.drop();
    expect(bus.listening).toBe(false);
    expect(errors).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(sessions).toHaveLength(2);
    expect(bus.listening).toBe(true);
    expect(got).toEqual([0]); // the post-reconnect wake
    sessions[1]!.emit("run_a:8");
    expect(got).toEqual([0, 8]);
  });

  it("backs off on connect failures (doubling, capped) and recovers", async () => {
    const { bus, sessions, errors } = harness({ failFirst: 3 });
    bus.subscribe("run_a", () => undefined);
    await settle();
    expect(errors).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100); // retry 1 → fails
    await settle();
    expect(errors).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(199); // next delay is 200 ms
    await settle();
    expect(errors).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(errors).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(400); // capped at 400
    await settle();
    expect(sessions).toHaveLength(1);
    expect(bus.listening).toBe(true);
  });

  it("does not reconnect a dropped connection when nobody is subscribed", async () => {
    const { bus, sessions } = harness();
    const off = bus.subscribe("run_a", () => undefined);
    await settle();
    off();
    sessions[0]!.drop();
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(sessions).toHaveLength(1);
  });

  it("close() shuts the connection and stops reconnecting", async () => {
    const { bus, sessions } = harness();
    bus.subscribe("run_a", () => undefined);
    await settle();
    await bus.close();
    expect(sessions[0]!.closed).toBe(true);
    bus.subscribe("run_b", () => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(sessions).toHaveLength(1);
  });

  it("a throwing listener is contained: other tails still wake and the session stays up", async () => {
    const { bus, sessions, errors } = harness();
    const got: number[] = [];
    bus.subscribe("run_a", () => {
      throw new Error("sink exploded");
    });
    bus.subscribe("run_a", (s) => got.push(s));
    await settle();
    expect(bus.listening).toBe(true); // the on-connect wake threw, the connection survived
    sessions[0]!.emit("run_a:2");
    expect(got).toEqual([0, 2]);
    expect(errors.length).toBe(2);
    expect(sessions).toHaveLength(1);
  });

  it("a bus with no connectListener is publish-only (subscribe is inert, the safety poll serves)", async () => {
    const bus = new PgRunEventBus({ publishDb: { query: () => Promise.resolve({ rows: [] }) } });
    const off = bus.subscribe("run_a", () => undefined);
    await settle();
    expect(bus.listening).toBe(false);
    off();
  });
});
