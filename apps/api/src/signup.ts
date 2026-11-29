// PRB.13 — signup admission + self-serve account creation (REQ-BETA-19 amended 2026-09-16).
//
// `admitSignup` is THE api-side account-creation gate — the single function every signup path runs:
// `POST /signup` (the web /login flow's pre-auth call for the magic-link path) and, in the live deploy,
// Better Auth's post-OAuth `user.create` hook for the Google path (D-PRB.01-1's live leg binds exactly
// this). `signup.mode` decides whether a code is REQUIRED:
//
//   invite — no valid code ⇒ no account; `consume` happens here at creation (the PRB.01 invariant,
//            now deterministic instead of live-wired-only). Partner cohorts keep redeeming.
//   open   — self-serve creation with no invite required; a supplied code is still validated and
//            consumed (a typo'd partner code fails loudly, never silently ignored).
//
// A provisioned account is `user` + personal `workspaces` row + `billing_accounts` + `workspace_members`
// — all `on conflict`-idempotent so a half-finished signup retries cleanly. New accounts start with ZERO
// spendable credits (no house grants — H3 is deferred): `credit_balances` stays empty and the balance
// read's `coalesce(sum,0)` answers 0, which is what lands the run sheet on the PRB.08 exhaustion panel +
// Payment Link (the only purchase path). `email_verified` stays false until the sign-in link proves the
// mailbox — the magic link IS the verification (one email path; no second send), and run creation refuses
// an unverified account (run-routes.ts's `userEmailVerified` gate).
//
// Abuse control is the ticket's beta-grade throttle: account creation is throttled per source IP and per
// email before any invite or provisioning work runs; over-limit answers 429 + Retry-After. SEC.2 replaced
// the per-instance map with a SHARED store (`createSharedIpEmailThrottle` over the Postgres
// `createPgThrottleStore` since ADR-139, wrapped in `createFallbackIpEmailThrottle` for the store-outage
// degrade — ADR-039), so two api instances count the same bucket (D-PRB.13-1 closed). The bucket key is the
// LB-appended XFF hop or the web-stamped `x-rhema-client-ip` behind a verified OIDC token — never the
// caller-controlled first hop (ADR-040).

import { Hono } from "hono";
import type { Context } from "hono";
import { resolveClientIp } from "@rhema/contracts";
import type { SignupMode, IpEmailThrottle } from "@rhema/contracts";
import type { SqlClient, InviteGate, InviteRejectReason } from "./invite.js";
import type { IdFactory, Clock } from "@rhema/orchestrator";
import { recordAnalyticsEvent, provisionTrial, flagWorkspaceIfTestTenant, matchesTestMailbox } from "@rhema/ledger";

/** Why a signup was refused — stable codes; the web maps these to copy, the route maps them to statuses. */
export type SignupRejectReason =
  | InviteRejectReason // unknown | expired | revoked | exhausted | email_mismatch
  | "invite_required" // invite mode and no code supplied
  | "email_required"; // missing email

export interface SignupAdmission {
  readonly ok: boolean;
  /** true when this call created the account (false ⇒ the email's account already existed). */
  readonly created?: boolean;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly billingAccountId?: string;
  readonly reason?: SignupRejectReason;
}

