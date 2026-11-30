// The live run-event fan-out binding (D-P0.08b-1; 342_R7REDIS.1 / ADR-139): `RunEventPublisher` +
// `RunEventSubscriber` over Postgres LISTEN/NOTIFY. After a user event is appended, the writer publishes the
// run's high-water seq; every SSE task tailing that run wakes and reads the newly-committed rows from
// Postgres. Postgres rows stay the source of truth — the notification is only a wakeup (§12.5), and the
// tail's 10 s safety re-poll keeps delivery correct when a wakeup is lost.
//
// Wire shape: ONE channel (`rhema_run_events`) carrying `<runId>:<seq>` — ids only, a few dozen bytes
// against Postgres's 8 000-byte payload limit. Publishing is a `pg_notify` on an existing pool (no extra
// connection). Subscribing needs a DEDICATED connection (a LISTEN lives on its session), so the bus opens
// exactly one per process, only while at least one tail is subscribed: opened on the first subscriber,
// closed after an idle grace once the last one leaves (a reconnecting browser re-subscribes inside it),
// and re-opened with backoff if it drops. Every time a LISTEN is (re)established the bus wakes all local
// tails once — a publish that landed while no LISTEN was active is then read immediately instead of
// waiting out the safety poll.
//
// The dispatch/refcount/reconnect logic is written against the minimal `ListenSession` surface so it is
// unit-tested with a fake; `pgListenConnector` is the live binding over a `pg.Client`.

import pg from "pg";
import type { RunEventPublisher, RunEventSubscriber, SqlClient } from "@rhema/orchestrator";

/** The single NOTIFY channel every run's wakeups ride. */
export const RUN_EVENTS_CHANNEL = "rhema_run_events";

/** Encode a wakeup payload (`<runId>:<seq>`). */
export function encodeRunEventPayload(runId: string, seq: number): string {
  return `${runId}:${seq}`;
}

/** Parse a wakeup payload, or null when it is not a well-formed `<runId>:<seq>`. */
export function decodeRunEventPayload(payload: string | undefined): { runId: string; seq: number } | null {
  if (!payload) return null;
  const i = payload.lastIndexOf(":");
  if (i <= 0 || i === payload.length - 1) return null;
  const seq = Number(payload.slice(i + 1));
  if (!Number.isFinite(seq)) return null;
  return { runId: payload.slice(0, i), seq };
}

/** One dedicated LISTEN connection, reduced to what the bus needs. */
export interface ListenSession {
  /** Issue `LISTEN <channel>`. */
  listen(channel: string): Promise<void>;
  /** Register the notification handler (called with the channel and its payload). */
  onNotification(handler: (channel: string, payload: string | undefined) => void): void;
  /** Register the close handler — fires once, on an error or the connection ending. */
  onClose(handler: (err?: unknown) => void): void;
  /** Close the connection (no `onClose` callback for a deliberate close). */
  close(): Promise<void>;
}

export interface PgRunEventBusOptions {
  /** Executes the `pg_notify` (any existing pool — publishing needs no session state). */
  readonly publishDb: SqlClient;
  /** Opens a dedicated LISTEN connection. Omit for a publish-only process (the worker). */
  readonly connectListener?: () => Promise<ListenSession>;
  /** Keep the LISTEN open this long after the last subscriber leaves (default 60 s). */
  readonly idleCloseMs?: number;
  /** First reconnect delay; doubles per failure up to `maxReconnectDelayMs` (default 1 s → 30 s). */
  readonly reconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  /** Error sink for connection problems (error kind only — no payloads are logged). */
  readonly onError?: (err: unknown) => void;
}

/**
 * Postgres-backed run-event bus. Per-run listener sets are refcounted in process; one LISTEN connection
 * multiplexes every tailed run. Malformed payloads are ignored (the safety re-poll keeps delivery correct).
 */
export class PgRunEventBus implements RunEventPublisher, RunEventSubscriber {
  private readonly listeners = new Map<string, Set<(seq: number) => void>>();
  private session: ListenSession | null = null;
  private connecting = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay: number;
  private closed = false;

  constructor(private readonly opts: PgRunEventBusOptions) {
    this.reconnectDelay = opts.reconnectDelayMs ?? 1_000;
  }

  publish(runId: string, seq: number): Promise<void> {
    return this.opts.publishDb
      .query("select pg_notify($1, $2)", [RUN_EVENTS_CHANNEL, encodeRunEventPayload(runId, seq)])
      .then(() => undefined);
  }

