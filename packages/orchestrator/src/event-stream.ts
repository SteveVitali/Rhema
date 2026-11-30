// The SSE delivery path (§12.5): replay-then-tail over the `run_events` store, with exactly-once resumable
// replay keyed on `seq` (`Last-Event-ID`). The route reads ONLY `run_events` — which by construction holds only
// `visibility=user` rows — so an `internal` event can never be served (REQ-ARCH-12; AC2). The bus is a wakeup
// only: every wakeup (and a periodic safety poll) re-reads the actual rows from Postgres, so a lost, early, or
// duplicate publish is at most a no-op and reconnect (`Last-Event-ID`) always replays exactly-once from
// Postgres (REQ-ARCH-13; AC1/AC3). Viewers receive Summary density only; the run's requester may receive up to
// Verbose (REQ-DATA-38).

import type { EventDensity } from "@rhema/contracts";
import { EPHEMERAL_EVENT_TYPES } from "@rhema/contracts";
import type { SqlClient } from "./tx.js";
import type { RunEventSubscriber } from "./event-store.js";
import { TERMINAL_RUN_STATES } from "./state-machine.js";

/** A user-visible event as delivered over SSE (never carries visibility/internal detail). */
export interface StreamedEvent {
  readonly seq: number;
  readonly type: string;
  readonly payload: unknown;
  readonly density: EventDensity;
  readonly agentLabel?: string;
  readonly at: Date;
}

/** Streamable densities, coarsest → finest. `internal` is never streamable (it lives in a separate table). */
const DENSITY_ORDER: readonly EventDensity[] = ["summary", "normal", "verbose"];

/** The densities a viewer at `maxDensity` receives (Summary-only viewers get just `summary`; REQ-DATA-38). */
export function densitiesUpTo(maxDensity: EventDensity): EventDensity[] {
  if (maxDensity === "internal") return [...DENSITY_ORDER]; // never widen to internal; treat as full user set
  const idx = DENSITY_ORDER.indexOf(maxDensity);
  return DENSITY_ORDER.slice(0, idx + 1);
}

export interface ReadEventsOptions {
  /** the finest density to include (default `summary` — the viewer rule). */
  readonly maxDensity?: EventDensity;
  /** cap the number of rows returned (replay paging); default unbounded. */
  readonly limit?: number;
  /**
   * ADR-137 — how to treat EPHEMERAL event types (`chat.token`): `"live-only"` returns them only
   * while the run is non-terminal (replay-class reads — SSE catch-up / `?poll=1` / BFF seeds — so
   * a late subscriber can never replay a finished turn's stale deltas); `"include"` (default)
   * returns them unconditionally (the live tail, which must still deliver the last deltas a
   * just-completed run committed moments before its terminal events).
   */
  readonly ephemeral?: "live-only" | "include";
}

/**
 * Read the run's user events with `seq > afterSeq`, in seq order, at or below `maxDensity`. Reads only
 * `run_events`, so an internal-visibility row can never be returned. Run inside the VIEWER's tenant
 * transaction — RLS then also guarantees cross-tenant isolation. `ephemeral: "live-only"` drops
 * ephemeral rows once the run's `state` is terminal (ADR-137's no-stale-token rule).
 */
export async function readUserEventsAfter(
  tx: SqlClient,
  runId: string,
  afterSeq: number,
  opts: ReadEventsOptions = {},
): Promise<StreamedEvent[]> {
  const densities = densitiesUpTo(opts.maxDensity ?? "summary");
  const limitClause = opts.limit != null ? ` limit ${Math.max(0, Math.floor(opts.limit))}` : "";
  if (opts.ephemeral === "live-only" && EPHEMERAL_EVENT_TYPES.length > 0) {
    // A row of an ephemeral type survives replay ONLY while its run is non-terminal; a terminal run's
    // ephemeral rows are stale by definition (its token deltas' canonical record already landed).
    const res = await tx.query(
      `select e.seq, e.type, e.payload, e.density, e.agent_label, e.at
         from run_events e
        where e.run_id = $1 and e.seq > $2 and e.density = any($3)
          and (e.type <> all($4) or (select r.state from runs r where r.id = $1) <> all($5))
        order by e.seq${limitClause}`,
      [runId, afterSeq, densities, [...EPHEMERAL_EVENT_TYPES], [...TERMINAL_RUN_STATES]],
    );
    return (res.rows as RunEventRow[]).map(toStreamedEvent);
  }
  const res = await tx.query(
    `select seq, type, payload, density, agent_label, at
       from run_events
      where run_id = $1 and seq > $2 and density = any($3)
      order by seq${limitClause}`,
    [runId, afterSeq, densities],
  );
  return (res.rows as RunEventRow[]).map(toStreamedEvent);
}