export interface SignupPolicyDeps {
  readonly db: SqlClient;
  readonly mode: SignupMode;
  readonly inviteGate: InviteGate;
  readonly ids: IdFactory;
  /** P1.17 — the Showcase seed seam (see ProvisionOptions). */
  readonly showcaseSeed?: (workspaceId: string, ownerId: string) => Promise<unknown>;
  /** JOURNEY.1 — the configured test mailbox (see ProvisionOptions.testMailbox). */
  readonly testMailbox?: string;
  /** BL-115 — the provision's one-transaction seam (see ProvisionOptions.txRunner). */
  readonly txRunner?: { run<T>(workspaceId: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> };
}

interface ExistingMembership {
  workspace_id: string;
  billing_account_id: string;
}

/**
 * Admit + provision one account. `email` is the account's identity (one user row per email — the unique
 * `user.email` constraint is the concurrency key); a previously-provisioned email is an idempotent
 * `created:false`, never a second account and never a second invite consume.
 */
/**
 * P1.17 (§15.3) — the intent the signup funnel carried: `entry` is the chosen first step
 * (scratch / outline / draft — a carried file reads `draft`), `src` the acquisition label.
 * Persisted on the user row at creation (`signup_intent`); `GET /showcase` returns it so
 * `GET /app`'s precedence redirect can honor "a user who arrived carrying a file gets their
 * project path first, the Showcase second".
 */
export interface SignupIntent {
  readonly entry?: "scratch" | "outline" | "draft";
  readonly src?: string;
  /** a landing drop-zone hold is parked on the signer's device (IndexedDB) — the marker persists
   *  through the magic-link leg so /app can route to the claim form (`held` is a flag, never bytes). */
  readonly held?: boolean;
}

export async function admitSignup(
  deps: SignupPolicyDeps,
  args: { email: string; code?: string; intent?: SignupIntent },
): Promise<SignupAdmission> {
  const email = args.email.trim().toLowerCase();
  if (!email) return { ok: false, reason: "email_required" };
  const code = args.code?.trim() || undefined;

  // Already-provisioned (the email has a personal-workspace membership) ⇒ the account was created
  // earlier: idempotent ok — and the invite requirement does NOT re-apply: a returning user
  // re-requesting a sign-in link must not be locked out by their own now-exhausted single-use code.
  // (The created:false-vs-refused distinction is an email-existence oracle — accepted at beta: the
  // magic-link send leaks the same fact, and the throttle caps the probing rate.)
  const existingUser = (
    await deps.db.query(`select id from "user" where email = $1`, [email])
  ).rows[0] as { id: string } | undefined;
  if (existingUser) {
    const mem = (
      await deps.db.query(
        `select w.id as workspace_id, w.billing_account_id
           from workspaces w join workspace_members m on m.workspace_id = w.id
          where m.user_id = $1 and w.kind = 'personal' limit 1`,
        [existingUser.id],
      )
    ).rows[0] as ExistingMembership | undefined;
    if (mem) {
      return {
        ok: true,
        created: false,
        userId: existingUser.id,
        workspaceId: mem.workspace_id,
        billingAccountId: mem.billing_account_id,
      };
    }
  }

  // A NEW (or never-provisioned) account — the mode gate binds here, BEFORE any row is written:
  // invite mode refuses without a code at all; both modes refuse an INVALID code (a supplied partner
  // code is validated, never silently ignored). A refusal leaves nothing behind.
  if (deps.mode === "invite" && !code) return { ok: false, reason: "invite_required" };
  if (code) {
    const check = await deps.inviteGate.check(code, email);
    if (!check.ok) return { ok: false, reason: check.reason };
  }

  // Provision the user row (idempotent by email — the account-creation concurrency key; a concurrent
  // same-email signup resolves to the winner's id and the consume below stays idempotent per
  // (code, user_id)).
  const newUserId = deps.ids("usr");
  const ins = await deps.db.query(
    `insert into "user"(id, email) values ($1, $2) on conflict (email) do nothing returning id`,
    [newUserId, email],
  );
  const userId =
    (ins.rows[0] as { id: string } | undefined)?.id ??
    (
      (await deps.db.query(`select id from "user" where email = $1`, [email]))
        .rows[0] as { id: string } | undefined
    )?.id;
  if (!userId) return { ok: false, reason: "email_required" }; // unreachable in practice; never proceed bare

  // Invite consume happens AT creation (the PRB.01 invariant): a code that raced to exhaustion between
  // the caller's check and this consume is refused here; the bare user row left behind is simply
  // "un-provisioned" — the next attempt with a valid code completes the same idempotent path.
  if (code) {
    const consumed = await deps.inviteGate.consume(code, userId, email);
    if (!consumed.ok) return { ok: false, reason: consumed.reason };
  }

  const provisioned = await provisionPersonalAccount(deps.db, deps.ids, userId, {
    ...(deps.showcaseSeed ? { seedShowcase: deps.showcaseSeed } : {}),
    ...(deps.testMailbox ? { testMailbox: deps.testMailbox } : {}),
    ...(deps.txRunner ? { txRunner: deps.txRunner } : {}),
  });
  // P1.17 — persist the signup intent on the new account only (a returning user's intent is theirs;
  // a fresh record here would rewrite history the precedence redirect already consumed).
  if (args.intent && (args.intent.entry || args.intent.src)) {
    await deps.db
      .query(`update "user" set signup_intent = $2 where id = $1`, [
        userId,
        JSON.stringify({ ...args.intent, at: new Date().toISOString() }),
      ])
      .catch(() => undefined); // a missing column on an unmigrated dev DB never fails admission
  }
  return { ok: true, created: true, userId, ...provisioned };
}

/**
 * The personal-account rows every sign-in resolves through (`resolveSessionPrincipal` joins
 * workspace_members → workspaces for `kind='personal'`): a fresh billing account, a personal workspace,
 * and the user's admin membership. Idempotent — called from `POST /signup` admission AND from Better
 * Auth's `user.create` hook (the OAuth/magic-link paths that never see the signup route; PRB.16).
 */
export interface ProvisionOptions {
  /**
   * P1.17 (§15.4) — the Showcase seed seam: called with the workspace id once account rows exist so
   * every provisioned workspace carries the one deterministic showcase dossier. Idempotent — a
   * workspace that already has its showcase is left untouched (covers OAuth/magic-link paths that
   * provisioned before this landed). The seed runs inside the caller's tenant-scoped transaction;
   * a seed failure never fails provisioning (the workspace works, the walkthrough just isn't there).
   */
  readonly seedShowcase?: (workspaceId: string, ownerId: string) => Promise<unknown>;
  /**
   * JOURNEY.1 (REQ-SPEC-29; ADR-020) — the configured test mailbox (`TEST_MAILBOX` deploy config).
   * When the provisioning account's stored email is the base address or base+`tag` on its domain, the
   * new personal workspace is flagged `is_test` (0046) — the only write path for the flag. Unset ⇒
   * nothing is ever flagged.
   */
  readonly testMailbox?: string;
  /**
   * BL-115 — the one-transaction seam: the lock + re-check + every provision write ride a single
   * tenant tx keyed to the minted workspace id (the tenant being created; the account tables carry
   * no RLS so the scope affects only `workspace_members`' workspace_id check, which matches).
   * Production bindings always pass it — a bare `SqlClient` fallback exists only for
   * single-connection test seams (a pooled `query` cannot hold a transaction).
   */
  readonly txRunner?: { run<T>(workspaceId: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> };
}

export async function provisionPersonalAccount(
  db: SqlClient,
  ids: (prefix: string) => string,
  userId: string,
  opts?: ProvisionOptions,
): Promise<{ workspaceId: string; billingAccountId: string }> {
  const billingAccountId = ids("ba");
  const workspaceId = ids("ws");

  // BL-115 — the whole provision rides ONE transaction when `opts.txRunner` is passed
  // (279_R6FIX.16's sibling fix): `pg_advisory_xact_lock` serializes concurrent provisions per
  // user, so the in-tx re-check returns the racing winner's rows instead of double-provisioning —
  // previously two concurrent calls both passed the pre-read and inserted two billing_accounts +
  // two 'personal' workspaces + two memberships, forking the session→principal `limit 1` join.
  // The five writes also commit-or-rollback together: a mid-provision failure no longer leaves a
  // billing_account + trial row without their workspace/membership. On a bare `SqlClient`
  // (single-connection test seams only — a pooled query can't hold a tx) the same body runs
  // sequentially; the advisory lock degrades to a no-op.
  const provision = async (tx: SqlClient) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [userId]);
    // already provisioned ⇒ return the existing personal workspace (a second personal workspace
    // would fork the session→principal resolution).
    const existing = (
      await tx.query(
        `select w.id as workspace_id, w.billing_account_id
           from workspaces w join workspace_members m on m.workspace_id = w.id
          where m.user_id = $1 and w.kind = 'personal' limit 1`,
        [userId],
      )
    ).rows[0] as { workspace_id: string; billing_account_id: string } | undefined;
    if (existing) {
      return {
        workspaceId: existing.workspace_id,
        billingAccountId: existing.billing_account_id,
        fresh: false,
      };
    }
    await tx.query(`insert into billing_accounts(id) values ($1) on conflict (id) do nothing`, [
      billingAccountId,
    ]);
    // P1.16 (§14.3; REQ-GROWTH-10): every new account starts `trial_pending` with a LOCKED trial
    // entitlement (one Review ≤6,000 words, Standard, Base). The pocket grants only at the unlock
    // gate — identity-before-spend.
    await provisionTrial(
      tx,
      { ids: (prefix?: string) => ids(prefix ?? "id"), clock: { now: () => new Date() } },
      { billingAccountId },
    );
    await tx.query(
      `insert into workspaces(id, kind, name, billing_account_id) values ($1, 'personal', $2, $3)
         on conflict (id) do nothing`,
      [workspaceId, "Personal", billingAccountId],
    );
    await tx.query(
      `insert into workspace_members(workspace_id, user_id, role) values ($1, $2, 'admin')
         on conflict (workspace_id, user_id) do nothing`,
      [workspaceId, userId],
    );
    return { workspaceId, billingAccountId, fresh: true };
  };

