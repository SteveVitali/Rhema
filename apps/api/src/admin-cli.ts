// The operator billing CLI (PRB.08; REQ-BETA-14). OPERATOR-ONLY: it runs outside the request path against
// DATABASE_URL directly, and refuses to do anything without `RHEMA_OPERATOR_ID` — the actor stamped on every
// `admin_actions` audit row (there is no finer auth model for an ops shell; the grant is the env + the audit
// trail). Usage:
//
//   node dist/admin-cli.js house-grant  --billing-account acct_… --credits 200000 --expires 2026-12-31 [--note …]
//   node dist/admin-cli.js house-void   --billing-account acct_… [--credits N] [--note …]
//   node dist/admin-cli.js suspend      --billing-account acct_… [--note …]
//   node dist/admin-cli.js reinstate    --billing-account acct_… [--note …]
//   node dist/admin-cli.js wtp          --workspace ws_… --amount 49 [--source interview]
//   node dist/admin-cli.js refund-review --request urr_… --workspace ws_… (--approve|--deny) [--note …]
//
// Every mutation is an ORDINARY ledger row (`promo` bucket for house credits, `expire` for a void — never a
// direct balance UPDATE) plus its audit row in the same transaction (admin.ts). The workspace the ledger row
// is keyed to resolves from the billing account's first workspace (a beta account is one personal workspace)
// unless `--workspace` is given.

import pg from "pg";
import { PgBoss } from "pg-boss";
import { PgPoolTxRunner, PgBossQueue } from "@rhema/live-clients";
import {
  grantHouseCredits,
  voidHouseCredits,
  suspendAccount,
  reinstateAccount,
  recordAnalyticsEvent,
  materializeRunAnalytics,
  computeBetaDashboard,
  renderBetaDashboard,
  killTrial,
  reconcileBalances,
  decideRefundReview,
  STRIPE_EVENT_JOB,
  type EntryDeps,
} from "@rhema/ledger";
import {
  systemClock,
  randomUlids,
  RUN_JOBS,
  SqlEventWriter,
  type EventWriter,
  type SqlClient,
  type Queue,
} from "@rhema/orchestrator";
import { logSupportAccess } from "./settings-routes.js";