interface RunEventRow {
  seq: number;
  type: string;
  payload: unknown;
  density: string;
  agent_label: string | null;
  at: Date | string;
}

function toStreamedEvent(r: RunEventRow): StreamedEvent {
  return {
    seq: r.seq,
    type: r.type,
    payload: typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload,
    density: r.density as EventDensity,
    agentLabel: r.agent_label ?? undefined,
    at: r.at instanceof Date ? r.at : new Date(r.at),
  };
}

/** Format one event as an SSE message. `id:` carries the seq so the browser sets `Last-Event-ID` on reconnect. */
export function formatSse(ev: StreamedEvent): string {
  const data = JSON.stringify({
    seq: ev.seq,
    type: ev.type,
    payload: ev.payload,
    density: ev.density,
    at: ev.at instanceof Date ? ev.at.toISOString() : ev.at,
    ...(ev.agentLabel ? { agentLabel: ev.agentLabel } : {}),
  });
  return `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${data}\n\n`;
}

/** The SSE heartbeat comment (§12.5: `: ping` every 25 s to hold the connection open through the ALB). */
export const SSE_PING = ": ping\n\n";

/**
 * ADR-137 — read class: `tail` marks a LIVE-TAIL pass (a pump after the first catch-up completed).
 * Catch-up and poll reads omit it. Ephemeral (`chat.token`) rows replay only on catch-up while the
 * run is non-terminal; the tail always includes them — the deltas a just-completed run committed
 * immediately before its terminal events still must be delivered.
 */
export interface EventReadMode {
  readonly tail?: boolean;
}

/** Reads the run's user events after a seq (a tenant-scoped Postgres read; the streamer's only data source). */
export type EventReader = (afterSeq: number, mode?: EventReadMode) => Promise<StreamedEvent[]>;
/** Writes one SSE chunk to the client connection. */
export type SseSink = (chunk: string) => void | Promise<void>;

/**
 * The exactly-once cursor over a run's user events. `pump()` reads every row past the last emitted seq and
 * writes it once; `lastSeq` only advances, so a re-read (a duplicate wakeup, a replay after reconnect) never
 * re-emits. Both replay and tail are the same `pump()`. Concurrency-safe: overlapping pumps coalesce.
 */
/** One flush sample: the append→flush latency of the OLDEST emitted event in the batch (ms). */
export interface FlushSample {
  readonly emitted: number;
  readonly maxDeliveryMs: number;
  readonly throughSeq: number;
}

export class RunEventStreamer {
  private last: number;
  private pumping = false;
  private dirty = false;
  // SLO.1 — the §13.5 event-delivery sample is LIVE-TAIL latency: append → flush for events appended
  // while this client is attached. The FIRST pump after construction is the catch-up (the connect
  // backlog, or the `Last-Event-ID` replay after reconnect) — its rows were written while no client was
  // listening, so their append→flush delta measures the gap, not delivery. `caughtUp` flips only after
  // that first pump completes; `onFlush` fires solely on post-catch-up passes.
  private caughtUp = false;

  constructor(
    private readonly read: EventReader,
    private readonly sink: SseSink,
    afterSeq = 0,
    // STB.2 / D-P0.08b-3 — per-flush append→flush latency sample (the SLO metric's data path).
    // SLO.1 — called only for LIVE-TAIL flushes (never the initial catch-up/replay).
    private readonly onFlush?: (sample: FlushSample) => void,
  ) {
    this.last = Number.isFinite(afterSeq) && afterSeq > 0 ? afterSeq : 0;
  }

  /** The highest seq delivered so far (the client's effective `Last-Event-ID`). */
  get lastSeq(): number {
    return this.last;
  }