  subscribe(runId: string, onSeq: (seq: number) => void): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(onSeq);
    this.cancelIdleClose();
    this.ensureListening();
    return () => {
      const current = this.listeners.get(runId);
      if (!current) return;
      current.delete(onSeq);
      if (current.size === 0) this.listeners.delete(runId);
      if (this.listeners.size === 0) this.scheduleIdleClose();
    };
  }

  /** True while a LISTEN connection is established (test/diagnostic seam). */
  get listening(): boolean {
    return this.session !== null;
  }

  /** Shut the bus down: close the LISTEN connection and stop reconnecting (process shutdown, tests). */
  async close(): Promise<void> {
    this.closed = true;
    this.cancelIdleClose();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const s = this.session;
    this.session = null;
    if (s) await s.close().catch(() => undefined);
  }

  private ensureListening(): void {
    if (this.closed || !this.opts.connectListener) return;
    if (this.session || this.connecting || this.reconnectTimer) return;
    this.connecting = true;
    void this.connect();
  }

  private async connect(): Promise<void> {
    let s: ListenSession | null = null;
    try {
      s = await this.opts.connectListener!();
      const session = s;
      session.onNotification((channel, payload) => this.dispatch(channel, payload));
      session.onClose((err) => {
        if (this.session !== session) return;
        this.session = null;
        if (err !== undefined) this.opts.onError?.(err);
        if (this.listeners.size > 0) this.scheduleReconnect();
      });
      await session.listen(RUN_EVENTS_CHANNEL);
      this.connecting = false;
      if (this.closed || this.listeners.size === 0) {
        // the last subscriber left (or the bus closed) while we were connecting — do not hold the connection.
        await session.close().catch(() => undefined);
        return;
      }
      this.session = session;
      this.reconnectDelay = this.opts.reconnectDelayMs ?? 1_000;
      this.wakeAll();
    } catch (err) {
      this.connecting = false;
      if (s) await s.close().catch(() => undefined);
      this.opts.onError?.(err);
      if (this.listeners.size > 0) this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(delay * 2, this.opts.maxReconnectDelayMs ?? 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.listeners.size > 0) this.ensureListening();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private scheduleIdleClose(): void {
    this.cancelIdleClose();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.listeners.size > 0) return;
      const s = this.session;
      this.session = null;
      if (s) void s.close().catch(() => undefined);
    }, this.opts.idleCloseMs ?? 60_000);
    this.idleTimer.unref?.();
  }

  private cancelIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private dispatch(channel: string, payload: string | undefined): void {
    if (channel !== RUN_EVENTS_CHANNEL) return;
    const msg = decodeRunEventPayload(payload);
    if (!msg) return;
    const set = this.listeners.get(msg.runId);
    if (!set) return;
    for (const fn of [...set]) this.call(fn, msg.seq);
  }

  /** Wake every local tail once (seq 0 — a wakeup carries no data; the tail re-reads Postgres). */
  private wakeAll(): void {
    for (const set of [...this.listeners.values()]) for (const fn of [...set]) this.call(fn, 0);
  }

  /** A throwing listener must never escape into the pg client's emitter (an uncaught exception) or the
   *  connect path (which would tear down a healthy session); the other tails still get their wakeup. */
  private call(fn: (seq: number) => void, seq: number): void {
    try {
      fn(seq);
    } catch (err) {
      this.opts.onError?.(err);
    }
  }
}

/**
 * The live `ListenSession` factory: a dedicated `pg.Client` per LISTEN connection, with TCP keepalive (Cloud
 * Run Direct-VPC egress silently drops idle connections — the same reason the worker's pools set it).
 */
export function pgListenConnector(
  connectionString: string,
  opts: { connectionTimeoutMillis?: number } = {},
): () => Promise<ListenSession> {
  return async () => {
    const client = new pg.Client({
      connectionString,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 15_000,
    });
    let closeHandler: ((err?: unknown) => void) | null = null;
    let done = false;
    const fire = (err?: unknown) => {
      if (done) return;
      done = true;
      closeHandler?.(err);
    };
    // attach before connect so a connect-time socket error is never an unhandled 'error' emit.
    client.on("error", (err) => fire(err));
    client.on("end", () => fire());
    await client.connect();
    return {
      listen: async (channel) => {
        await client.query(`listen ${client.escapeIdentifier(channel)}`);
      },
      onNotification: (handler) => {
        client.on("notification", (msg) => handler(msg.channel, msg.payload));
      },
      onClose: (handler) => {
        closeHandler = handler;
      },
      close: async () => {
        done = true;
        await client.end();
      },
    };
  };
}