  const r = opts?.txRunner
    ? await opts.txRunner.run(workspaceId, provision)
    : await provision(db);

  // Post-commit side effects — each carries its own transaction internally (the flag is one
  // statement; the seed its own tenant tx), so they stay OUTSIDE the provision tx.
  // JOURNEY.1 — flag the workspace when the account's stored signup email matches the configured
  // test mailbox (exact base or base+tag). This is THE flag write path: never reachable from an
  // API route, grants nothing — only SLO/trial exclusion + the auto-purge sweep (ADR-020).
  if (opts?.testMailbox && r.fresh) {
    const email = (
      await db.query(`select email from "user" where id = $1`, [userId])
    ).rows[0] as { email: string } | undefined;
    if (email) {
      await flagWorkspaceIfTestTenant(db, {
        workspaceId: r.workspaceId,
        email: email.email,
        testMailbox: opts.testMailbox,
      });
    }
  }
  if (opts?.seedShowcase) {
    await opts.seedShowcase(r.workspaceId, userId).catch(() => undefined);
  }
  return { workspaceId: r.workspaceId, billingAccountId: r.billingAccountId };
}

export interface SignupApiDeps extends SignupPolicyDeps {
  /** The account-creation throttle (per IP + per email). */
  readonly throttle: IpEmailThrottle;
  /**
   * F-R6SWP.1-5 — the dedicated higher-ceiling bucket test-mailbox identities count against
   * (`rl:testidentity` — the same bucket the Better Auth send/create gates use). The exemption is
   * safe because `test+*` mail can only deliver to OUR OWN pinned DWD mailbox; the boundary is
   * exactly `matchesTestMailbox(email, deps.testMailbox)`. Unset ⇒ test identities count on
   * `throttle` (safe default — no exemption without the configured bucket AND mailbox).
   */
  readonly testIdentityThrottle?: IpEmailThrottle;
  readonly clock: Clock;
  /** Tenant-scoped tx for the `signup.completed` analytics write (analytics_events is RLS'd to the
   *  new account's workspace). */
  readonly txRunner: { run<T>(workspaceId: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> };
  /** P1.17 — the Showcase seed bound to txRunner (+ the content store when the deploy has one). */
  readonly showcaseSeed?: (workspaceId: string, ownerId: string) => Promise<unknown>;
  /**
   * SEC.2 (ADR-040) — verify the web service's OIDC token so its stamped `x-rhema-client-ip` is
   * trusted. Unset ⇒ the stamped header is never honored (local/dev posture: the penultimate XFF hop
   * is the whole rule).
   */
  readonly verifyInternalToken?: (token: string) => Promise<boolean>;
}

/** The deploy's default account-creation throttle — beta-grade. */
export const SIGNUP_THROTTLE_DEFAULTS = { perIp: 10, perEmail: 5, windowMs: 3_600_000 } as const;

/**
 * The source IP the throttle keys on (SEC.2): the web-stamped `x-rhema-client-ip` when the request
 * also carries a VERIFIED internal OIDC token; otherwise the penultimate (LB-appended) XFF hop —
 * never the caller-controlled first hop, and absent headers collapse to the shared "unknown" bucket.
 */
function clientIp(c: Context, deps: SignupApiDeps): Promise<string> {
  return resolveClientIp(c.req.raw.headers, deps.verifyInternalToken ?? (async () => false));
}

function statusForReason(reason: SignupRejectReason): 400 | 403 {
  return reason === "email_required" ? 400 : 403;
}

export function createSignupRoutes(deps: SignupApiDeps): Hono {
  const app = new Hono();

  // Public: admit + provision an account (REQ-BETA-19 amended). The throttle runs BEFORE any invite or
  // provisioning work — the invite oracle is part of what the throttle protects.
  app.post("/signup", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: unknown;
      code?: unknown;
      method?: unknown;
      intent?: unknown;
    };
    const email = typeof body.email === "string" ? body.email : "";
    const code = typeof body.code === "string" && body.code.trim() !== "" ? body.code.trim() : undefined;
    const method = typeof body.method === "string" && body.method !== "" ? body.method : "magic_link";
    // P1.17 — the §15.3 intent (entry + src), validated to the entry enum; malformed intent drops away
    // rather than refusing the admission.
    const rawIntent =
      body.intent && typeof body.intent === "object" && !Array.isArray(body.intent)
        ? (body.intent as { entry?: unknown; src?: unknown; held?: unknown })
        : undefined;
    const intent: SignupIntent | undefined = rawIntent
      ? {
          ...(rawIntent.entry === "scratch" || rawIntent.entry === "outline" || rawIntent.entry === "draft"
            ? { entry: rawIntent.entry }
            : {}),
          ...(typeof rawIntent.src === "string" && rawIntent.src.length > 0 && rawIntent.src.length <= 80
            ? { src: rawIntent.src }
            : {}),
          ...(rawIntent.held === true ? { held: true } : {}),
        }
      : undefined;

    // F-R6SWP.1-5 — a test-mailbox identity counts on the dedicated test bucket; every other
    // address the production bucket. The suite's ~20+ mints can never starve the prod limits,
    // and a near-miss alias (`test+x@other.test`) never leaves the production bucket.
    const throttle =
      deps.testIdentityThrottle && matchesTestMailbox(email, deps.testMailbox)
        ? deps.testIdentityThrottle
        : deps.throttle;
    const verdict = await throttle.attempt(await clientIp(c, deps), email || undefined);
    if (!verdict.allowed) {
      c.header("retry-after", String(verdict.retryAfterSec ?? 60));
      return c.json({ error: "rate_limited" }, 429);
    }

    const admission = await admitSignup(deps, { email, ...(code ? { code } : {}), ...(intent ? { intent } : {}) });
    if (!admission.ok) {
      return c.json({ error: admission.reason }, statusForReason(admission.reason!));
    }

    // `signup.completed` (design/9 §7.2) is server-owned — the account-creation fact only the api can
    // attest. Emitted only when this call created the account; the write honors analytics_opt_out
    // (REQ-PROD-15) and is never fatal to the signup.
    if (admission.created && admission.workspaceId && admission.userId) {
      await deps.txRunner
        .run(admission.workspaceId, (tx) =>
          recordAnalyticsEvent(tx, { ids: deps.ids, clock: deps.clock }, {
            userId: admission.userId!,
            workspaceId: admission.workspaceId!,
            event: "signup.completed",
            props: { method },
          }),
        )
        .catch(() => undefined);
    }

    return c.json({ ok: true, created: admission.created === true }, admission.created ? 201 : 200);
  });

  return app;
}