  /**
   * Emit every not-yet-delivered user event (seq > lastSeq), in order, exactly once. Returns the count emitted.
   * If called while a pump is in flight, marks the cursor dirty and lets the in-flight pump pick up the new
   * rows, so concurrent wakeups never interleave or double-emit.
   */
  async pump(): Promise<number> {
    if (this.pumping) {
      this.dirty = true;
      return 0;
    }
    this.pumping = true;
    let emitted = 0;
    let maxDeliveryMs = 0;
    const wasCatchUp = !this.caughtUp;
    try {
      do {
        this.dirty = false;
        // ADR-137 — `tail` marks live-tail passes (post-first-pump): ephemeral rows ride them
        // unconditionally; catch-up/replay passes apply the live-only ephemeral filter.
        const rows = await this.read(this.last, { tail: this.caughtUp });
        for (const ev of rows) {
          if (ev.seq <= this.last) continue; // exactly-once guard
          await this.sink(formatSse(ev));
          this.last = ev.seq;
          emitted++;
          // append→flush latency per event (ev.at is the committed write timestamp).
          const d = Date.now() - ev.at.getTime();
          if (d > maxDeliveryMs) maxDeliveryMs = d;
        }
      } while (this.dirty);
    } finally {
      this.pumping = false;
      // the first pump completes the catch-up — every later pass is the live tail.
      this.caughtUp = true;
    }
    if (emitted > 0 && this.onFlush && !wasCatchUp) {
      try {
        this.onFlush({ emitted, maxDeliveryMs, throughSeq: this.last });
      } catch {
        /* telemetry never interrupts the stream */
      }
    }
    return emitted;
  }

  /** Write the keep-alive ping. */
  ping(): void | Promise<void> {
    return this.sink(SSE_PING);
  }
}

export interface StreamRunEventsOptions {
  readonly runId: string;
  /** the client's `Last-Event-ID` (resume point); 0/undefined starts from the beginning. */
  readonly afterSeq?: number;
  readonly read: EventReader;
  readonly sink: SseSink;
  /** the fan-out subscriber (LISTEN/NOTIFY live); omit or a degraded bus → the safety poll still serves (AC3). */
  readonly subscriber?: RunEventSubscriber;
  /** aborts the stream (client disconnect / run terminal). */
  readonly signal: AbortSignal;
  /** keep-alive interval (§12.5: 25 s). */
  readonly pingIntervalMs?: number;
  /** safety re-poll interval — recovers a lost/early wakeup without waiting for reconnect. */
  readonly pollIntervalMs?: number;
  /** per-flush latency sample hook (STB.2 / D-P0.08b-3; SLO.1) — called once per LIVE-TAIL pump pass
   *  that emitted rows; the initial catch-up/replay pass never samples. */
  readonly onFlush?: (sample: FlushSample) => void;
}

/**
 * Run the replay-then-tail loop until the signal aborts: replay from Postgres (seq > afterSeq), subscribe to
 * the fan-out bus, and on every wakeup / safety-poll re-read Postgres and emit new rows; ping periodically.
 * Postgres is the only source of rows; the bus and poll are just wakeups (the bus is never a source of truth).
 */
export async function streamRunEvents(opts: StreamRunEventsOptions): Promise<void> {
  const streamer = new RunEventStreamer(opts.read, opts.sink, opts.afterSeq ?? 0, opts.onFlush);
  const pingMs = opts.pingIntervalMs ?? 25_000;
  const pollMs = opts.pollIntervalMs ?? 10_000;

  await streamer.pump(); // replay
  if (opts.signal.aborted) return;

  // F-R6FIX.45-2 — wakeup callbacks (bus subscribe, poll, ping) must not discard pump
  // rejections: a throwing sink or failing read used to surface as an unhandled rejection,
  // aborting the response (prod 503 bursts + SSR 500s). Route them into the tail promise —
  // a real tail failure rejects here so the caller can error the stream; an abort still
  // resolves it cleanly. Function declarations are hoisted so a synchronous wakeup during
  // subscribe() can reach `done` before the interval consts initialize.
  await new Promise<void>((resolve, reject) => {
    function done(err?: unknown): void {
      clearInterval(poll);
      clearInterval(ping);
      unsubscribe?.();
      opts.signal.removeEventListener("abort", onAbort);
      if (err === undefined) resolve();
      else reject(err instanceof Error ? err : new Error(String(err)));
    }
    function wake(): void {
      void streamer.pump().catch(done);
    }
    function onAbort(): void {
      done();
    }
    const unsubscribe = opts.subscriber?.subscribe(opts.runId, wake);
    const poll = setInterval(wake, pollMs);
    const ping = setInterval(() => {
      try {
        void Promise.resolve(streamer.ping()).catch(done);
      } catch (err) {
        done(err);
      }
    }, pingMs);
    if (opts.signal.aborted) done();
    else opts.signal.addEventListener("abort", onAbort);
  });
}