export interface AdminCliDeps extends EntryDeps {
  /** tenant-scoped transactions (ledger + audit rows are tenant-keyed writes). */
  readonly txRunner: { run<T>(workspaceId: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> };
  /** a system read for workspace/account resolution (the operator connection). */
  readonly systemExec: SqlClient;
  /** the operator identity stamped on `admin_actions.actor` — REQUIRED (operator-only gate). */
  readonly operatorId: string;
  /**
   * the pg-boss queue a `reinstate` uses to re-drive the account's withheld deliveries (`run.deliver` per
   * stashed run — the pod's original POST was refused). Unset ⇒ the reinstated runs stay stashed and the
   * CLI prints their ids so the operator can re-drive them by hand.
   */
  readonly queue?: Queue;
  /**
   * DEF.4 — the run-events writer `refund-review --approve` emits `cost.refunded` through (the same
   * whitelisted event the user path writes). Unset ⇒ an approved refund still lands its ledger rows +
   * audit; the event append is dropped (never a silent money row — the request row IS the audit).
   */
  readonly eventWriter?: EventWriter;
  readonly out?: (line: string) => void;
}

/** Resolve the billing account's home workspace (first-created) unless one is given. */
async function resolveWorkspace(deps: AdminCliDeps, billingAccountId: string, explicit?: string): Promise<string> {
  if (explicit) return explicit;
  const row = (
    await deps.systemExec.query(
      "select id from workspaces where billing_account_id = $1 order by created_at, id limit 1",
      [billingAccountId],
    )
  ).rows[0] as { id: string } | undefined;
  if (!row) throw new Error(`no workspace for billing account ${billingAccountId}`);
  return row.id;
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

const USAGE = `rhema admin — operator billing actions (every action is audited; actor = RHEMA_OPERATOR_ID)

  house-grant  --billing-account <id> --credits <n> --expires <YYYY-MM-DD> [--workspace <id>] [--note <s>]
  house-void   --billing-account <id> [--credits <n>] [--workspace <id>] [--note <s>]
  refund-review --request <id> --workspace <id> (--approve|--deny) [--note <s>]
                 (DEF.4 — the §14.4 review verb: SYSTEM-pool decision on a 'pending_review'
                  user_refund_requests row — approve runs the same per-phase refund episode the
                  auto-allowance path would + emits cost.refunded; deny closes without moving money)
  suspend      --billing-account <id> [--workspace <id>] [--note <s>]
  reinstate    --billing-account <id> [--workspace <id>] [--note <s>]
  trial-kill   --billing-account <id> [--workspace <id>] [--note <s>]
                 (the §14.3 workspace kill switch — voids the entitlement + pocket; the ≤60 s bound is
                  enforced on the spend path: holds read trial_killed_at under the same lock)
  wtp          --workspace <id> --amount <usd> [--source interview]
  support-access --user <id> [--workspace <id>] --note <what-was-accessed>
                 (REQ-VIS-11: refuses without a live 72-h grant; writes the user-visible
                  support_access_log row + the admin_actions audit row for the one access)
  beta-report  [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]   (default: the trailing 7 days)
  recompute-balances --billing-account <id> [--apply]
                 (DEF.2 — the deterministic held/available reconcile: DRY-RUN by default — prints the
                  ledger-fold position, the counter-vs-fold divergences and the planned hold backfills;
                  --apply appends the reconcile holds + rewrites credit_balances + audits the repair)
  stripe-redrive --event <evt_…> [--note <s>]
                 (R6FIX.5 — the audited compensation path for a parked stripe_events row whose
                  processed_at stayed NULL: re-enqueue the ordinary stripe.event job — the row +
                  the grant idempotency keys make the replay exactly-once; already-processed rows no-op)
`;

/**
 * Run one CLI invocation; returns the process exit code (0 ok, 2 usage/config error, 1 a failed action).
 * Idempotent by construction: each invocation mints a fresh idempotency key (`--idem` overrides for a
 * deliberate replay test).
 */
export async function runAdminCli(argv: string[], deps: AdminCliDeps): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const [command, ...rest] = argv;
  const billingAccountId = flag(rest, "billing-account");
  const workspaceArg = flag(rest, "workspace");
  const note = flag(rest, "note");
  const idem = flag(rest, "idem") ?? `admin:${command}:${deps.ids("key")}`;

  const acctArgs = (workspaceId: string) => ({
    actor: deps.operatorId,
    workspaceId,
    billingAccountId: billingAccountId ?? "",
    ...(note !== undefined ? { note } : {}),
  });

  try {
    switch (command) {
      case "house-grant": {
        const credits = Number(flag(rest, "credits"));
        const expiresRaw = flag(rest, "expires");
        if (!billingAccountId || !Number.isFinite(credits) || credits <= 0 || !expiresRaw) {
          out(USAGE);
          return 2;
        }
        const expiresAt = new Date(expiresRaw);
        if (Number.isNaN(expiresAt.getTime())) return (out("--expires must be a date (YYYY-MM-DD)"), 2);
        const workspaceId = await resolveWorkspace(deps, billingAccountId, workspaceArg);
        const res = await deps.txRunner.run(workspaceId, (tx) =>
          grantHouseCredits(tx, deps, {
            ...acctArgs(workspaceId),
            credits: Math.trunc(credits),
            expiresAt,
            idempotencyKey: idem,
          }),
        );
        out(
          res.applied
            ? `granted ${Math.trunc(credits)} house credits → ${billingAccountId} (ledger ${res.ledgerId}, audit ${res.auditId})`
            : `no-op: idempotency key already consumed (ledger ${res.ledgerId})`,
        );
        return 0;
      }
      case "house-void": {
        if (!billingAccountId) return (out(USAGE), 2);
        const credits = flag(rest, "credits");
        const workspaceId = await resolveWorkspace(deps, billingAccountId, workspaceArg);
        const res = await deps.txRunner.run(workspaceId, (tx) =>
          voidHouseCredits(tx, deps, {
            ...acctArgs(workspaceId),
            ...(credits != null ? { credits: Math.trunc(Number(credits)) } : {}),
            idempotencyKey: idem,
          }),
        );
        out(`voided ${res.voided} promo credits on ${billingAccountId} (audit ${res.auditId ?? "—"})`);
        return 0;
      }
      case "suspend": {
        if (!billingAccountId) return (out(USAGE), 2);
        const workspaceId = await resolveWorkspace(deps, billingAccountId, workspaceArg);
        const res = await deps.txRunner.run(workspaceId, (tx) =>
          suspendAccount(tx, deps, { ...acctArgs(workspaceId) }),
        );
        out(res.suspended ? `suspended ${billingAccountId}` : `already suspended: ${billingAccountId}`);
        return 0;
      }
      case "reinstate": {
        if (!billingAccountId) return (out(USAGE), 2);
        const workspaceId = await resolveWorkspace(deps, billingAccountId, workspaceArg);
        const res = await deps.txRunner.run(workspaceId, (tx) =>
          reinstateAccount(tx, deps, { ...acctArgs(workspaceId) }),
        );
        out(res.reinstated ? `reinstated ${billingAccountId}` : `not suspended: ${billingAccountId}`);
        // REQ-SPEC-24.7: a clean reinstate un-withholds the account's stashed deliveries — enqueue the
        // `run.deliver` re-drive for each (idempotent: the worker re-checks the account and re-stashes if
        // it suspended again in the gap).
        for (const r of res.withheldRuns) {
          if (deps.queue) {
            await deps.queue.send(RUN_JOBS.deliver, { runId: r.runId, workspaceId: r.workspaceId }, {
              singletonKey: `deliver:${r.runId}`,
            });
            out(`  re-drove withheld delivery → run.deliver ${r.runId}`);
          } else {
            out(`  withheld delivery pending: ${r.runId} (no queue bound — enqueue run.deliver manually)`);
          }
        }
        return 0;
      }
      case "trial-kill": {
        // REQ-GROWTH-15 (P1.16; §14.3) — the abuse kill switch: revoke the account's un-consumed trial
        // entitlement and void its pocket, audited. The ≤60 s void bound is enforced on the spend path
        // itself (SqlHoldLedger.hold reads trial_killed_at under the hold's lock), not a sweeper cadence.
        if (!billingAccountId) return (out(USAGE), 2);
        const workspaceId = await resolveWorkspace(deps, billingAccountId, workspaceArg);
        const res = await deps.txRunner.run(workspaceId, (tx) =>
          killTrial(tx, deps, { ...acctArgs(workspaceId) }),
        );
        out(
          res.killed
            ? `trial killed → ${billingAccountId} (pocket voided ${res.voided} cr)`
            : `already killed: ${billingAccountId}`,
        );
        return 0;
      }
      case "wtp": {
        // REQ-BETA-12 — the interview/manual WTP signal: `wtp.recorded{source, amount}` on the workspace's
        // member (beta = personal workspace → its first member), as an audited admin action.
        const workspaceId = workspaceArg;
        const amount = Number(flag(rest, "amount"));
        const source = flag(rest, "source") ?? "interview";
        if (!workspaceId || !Number.isFinite(amount) || amount <= 0) return (out(USAGE), 2);
        const eventId = await deps.txRunner.run(workspaceId, async (tx) => {
          const member = (
            await tx.query(
              "select user_id from workspace_members where workspace_id = $1 order by case role when 'owner' then 0 else 1 end, user_id limit 1",
              [workspaceId],
            )
          ).rows[0] as { user_id: string } | undefined;
          if (!member) throw new Error(`no workspace member for ${workspaceId}`);
          const id = await recordAnalyticsEvent(tx, deps, {
            userId: member.user_id,
            workspaceId,
            event: "wtp.recorded",
            props: { source, amount },
          });
          await tx.query(
            `insert into admin_actions (id, actor, action, workspace_id, credits, note, at)
             values ($1,$2,'wtp_record',$3,$4,$5,$6)`,
            [deps.ids("adm"), deps.operatorId, workspaceId, null, `wtp ${source} $${amount}`, deps.clock.now()],
          );
          return id;
        });
        out(eventId ? `wtp.recorded {source:${source}, amount:$${amount}} → ${eventId}` : `wtp skipped — user opted out of analytics`);
        return 0;
      }
      case "support-access": {
        // REQ-VIS-11 (P1.20; §14.7) — one staff access against a live support grant. The grant IS
        // the authorization: no active (unexpired, unrevoked) grant ⇒ refuse, nothing logged. Each
        // access writes BOTH the user-visible support_access_log row and the admin_actions audit
        // row ('support_access') — the user's access log mirrors the operator trail.
        const userId = flag(rest, "user");
        if (!userId || !note) return (out(USAGE), 2);
        const now = deps.clock.now();
        const grant = (
          await deps.systemExec.query(
            `select g.id, g.workspace_id from support_access_grants g
              where g.user_id = $1 and g.revoked_at is null and g.expires_at > $2
              order by g.granted_at desc limit 1`,
            [userId, now],
          )
        ).rows[0] as { id: string; workspace_id: string } | undefined;
        if (!grant) {
          out(`refused: no active support grant for ${userId} (expired or never granted)`);
          return 1;
        }
        const workspaceId = workspaceArg ?? grant.workspace_id;
        await logSupportAccess(deps.systemExec, deps.ids, {
          userId,
          workspaceId,
          grantId: grant.id,
          actor: deps.operatorId,
          detail: note,
          at: now,
        });
        out(`support access recorded for ${userId} (grant ${grant.id}, expires logged)`);
        return 0;
      }
      case "recompute-balances": {
        // DEF.2 (F4) — the deterministic correction path behind the nightly `balances = Σ ledger`
        // assertion. DRY-RUN is the default: print the fold, the divergences and the planned backfill
        // holds and write NOTHING (production verification stays read-only). `--apply` performs the
        // documented repair: a `reconcile`-sourced hold per negative-fold bucket (the reservation the
        // unheld debits never placed) + the `credit_balances` counter rewritten to the fold + the
        // `admin_actions('balance_recompute')` audit row — one tenant tx per account.
        if (!billingAccountId) return (out(USAGE), 2);
        const apply = rest.includes("--apply");
        const res = await reconcileBalances(
          {
            ...deps,
            runTx: (ws, fn) => deps.txRunner.run(ws, fn),
            workspacesForAccount: async (acct) =>
              (
                (
                  await deps.systemExec.query(
                    "select id from workspaces where billing_account_id = $1 order by created_at, id",
                    [acct],
                  )
                ).rows as { id: string }[]
              ).map((r) => r.id),
            actor: deps.operatorId,
          },
          { billingAccountId, apply },
        );
        for (const b of res.backfills) {
          out(`  backfill hold ${b.credits} cr → ${b.bucket}${b.ledgerId ? ` (ledger ${b.ledgerId})` : " (planned)"}`);
        }
        for (const d of res.divergences) {
          out(
            `  ${d.bucket}: available ${d.actualAvailable}→${d.expectedAvailable}, held ${d.actualHeld}→${d.expectedHeld}`,
          );
        }
        out(
          res.applied
            ? `recomputed ${billingAccountId} — ${res.divergences.length} divergent bucket(s) repaired, ${res.backfills.length} backfill(s), audit ${res.auditId}`
            : `dry-run ${billingAccountId} — ${res.divergences.length} divergent bucket(s), ${res.backfills.length} backfill(s) planned (pass --apply to repair)`,
        );
        return 0;
      }
      case "refund-review": {
        // DEF.4 (REQ-SPEC-24(6); REQ-SPEC-30) — the operator decision on a second-in-quarter refund
        // request. `txRunner` IS the system pool here (admin-cli runs on SYSTEM_DATABASE_URL); the
        // request row's every write carries the explicit workspace predicate, and the approve path
        // runs the identical refund episode the auto-allowance would (the shared episode key dedupes).
        const requestId = flag(rest, "request");
        const approve = rest.includes("--approve");
        const deny = rest.includes("--deny");
        if (!requestId || !workspaceArg || approve === deny) return (out(USAGE), 2);
        if (approve && !deps.eventWriter) {
          out("error: refund-review --approve needs an event writer (cost.refunded would not emit)");
          return 1;
        }
        const res = await decideRefundReview(
          {
            txRunner: deps.txRunner,
            eventWriter: deps.eventWriter ?? new SqlEventWriter(),
            ids: deps.ids,
            clock: deps.clock,
          },
          {
            requestId,
            workspaceId: workspaceArg,
            approve,
            actor: deps.operatorId,
            ...(note !== undefined ? { note } : {}),
          },
        );
        switch (res.kind) {
          case "approved":
            out(`approved ${requestId} — refunded ${res.credits} credits (cost.refunded emitted)`);
            return 0;
          case "denied":
            out(`denied ${requestId} — request closed, no credits moved`);
            return 0;
          case "nothing_to_refund":
            out(`closed ${requestId} — every debit was already refunded; nothing left`);
            return 0;
          case "already_decided":
            out(`already decided: ${requestId} is '${res.state}'`);
            return 1;
          case "not_found":
            out(`not found: no refund request ${requestId} in workspace ${workspaceArg}`);
            return 1;
        }
        // every kind arm above returns — reaching here means an unhandled decision result.
        return 1;
      }
      case "stripe-redrive": {
        // R6FIX.5 (F-R6H11B-1 compensation) — a verified `stripe_events` row that never processed
        // (processed_at NULL — e.g. the nanoid-user topup whose analytics validation threw inside
        // the grant tx) re-drives through the same `stripe.event` queue the webhook feeds. This is
        // THE compensation path: processing is idempotent (the checkout-session state guard + the
        // `stripe:checkout:<sessionId>` ledger key make a replay a no-op), so no manual compensation
        // ledger row is ever hand-written — the money row Stripe earned lands through the ordinary
        // arm or not at all. Audited: the operator's ask is the `stripe_event_redrives` row (0060 —
        // a purpose table, since the admin_actions action CHECK can't be widened additively).
        const eventId = flag(rest, "event");
        if (!eventId) return (out(USAGE), 2);
        const row = (
          await deps.systemExec.query(
            "select id, type, processed_at from stripe_events where id = $1",
            [eventId],
          )
        ).rows[0] as { id: string; type: string; processed_at: string | null } | undefined;
        if (!row) {
          out(`not found: no stripe_events row ${eventId} (the webhook intake never parked it)`);
          return 1;
        }
        if (row.processed_at) {
          out(`already processed: ${eventId} (${row.type}, processed_at ${row.processed_at}) — nothing to re-drive`);
          return 0;
        }
        if (!deps.queue) {
          out(`error: no queue bound — cannot enqueue ${STRIPE_EVENT_JOB}`);
          return 1;
        }
        await deps.queue.send(STRIPE_EVENT_JOB, { eventId }, { singletonKey: `stripe-event:${eventId}` });
        await deps.systemExec.query(
          `insert into stripe_event_redrives (id, actor, event_id, note, at) values ($1,$2,$3,$4,$5)`,
          [deps.ids("red"), deps.operatorId, eventId, `redrive ${eventId} (${row.type})${note ? ` — ${note}` : ""}`, deps.clock.now()],
        );
        out(`re-drove ${eventId} (${row.type}) → ${STRIPE_EVENT_JOB} (audited)`);
        return 0;
      }
      case "beta-report": {
        // PRB.12 — the weekly REQ-PROD-16 readout: refresh the domain→stream projection for the window
        // (idempotent — mat:* dedupe keys make a re-run a no-op), then render every REQ-BETA-18 gate
        // metric beside its registered threshold. READS the gates; the decision is the beta review's.
        const now = deps.clock.now();
        const to = flag(rest, "to") ? new Date(`${flag(rest, "to")}T00:00:00Z`) : now;
        const from = flag(rest, "from")
          ? new Date(`${flag(rest, "from")}T00:00:00Z`)
          : new Date(to.getTime() - 7 * 24 * 3600 * 1000);
        if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
          out(USAGE);
          return 2;
        }
        const mat = await materializeRunAnalytics(deps.systemExec, deps, { from, to });
        const d = await computeBetaDashboard(deps.systemExec, { window: { from, to }, now });
        out(renderBetaDashboard(d));
        out(`\n(materializer: ${mat.inserted}/${mat.attempted} projected rows inserted)`);
        return d.readout.stopTripped ? 1 : 0; // a tripped stop clause is a nonzero exit — mechanical, not vibes
      }
      default:
        out(USAGE);
        return 2;
    }
  } catch (e) {
    out(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

/** The live entrypoint: `node dist/admin-cli.js <verb> …` with SYSTEM_DATABASE_URL + RHEMA_OPERATOR_ID. */
export async function main(): Promise<void> {
  const operatorId = process.env.RHEMA_OPERATOR_ID;
  // SEC.1 — the admin CLI is a SYSTEM-tier tool (cross-tenant support access, deployments, analytics
  // materialization): it authenticates on the elevated DSN, never the user-serving `DATABASE_URL`.
  const databaseUrl = process.env.SYSTEM_DATABASE_URL;
  if (!operatorId || !databaseUrl) {
    console.error("rhema admin requires RHEMA_OPERATOR_ID (the audited actor) and SYSTEM_DATABASE_URL");
    process.exit(2);
  }
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const systemExec: SqlClient = {
    query: (sql, params) => pool.query(sql, params ? [...params] : undefined).then((r) => ({ rows: r.rows as unknown[] })),
  };
  // pg-boss over the same SYSTEM_DATABASE_URL — only `reinstate` sends (the withheld-delivery re-drive).
  const boss = new PgBoss(databaseUrl);
  boss.on("error", (err: unknown) => console.error("[admin] pg-boss error:", err instanceof Error ? err.message : err));
  await boss.start();
  await boss.createQueue(RUN_JOBS.deliver);
  try {
    const code = await runAdminCli(process.argv.slice(2), {
      txRunner: new PgPoolTxRunner(pool),
      systemExec,
      operatorId,
      queue: new PgBossQueue(boss),
      ids: randomUlids(),
      clock: systemClock,
      // DEF.4 — the approve path's cost.refunded lands in `run_events` in-tx like every other append;
      // no run-event bus on the CLI (the SSE wakeup is a best-effort no-op — the tail re-polls Postgres).
      eventWriter: new SqlEventWriter(),
    });
    process.exit(code);
  } finally {
    await boss.stop();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
