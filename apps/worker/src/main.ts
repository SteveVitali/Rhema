// The LIVE worker entrypoint (D-P0.08-1 / D-P0.11-1). Constructs the orchestrator DI seams against real
// infrastructure and registers the pg-boss run-lifecycle consumers + crons (§12.1 "worker owns
// run.start/resume/cancel/reap"). This is deploy wiring only — the handlers + every seam are unit-tested
// in-process; this file is not exercised offline (it needs a live deploy).

import http from "node:http";
import pg from "pg";
import { Redis } from "ioredis";
import { PgBoss } from "pg-boss";
import {
  SqlEventWriter,
  Rs256RunTokenService,
  systemClock,
  randomUlids,
  RUN_JOBS,
  GATE_EXPIRY_QUEUE,
  FIGURE_RENDER_QUEUE,
  drainPauseSignals,
  probeSlos,
  sloWeeklyReview,
  recordCitationCompletenessDaily,
  type SqlClient,
} from "@rhema/orchestrator";
import { USER_SERVING_ROLE } from "@rhema/db";
import { errorLogValue, errorSummary } from "@rhema/contracts";
import { drainOutbox, OUTBOX_DRAIN_QUEUE } from "./outbox-drain.js";
import {
  SqlHoldLedger,
  STRIPE_EVENT_JOB,
  FetchStripePort,
  settleUnverifiedDelivery,
  persistEstimatorCell,
  loadEstimatorCells,
} from "@rhema/ledger";
import { SqlObligationHook } from "@rhema/obligations";
import {
  recordInstrumentedFold,
  setInstrumentedOverride,
  type EstimatorSpec,
  type InstrumentedMeasurement,
} from "@rhema/protocols";
import { createGcsContentStore } from "@rhema/mirror";
import {
  PgPoolTxRunner,
  RedisHeartbeatStore,
  RedisRunEventBus,
  PgBossQueue,
  createGkeJobLauncher,
  loadRs256KeysFromSecretManager,
  createSecretAccessor,
  fetchGceMetadataIdToken,
  createGcsObjects,
  createGcsBlobStore,
  createConvertJobPreview,
  createFetcherServicePort,
} from "@rhema/live-clients";
import {
  handleRunStart,
  handleRunResume,
  handleRunCancel,
  handleRunFinalize,
  handleFigureRender,
  handleRunReap,
  handleStrandedSweep,
  handleGateExpiryJob,
  type WorkerRunDeps,
  type WorkerRunConfig,
  type RunJobPayload,
} from "./run-jobs.js";
import {
  handleAdminActionsRetention,
  handleRunEventsRetention,
  handleRunEventsPartition,
  RETENTION_JOBS,
  RUN_EVENT_JOBS,
} from "./run-events-jobs.js";
import { handleParkedSweep, reDebitOnResume, type WorkerLedgerDeps } from "./ledger-jobs.js";
import {
  handleStripeEvent,
  handleUsageReconcile,
  handleRunDeliver,
  handleBillingPeriodTick,
  handleAutoReloadSweep,
  handleEstimatorRefit,
  BILLING_PERIOD_TICK_JOB,
  BILLING_AUTO_RELOAD_JOB,
  BILLING_REFIT_JOB,
  type WorkerFullBillingDeps,
  type StripeEventJobPayload,
  type RunDeliverJobPayload,
} from "./billing-jobs.js";
import { AnthropicAdminReportSource } from "./provider-report.js";
import {
  ResendMailSender,
  handleMailSendJobPayload,
  handleNotifyJobPayload,
  type WorkerNotificationDeps,
} from "./notification-jobs.js";
import { readWorkerEnv } from "./env.js";
import {
  INGEST_JOB_NAMES,
  handleIngestSync,
  handleIngestReconstruct,
  handleIngestSyncSweep,
  handleVoicePurge,
  sqlSampleMeter,
  AnthropicReconstructor,
  type WorkerIngestDeps,
  type IngestSyncJobPayload,
  type IngestReconstructJobPayload,
  type VoicePurgeJobPayload,
} from "./ingest-jobs.js";
import {
  ACCOUNT_EXPORT_QUEUE,
  handleAccountExport,
  type AccountExportJobPayload,
  type WorkerAccountExportDeps,
} from "./export-jobs.js";
import {
  handleAccountDeleteSweep,
  handleAccountHardDelete,
  handleProjectPurge,
  handleProjectPurgeSweep,
  handleTestTenantPurge,
  TEST_TENANT_PURGE_JOB,
  type AccountHardDeleteJob,
  type ProjectPurgeJob,
  type TestTenantPurgeJob,
} from "./jobs.js";

/** P1.20 — the `account.hard-delete` queue name (the api enqueues at the grace end). */
const ACCOUNT_HARD_DELETE_JOB = "account.hard-delete";
/** STB.2 / D-P1.04-2 — the `project.purge` queue name (the api enqueues at the tombstone's +30d). */
const PROJECT_PURGE_JOB = "project.purge";

/**
 * RH-18 (270_R6OPS.4) — queues whose `singletonKey` sends intend send-time dedupe: `exclusive`
 * policy (≤1 non-terminal job per key). Every producer on these queues MUST send a singletonKey —
 * a keyless job shares the `''` slot with every other keyless job. Queues that stay `standard`:
 * `mail.send`/`auth.mail` (keyless sends), `test-tenant.purge` + every `boss.schedule` cron (keyless
 * inserts), `notify.sweep.*`/`ingest.sync.sweep`/`run.reap` fan-out drivers. Kept in one place and
 * mirrored by `apps/api/src/server.ts` (either process may create a queue first).
 */
export const DEDUP_POLICY_QUEUES: ReadonlySet<string> = new Set([
  "run.start",
  "run.resume",
  "run.cancel",
  "run.deliver",
  "run.finalize",
  GATE_EXPIRY_QUEUE,
  FIGURE_RENDER_QUEUE,
  "notify",
  STRIPE_EVENT_JOB,
  "ingest.sync",
  "ingest.reconstruct",
  "voice.purge",
  ACCOUNT_EXPORT_QUEUE,
  "account.hard-delete",
  "project.purge",
]);

/** The parked-run auto-cancel sweep queue (REQ-SPEC-24.4; D-P0.11-1). */
export const LEDGER_JOBS = { sweepParked: "run.sweep_parked" } as const;
/** PRB.08 — the nightly provider-report reconciliation (REQ-BILL-13; the balance assertion rides it). */
export const USAGE_RECONCILE_JOB = "usage.reconcile" as const;

/** Start the live worker: construct deps, register consumers + crons. */
export async function startWorker(): Promise<void> {
  const env = readWorkerEnv();

  // Cloud Run runs this worker as an always-on service (min-instances=1) and health-probes $PORT at startup;
  // a pg-boss consumer otherwise opens no port and the deploy's startup probe fails. A tiny always-200 server
  // answers the probe (the worker serves no HTTP of its own). The port binds at the END of init, NOT up front
  // (D-COST.1-3 (a) / the R6SOAK.1 RED): an answered probe ends `startupCpuBoost` — and on the request-billed
  // right-size candidate ends CPU ALLOCATION entirely (request billing gives CPU only during startup,
  // requests, and shutdown). Binding first dropped every later init step (secrets, pg-boss start, the eager
  // k8s import) onto the throttled baseline — the cold-start `pg-boss connect timeout → exit(1)` the soak
  // reproduced. While the port stays unbound the instance remains `starting`, so the ~2x boost covers the
  // whole init below; the container-level `startupProbe` failure budget (compute.ts) bounds how long that
  // can take. Readiness now means "consumers registered", which is also the truthful rollout signal.
  const health = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });

  console.log("[worker] startup: constructing deps (health port binds when ready)");
  // Long-lived DB connections over Cloud Run Direct-VPC egress → the AlloyDB PSA path get SILENTLY DROPPED when
  // idle (a NAT/idle connection lifetime), surfacing as pg-boss "Connection terminated due to connection timeout"
  // on every poll and starving run provisioning (diagnosed live — the api's short per-request queries are
  // unaffected). TCP keepalive holds the connections open; bounded pools + a real connect timeout keep the
  // footprint sane and fail fast rather than hanging.
  const pgOpts = {
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 30_000,
  };
  // SEC.1 (REQ-SPEC-30) — the pool split: `DATABASE_URL` authenticates as `rhema_app_login` (the
  // user-serving role: NOBYPASSRLS, RLS-bound tenant transactions) and `SYSTEM_DATABASE_URL` — REQUIRED,
  // fail-closed in env.ts — is the elevated role for the audited system seams (sweeps, credential mint,
  // the circuit-breaker read). pg-boss rides the SYSTEM DSN: it owns the `pgboss` schema (self-migrating
  // queue transport — schema CREATE + full DML), which the user role must never be granted; job payloads
  // carry no tenant rows, so the queue is transport, not tenancy.
  const pool = new pg.Pool({ connectionString: env.databaseUrl, max: 6, ...pgOpts });
  const redis = new Redis(env.redisUrl, {
    maxRetriesPerRequest: 3,
    enableOfflineQueue: true,
    lazyConnect: false,
  });
  const subscriber = redis.duplicate();
  // SLO.1 (§13.5 run-start/gate-resume lever) — `useListenNotify` wakes a worker the moment a job is
  // created on a `notify: true` queue (below) instead of waiting out the 2 s base poll. The dispatch
  // slice of queued→provisioning drops from ~1–2 s to ~ms; polling stays on as the correctness floor
  // (a dropped listener degrades to the poll, never a lost job). One dedicated listen connection.
  const boss = new PgBoss({
    connectionString: env.systemDatabaseUrl,
    max: 5,
    ...pgOpts,
    useListenNotify: true,
  });

  // A background service must never let a transient infra blip become an UNHANDLED error that exits the process
  // (a single pg-boss connection timeout on the reaper cron was crashing the whole worker → EventEmitter
  // 'error' with no listener → ERR_UNHANDLED_ERROR → exit(1), losing the run consumers). Attach listeners so a
  // blip is logged and pg-boss/pg recover on their own retry cadence instead of killing the run lifecycle.
  boss.on("error", (err: unknown) =>
    console.error("[worker] pg-boss error (non-fatal, will retry):", errorLogValue(err)),
  );
  pool.on("error", (err: unknown) => console.error("[worker] pg pool error (non-fatal):", errorLogValue(err)));
  redis.on("error", (err: unknown) => console.error("[worker] redis error (non-fatal):", errorLogValue(err)));

  const clock = systemClock;
  const ids = randomUlids();
  console.log("[worker] startup: loading run-token keys from Secret Manager");
  const access = await createSecretAccessor();
  const keys = await loadRs256KeysFromSecretManager(access, {
    privateKeyName: env.runTokenPrivateKeySecret,
    publicKeyName: env.runTokenPublicKeySecret,
    ...(env.runTokenKeyId ? { keyId: env.runTokenKeyId } : {}),
  });
  console.log("[worker] startup: keys loaded; GKE launcher is lazy (built on first launch)");
  const ledger = new SqlHoldLedger({ ids, clock });
  const bus = new RedisRunEventBus(redis, subscriber);
  // LAZY GKE launcher: `createGkeJobLauncher` dynamically imports `@kubernetes/client-node`, a very heavy module
  // whose cold import over Cloud Run's gVisor filesystem can take MINUTES — long enough to stall startup past the
  // point where pg-boss's own DB connection times out and crashes the worker before its run consumers register
  // (diagnosed live). Deferring the import to the first actual launch lets the worker register its consumers +
  // become stable immediately; the one-time import cost is paid on the first run's provisioning instead.
  const launcherConfig = {
    namespace: env.k8sNamespace,
    sandboxNodePool: env.sandboxNodePool,
    imageRepo: env.runTaskImageRepo,
    internalApiUrl: env.internalApiUrl,
    proxyBaseUrl: env.proxyBaseUrl,
    objectsBucket: env.objectsBucket,
    kubeServiceAccount: env.kubeServiceAccount,
    // Cloud Run → GKE auth (D-P0.15e-3): endpoint + CA present ⇒ metadata-token KubeConfig; absent ⇒ loadFromDefault.
    ...(env.gkeEndpoint ? { gkeEndpoint: env.gkeEndpoint } : {}),
    ...(env.gkeCaData ? { gkeCaData: env.gkeCaData } : {}),
    // SEC.3 — the AppArmor profile type/name the pod spec emits (default Localhost rhema-run-task in
    // the launcher; the deploy config carries the verbatim k8s enum so rollback is a config flip).
    ...(env.runTaskAppArmorType
      ? {
          appArmor: {
            type: env.runTaskAppArmorType,
            ...(env.runTaskAppArmorLocalhostProfile
              ? { localhostProfile: env.runTaskAppArmorLocalhostProfile }
              : {}),
          },
        }
      : {}),
  };
  // Cold-launch robustness (D-P0.15e-3 / live P0.15h): the FIRST launch on a fresh Cloud Run instance builds the
  // GKE launcher (dynamic `@kubernetes/client-node` import + a metadata-token KubeConfig) and makes its first
  // Direct-VPC egress calls (metadata token, GKE API). Cold, that first path can HANG with no timeout, wedging
  // the run in `provisioning` forever (a warm instance launches fine). Fix: bound the build AND the launch with
  // timeouts + a few retries (a hung attempt is abandoned; Node caches the in-flight import so a retry resolves
  // once it lands), and EAGER-WARM the build at startup so the first real job is not the cold path.
  let realLauncher: Awaited<ReturnType<typeof createGkeJobLauncher>> | undefined;
  let launcherInit: Promise<Awaited<ReturnType<typeof createGkeJobLauncher>>> | undefined;
  const withTimeout = <T>(pr: Promise<T>, ms: number, label: string): Promise<T> => {
    let t: ReturnType<typeof setTimeout>;
    return Promise.race([
      pr.finally(() => clearTimeout(t)),
      new Promise<T>(
        (_, rej) => (t = setTimeout(() => rej(new Error(`timeout after ${ms}ms: ${label}`)), ms)),
      ),
    ]);
  };
  const ensureLauncher = async (): Promise<Awaited<ReturnType<typeof createGkeJobLauncher>>> => {
    if (realLauncher) return realLauncher;
    if (!launcherInit) {
      console.log("[worker] building GKE launcher (import @kubernetes/client-node + KubeConfig)");
      launcherInit = createGkeJobLauncher(launcherConfig);
    }
    try {
      realLauncher = await withTimeout(launcherInit, 60_000, "createGkeJobLauncher");
      return realLauncher;
    } catch (err) {
      launcherInit = undefined; // let the next attempt rebuild
      throw err;
    }
  };
  const launcher = {
    launch: async (
      spec: Parameters<Awaited<ReturnType<typeof createGkeJobLauncher>>["launch"]>[0],
    ) => {
      let lastErr: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const l = await ensureLauncher();
          return await withTimeout(l.launch(spec), 90_000, "launch");
        } catch (err) {
          lastErr = err;
          console.error(
            `[worker] launch attempt ${attempt}/3 failed (will retry):`,
            errorLogValue(err),
          );
          await new Promise((r) => setTimeout(r, 2000 * attempt));
        }
      }
      throw lastErr;
    },
  };
  const config: WorkerRunConfig = {
    imageDigest: env.runTaskImageDigest,
    serviceAccount: env.runServiceAccount,
    provider: env.provider,
    // the real per-account plan concurrency is the subscription tier (PRB.8/P1.16); a flat default for now.
    concurrencyFor: () => env.defaultConcurrency,
  };

  // A system-scoped client for the parked sweep + run-event maintenance (cross-tenant / system-table reads).
  // SEC.1 — the elevated system pool is REQUIRED (env.ts throws without SYSTEM_DATABASE_URL): there is no
  // fallback to the user pool, because a system seam silently running as the RLS-bound role is exactly the
  // failure mode the role split removes. `systemTxRunner` binds the tenant-scoped transaction seam to it;
  // `systemExec` is the bare cross-tenant exec for the sweeps.
  const systemPool = new pg.Pool({ connectionString: env.systemDatabaseUrl, max: 4, ...pgOpts });
  systemPool.on("error", (err: unknown) =>
    console.error("[worker] system pg pool error (non-fatal):", errorLogValue(err)),
  );
  const systemExec: SqlClient = {
    query: (sql, params) =>
      systemPool
        .query(sql, params ? [...params] : undefined)
        .then((r) => ({ rows: r.rows as unknown[] })),
  };

  // ECON.1 — boot-load the durable estimator cells into the override map: a folded spec survives a
  // worker restart and the estimating path sees the same calibrated numbers the reconcile fold wrote.
  // Non-fatal on a read failure — the shipped modeled base still prices.
  try {
    for (const cell of await loadEstimatorCells(systemExec)) {
      setInstrumentedOverride(cell.workflow, cell.spec as EstimatorSpec);
    }
  } catch (err) {
    console.warn("[worker] estimator_cells load failed — modeled estimators govern:", errorSummary(err));
  }

  // PRB.08 billing bindings: the provider Usage & Cost report source (admin key from Secret Manager — unset
  // on preview stages, where usage.reconcile then skips the report pull and still runs the balance
  // assertion), the ops alert sink, and the estimator-recalibration fold (@rhema/protocols — server-side
  // only; nothing protocol reaches a payload).
  // PRB.17 — a seeded PLACEHOLDER value (the secret NAME is provisioned before the real admin key exists,
  // as on prod 2026-09-18) must not construct a source whose 401s crash every nightly `usage.reconcile`
  // before it reaches the balance assertion. Same guard shape as the Resend placeholder below: a value
  // self-marked `placeholder` is "not configured" → the report pull skips, the assertion still runs.
  const adminSecret = env.anthropicAdminKeySecret
    ? await access(env.anthropicAdminKeySecret)
    : undefined;
  const adminKey = adminSecret && !/placeholder/i.test(adminSecret) ? adminSecret : undefined;
  if (adminSecret && !adminKey) {
    console.log(
      "[worker] ANTHROPIC admin key is a placeholder — Usage & Cost report pull unconfigured",
    );
  }
  const alertSink = env.opsAlertWebhookUrl
    ? async (a: unknown) => {
        await fetch(env.opsAlertWebhookUrl!, {
          method: "post",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(a),
        });
      }
    : undefined;

  // PRB.09 — the notification config (signed-action secret + link origins) and the Resend transport. Both
  // are optional seams: a preview stage without the secrets runs the queues as no-ops and stays green.
  const actionSecret = env.emailActionSecretName
    ? await access(env.emailActionSecretName)
    : undefined;
  // PRB.16 — a seeded PLACEHOLDER value (the secret NAME is provisioned before the real key exists, as
  // on prod 2026-09-17) must not construct a client that fails every send and burns pg-boss retries.
  // Resend keys carry the `re_` prefix — and the seeded stand-ins MIMIC it (`re_placeholder_…`), so the
  // guard checks the prefix AND refuses any value self-marked as a placeholder; anything else is
  // "not configured" → the mail legs no-op cleanly.
  const resendSecret = env.resendApiKeySecret ? await access(env.resendApiKeySecret) : undefined;
  const resendKey =
    resendSecret?.startsWith("re_") && !/placeholder/i.test(resendSecret)
      ? resendSecret
      : undefined;
  if (resendSecret && !resendKey) {
    console.log("[worker] RESEND key is a placeholder/malformed — mail transport unconfigured");
  }
  const notificationConfig =
    actionSecret && env.apiPublicUrl && env.appBaseUrl
      ? { actionSecret, apiBaseUrl: env.apiPublicUrl, appBaseUrl: env.appBaseUrl }
      : undefined;

  // P1.16 — the Stripe Billing key (Secret-Manager NAME; placeholder counts as unconfigured — the
  // PRB.17 pattern). Bound into `deps.stripe` for the auto-reload sweep's off-session charge — the ONLY
  // unattended charge path (REQ-BILL-17). Unset ⇒ the sweep logs `no_stripe_port` and skips.
  const stripeKeySecret = env.stripeSecretKeyName
    ? await access(env.stripeSecretKeyName)
    : undefined;
  const stripeKey =
    stripeKeySecret && !/placeholder/i.test(stripeKeySecret) ? stripeKeySecret : undefined;
  if (stripeKeySecret && !stripeKey) {
    console.log("[worker] STRIPE key is a placeholder — auto-reload sweep stays no_stripe_port");
  }

  // R7COPY.0/ADR-130 — the generated run walkthrough is retired: no `run.walkthrough` consumer and no
  // WALKTHROUGH_MODEL_KEY_SECRET read (the name survives only as the ingest key's legacy fallback —
  // env.ts). The provider-key exception narrows to `ingest.reconstruct` (ADR-052 amended).

  // SEC.1 — `txRunner` runs the user-serving role (the tenant transactions RLS binds); the role pin is
  // belt-and-suspenders on top of the repointed DATABASE_URL. `systemTxRunner` rides the elevated pool
  // for the paths that write system tables (the proxy credential mint at provision — see OrchestratorDeps).
  // Hoisted so RES.2's `settleUnverified` closure binds the same runner.
  const txRunner = new PgPoolTxRunner(pool, { role: USER_SERVING_ROLE });
  const systemTxRunner = new PgPoolTxRunner(systemPool);
  const eventWriter = new SqlEventWriter(bus);

  const deps: WorkerRunDeps & WorkerLedgerDeps & WorkerFullBillingDeps & WorkerNotificationDeps = {
    txRunner,
    systemTxRunner,
    eventWriter,
    // REQ-ENG-2 (D-SLO.1-6) — the post-commit republish seam the run-end paths use to wake the SSE
    // tail with the COMMITTED high-water seq (the writer's own publish fires pre-commit).
    eventPublisher: bus,
    clock,
    ids,
    heartbeats: new RedisHeartbeatStore(redis),
    tokens: new Rs256RunTokenService(keys, clock),
    ledger,
    queue: new PgBossQueue(boss),
    launcher,
    config,
    systemExec,
    // ECON.1 — `DEBIT_MODE` (default `committed`); the metered-debit flag rides the run paths.
    debitMode: env.debitMode,
    // ECON.1 — the harvest's admissibility cutovers (unset ⇒ predicates inert; see docs/ops/ flip runbook).
    ...(env.calibrationPresetCutover
      ? { calibrationPresetCutover: env.calibrationPresetCutover }
      : {}),
    ...(env.calibrationResearchAfter
      ? { calibrationResearchAfter: env.calibrationResearchAfter }
      : {}),
    // PRB.19 (live F35): the `run.deliver` withheld-delivery re-drive folds a `response` ledger into
    // obligation routing exactly like the api's inline POST path — without the hook wired here, a
    // re-driven response delivered with its obligations unrouted (prod run 01M2VDHN… routed post-hoc).
    obligationHook: new SqlObligationHook({ ids, clock, appendEvent: new SqlEventWriter(bus) }),
    ...(adminKey ? { reportSource: new AnthropicAdminReportSource({ adminKey }) } : {}),
    // P1.16 — the Stripe port for the auto-reload sweep (unset ⇒ logged no_stripe_port skip).
    // STB.4 — `stripeApiBaseUrl` points the port at a test-mode edge when configured.
    ...(stripeKey
      ? {
          stripe: env.stripeApiBaseUrl
            ? new FetchStripePort(stripeKey, env.stripeApiBaseUrl)
            : new FetchStripePort(stripeKey),
          // RH-7 (268_R6BILL.1) — the livemode check on `stripe.event` processing: the bound key's
          // mode prefix IS this deployment's expected mode (prod sk_live_ ⇒ live events only; a
          // test-mode key ⇒ test events only; an unrecognized shape ⇒ no check, never a guess).
          // Only the key's prefix is read — the secret value never reaches a log.
          ...(stripeKey.startsWith("sk_live_") || stripeKey.startsWith("rk_live_")
            ? { expectLivemode: true }
            : stripeKey.startsWith("sk_test_") || stripeKey.startsWith("rk_test_")
              ? { expectLivemode: false }
              : {}),
        }
      : {}),
    ...(alertSink ? { alert: alertSink } : {}),
    // RES.2 (REQ-SPEC-31(3); ADR-024) — the Unverified platform-fault settle. `deliverRun` calls it
    // post-commit (best-effort: a failure never un-delivers); the stranded sweep's leg E is the durable
    // retry while `delivery.platformFaultSettledAt`/`alerted` stay unset. The ops page rides `alertSink`.
    settleUnverified: (a) =>
      settleUnverifiedDelivery(
        { txRunner, ledger, eventWriter, ids, clock, ...(alertSink ? { alert: alertSink } : {}) },
        a,
      ),
    // REQ-BILL-13: reconciled measured-vs-modeled facts fold into the estimator spec (the recorded override
    // flips the workflow's `provisional` once real reports land).
    // ECON.1 — the fold ALSO persists to `estimator_cells` (durable: a restart/API boot reloads it via
    // `loadEstimatorCells` → `setInstrumentedOverride`; the process map was never the source of truth).
    recalibrate: (m) => {
      const folded = recordInstrumentedFold(m.workflow, m as InstrumentedMeasurement);
      void persistEstimatorCell(systemExec, {
        workflow: m.workflow,
        spec: folded,
        measuredAt: new Date(typeof m.measuredAt === "string" ? m.measuredAt : m.measuredAt),
        runsBehind: folded.runsBehind ?? [],
      }).catch(() => {});
    },
    contentStoreFor: (workspaceId: string) =>
      createGcsContentStore({ bucketName: env.objectsBucket, workspaceId }),
    ...(notificationConfig ? { notifications: notificationConfig } : {}),
    ...(resendKey && env.emailFrom
      ? { mailer: new ResendMailSender(resendKey, env.emailFrom) }
      : {}),
    ...(env.emailFrom ? { emailFrom: env.emailFrom } : {}),
  };

  // P1.15 — the ingestion deps (§9.5): every seam is optional and fails closed with a named reason.
  // The fetcher rides the invoker-gated fetcher service (OIDC per hop — LIVE FINDING 11); the
  // reconstructor spends the same Secret-Manager anthropic key the retired walkthrough generator used
  // (operator-gated spend — D-P1.15-1 caps the first live visual pass at ≤$5).
  const ingestKeySecret = env.ingestModelKeySecret
    ? await access(env.ingestModelKeySecret)
    : undefined;
  const ingestKey =
    ingestKeySecret && !/placeholder/i.test(ingestKeySecret) ? ingestKeySecret : undefined;
  const ingestDeps: WorkerIngestDeps = {
    txRunner: deps.txRunner,
    ids,
    clock,
    queue: deps.queue,
    contentStoreFor: deps.contentStoreFor,
    meter: sqlSampleMeter({ ids, clock }),
    ...(env.fetcherServiceUrl
      ? { fetcher: createFetcherServicePort(env.fetcherServiceUrl, fetch, fetchGceMetadataIdToken) }
      : {}),
    ...(env.userContentBucket
      ? { ingestBlobs: await createGcsBlobStore(env.userContentBucket) }
      : {}),
    ...(env.userContentBucket && env.convertJob
      ? {
          converter: createConvertJobPreview({
            job: env.convertJob,
            bucket: env.userContentBucket,
            objects: await createGcsObjects(env.userContentBucket),
            ...(env.convertJobRoot ? { mountPath: env.convertJobRoot } : {}),
          }),
        }
      : {}),
    ...(ingestKey ? { reconstructor: new AnthropicReconstructor({ apiKey: ingestKey }) } : {}),
  };

  // The pg-boss connection BURST at startup (start + createQueue×N) can hit a transient AlloyDB connect timeout
  // over Cloud Run Direct-VPC egress — and unlike steady-state polling (covered by boss.on('error')), a throw
  // here escapes startWorker → exit(1) → a slow restart loop that can outlive the run.start job (live). Retry the
  // idempotent init a few times with backoff so one slow connect does not crash the worker before it registers.
  const retryStartup = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        await fn();
        return;
      } catch (err) {
        lastErr = err;
        console.error(
          `[worker] startup ${label} attempt ${attempt} failed (will retry):`,
          errorLogValue(err),
        );
        await new Promise((r) => setTimeout(r, Math.min(1000 * attempt, 5000)));
      }
    }
    throw lastErr;
  };

  // EAGER launcher warm (D-COST.1-3 (a) / R6SOAK.1): pay the event-loop-blocking `@kubernetes/client-node`
  // import HERE, before `boss.start()` — there is no pg-boss poller or consumer to starve yet, and the
  // delayed health bind keeps the instance `starting` (boosted CPU) for the whole block. The P0.15h eager
  // attempt ran AFTER the poller was live — that ordering, not eagerness itself, was the starvation — and
  // the lazy alternative wedges on the throttled candidate (a blocking import outlives `expire_seconds`
  // AND the `withTimeout` race, whose timer can't fire while the loop is stalled). Non-fatal on failure:
  // the lazy path + its timeouts/retries still covers the first launch.
  try {
    await ensureLauncher();
    console.log("[worker] startup: GKE launcher warmed (k8s client imported)");
  } catch (err) {
    console.error(
      "[worker] startup: launcher warm failed — lazy path will retry at first launch:",
      errorLogValue(err),
    );
  }

  console.log("[worker] startup: starting pg-boss");
  await retryStartup("boss.start", () => boss.start());
  console.log("[worker] startup: pg-boss started; creating queues");
  for (const name of [
    ...Object.values(RUN_JOBS),
    ...Object.values(RUN_EVENT_JOBS),
    ...Object.values(RETENTION_JOBS),
    GATE_EXPIRY_QUEUE, // PRB.16b F25 — one queue for every gate's expiry job (the gate id rides the payload).
    LEDGER_JOBS.sweepParked,
    STRIPE_EVENT_JOB,
    USAGE_RECONCILE_JOB,
    BILLING_PERIOD_TICK_JOB, // P1.16 — period grants + renewal-failure grace + trial expiry + daily Free allowance
    BILLING_AUTO_RELOAD_JOB, // P1.16 — the opt-in auto-reload sweep (REQ-BILL-17)
    BILLING_REFIT_JOB, //       P1.16 — the weekly REQ-BILL-7 estimator re-fit
    FIGURE_RENDER_QUEUE, // P1.13 — the deterministic server-side figure render (§12.1)
    ...Object.values(INGEST_JOB_NAMES), // P1.15 — ingest.sync / reconstruct / sweep + voice.purge (§9.5)
    "notify",
    "mail.send",
    // P1.19 — the sweep fan-outs (the §5.11 deferred rows): each enqueues a tenant-scoped `notify` job
    // per workspace; the notify consumer's handlers own the per-workspace work.
    "notify.sweep.weekly",
    "notify.sweep.daily",
    "notify.sweep.hourly",
    "auth.mail", // PRB.16 — the Better Auth magic-link transport (the api enqueues; this sends)
    ACCOUNT_EXPORT_QUEUE, // P1.18 — the whole-account zip build + emailed 7-day link (REQ-ACCT-3)
    ACCOUNT_HARD_DELETE_JOB, // the api enqueues at the deletion grace end (P1.20)
    PROJECT_PURGE_JOB, // the api enqueues at the tombstone's +30d (D-P1.04-2)
    TEST_TENANT_PURGE_JOB, // JOURNEY.1 — hourly flagged-tenant sweep (createQueue precedes work/send/schedule)
    "slo.probe", // P1.22 — the 5-minute §13.5 signal sweep (was setInterval; R6LOW.1)
    "slo.review.weekly", // SLO.1 — the REQ-ARCH-34 weekly review readout (below)
    "cite.completeness.daily", // CITE.1 — the cross-tenant completeness rollup (below)
    OUTBOX_DRAIN_QUEUE, // BL-115 — the outbox intent drain (298_R6FIX.31)
  ]) {
    // SLO.1 — the run-launch queues carry `notify: true` so job creation wakes the consumer
    // immediately (the dispatch slice of queued→provisioning / gate→queued→launch). Idempotent —
    // createQueue is `ON CONFLICT DO NOTHING` on an existing row: it sets options on FIRST create
    // only, which is why RH-18's policy flip also rides migration `0063` (prod's `standard` rows
    // predate this declaration and the public API cannot change a policy post-create).
    const notify = name === RUN_JOBS.start || name === RUN_JOBS.resume;
    // RH-18 — every send to these queues carries a `singletonKey` whose dedupe was INERT under
    // `standard` policy (pg-boss 12's singleton unique indexes are policy-gated — verified against
    // pg-boss@12.30.0 `plans.js` job_i1/i2/i3/i6). `exclusive` = at most one non-terminal
    // (created/retry/active) job per key: the send-time dedupe the keys intend (`short` dedupes
    // only `created`; `singleton` throttles `active` but still queues the duplicate; `stately`
    // permits one of each). NEVER send keyless to an `exclusive` queue — all keyless jobs share the
    // `coalesce(singleton_key,'')` slot and would dedupe against each other.
    const policy = DEDUP_POLICY_QUEUES.has(name) ? "exclusive" : undefined;
    const opts =
      notify || policy ? { ...(notify ? { notify: true } : {}), ...(policy ? { policy } : {}) } : undefined;
    await retryStartup(`createQueue ${name}`, () => boss.createQueue(name, opts));
  }
  console.log("[worker] startup: queues created; registering consumers");

  // NOTE: the GKE launcher is built LAZILY on the first run.start (below), NOT eagerly here. The
  // `@kubernetes/client-node` import is event-loop-BLOCKING and, on a cold Cloud Run instance, can take minutes
  // (live P0.15h). Doing it eagerly at startup starved pg-boss's job poller during the block, so a queued run
  // was never delivered. Lazily inside the handler, pg-boss delivers the job first (the run enters
  // `provisioning`), then the blocking import runs, then the Job launches — slow on the first launch, reliable.
  // The timeout+retry around the build/launch (see `ensureLauncher`/`launcher.launch`) still bounds a true hang.

  // run.start / resume / cancel consumers (the payload → orchestrator mapping). pg-boss delivers a batch.
  // SLO.1 — NOTIFY wakes these two consumers instantly; `pollingIntervalSeconds: 0.5` is the floor if
  // the listener is ever down (default 2 s would stack onto the queued→running budget).
  await boss.work<RunJobPayload>(RUN_JOBS.start, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
    for (const job of jobs) await handleRunStart(deps, job.data);
  });
  await boss.work<RunJobPayload>(RUN_JOBS.resume, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
    for (const job of jobs) {
      const res = await handleRunResume(deps, job.data);
      // re-debit the refunded phases FIRST at resume (REQ-SPEC-24.6), keyed per episode (resume:<run>:<attempt>).
      if (res.ok)
        await reDebitOnResume(deps, {
          runId: res.runId,
          workspaceId: job.data.workspaceId,
          attempt: res.attempt,
        });
    }
  });
  await boss.work<RunJobPayload>(RUN_JOBS.cancel, async (jobs) => {
    for (const job of jobs) await handleRunCancel(deps, job.data);
  });
  // P1.12 — the last-phase-gate finalize (`approve_outline` resolves → `finalizing` → this job
  // settles the run + applies the Approve-outline consequences; no pod resumes).
  await boss.work<RunJobPayload>(RUN_JOBS.finalize, async (jobs) => {
    for (const job of jobs) await handleRunFinalize(deps, job.data);
  });

  // PRB.16b F25 — the gate-expiry consumer: P0.10's `gate:<id>` design was never registered here AND was an
  // illegal pg-boss name (`:`), so deadline-bearing gates' expiry jobs were never scheduled or consumed.
  // One queue, one consumer; the handler re-reads the deadline + resolves per the gate's on_expiry.
  await boss.work<{ gateId: string; workspaceId: string }>(GATE_EXPIRY_QUEUE, async (jobs) => {
    for (const job of jobs) {
      const outcome = await handleGateExpiryJob(deps, job.data);
      console.log(`[worker] gate.expiry ${job.data.gateId} → ${JSON.stringify(outcome)}`);
    }
  });

  // crons: the reaper (1 min — heartbeat-orphans + the stranded-run sweep, PRB.14), the parked sweep
  // (hourly), run-event retention + partition maintenance (daily).
  await boss.work(RUN_JOBS.reap, async () => {
    await handleRunReap(deps);
    const swept = await handleStrandedSweep(deps);
    for (const s of swept) console.log("[worker] stranded-sweep:", JSON.stringify(s));
  });
  await boss.schedule(RUN_JOBS.reap, "* * * * *");

  // P1.22 (REQ-ARCH-32; §12.8) — the pause-signal drain. The egress proxy's `SqlSignalSink` lands a
  // `pause_signals` row on a `suspicious_query` / `egress.denied` spike / `user_source_fetch`; this
  // sweep claims it (a `claimed_at` lease + bounded attempts — `drainPauseSignals`) and applies
  // `pauseRun`: the run parks `running → waiting_gate` at a refusal-class card and the sandbox exits.
  // A short setInterval — NOT a pg-boss cron (1-minute granularity is too slow for a security pause) —
  // keeps the pause latency ≈ the interval. A failed tick logs and the next tick retries; the drain
  // dead-letters a poisoned row after `PAUSE_MAX_ATTEMPTS` so the sweep can never wedge.
  const PAUSE_SWEEP_INTERVAL_MS = 5_000;
  const drainPause = () =>
    drainPauseSignals(deps, { system: systemExec })
      .then((r) => {
        if (r.claimed > 0) console.log(`[worker] pause-drain: ${JSON.stringify(r)}`);
      })
      .catch((err: unknown) => console.error("[worker] pause-drain failed:", errorLogValue(err)));
  void drainPause();
  setInterval(drainPause, PAUSE_SWEEP_INTERVAL_MS);

  // P1.22 W9 (§13.5; REQ-ARCH-34) — the SLO probe. Every 5 minutes `probeSlos` reads the DB-backed §13.5
  // signals on the system executor; each breach logs one structured `[slo]` line (the
  // `rhema_slo_violations` log-based metric + alert policies in infra/pulumi/monitoring.ts key on it) and
  // pages the ops webhook. Unmeasured signals are logged once at startup, not per tick. `error` readings
  // are logged per tick too (R6LOW.1 — a permanently failing probe must not be invisible until Monday's
  // review). The sweep rides pg-boss `slo.probe`, not setInterval, so the tick is a visible job row.
  const probeTick = () =>
    probeSlos(systemExec)
      .then((readings) => {
        for (const r of readings) {
          if (r.status === "breach") {
            const line = JSON.stringify({
              signal: r.key,
              value: r.value,
              threshold: r.threshold,
              target: r.target,
            });
            console.error(`[slo] violation ${line}`);
            void alertSink?.({
              kind: "slo_violation",
              signal: r.key,
              value: r.value,
              threshold: r.threshold,
              target: r.target,
            });
          } else if (r.status === "error") {
            console.error(`[slo] probe-error ${JSON.stringify({ signal: r.key, error: r.error ?? "unknown" })}`);
          }
        }
      })
      .catch((err: unknown) => console.error("[worker] slo-probe failed:", errorLogValue(err)));
  void probeSlos(systemExec).then((readings) => {
    for (const r of readings.filter((x) => x.status === "unmeasured")) {
      console.log(`[slo] unmeasured ${r.key}: ${r.unmeasuredReason ?? "no probe"}`);
    }
  });
  void probeTick();
  await boss.work("slo.probe", async () => {
    await probeTick();
  });
  await boss.schedule("slo.probe", "*/5 * * * *");

  // SLO.1 / REQ-ARCH-34 — the WEEKLY review made operational (docs/ops/slo-review.md). `sloWeeklyReview`
  // reads every §13.5 signal over a 7-day window; the consumer logs one `[slo] weekly` JSON line per
  // reading + a `[slo] weekly-summary` rollup (the `rhema_slo_weekly` log-based metric + the dashboard's
  // weekly tile in infra/pulumi/monitoring.ts key on both), so the weekly review is a durable artifact —
  // not someone's memory. A pg-boss cron (Mon 07:12 UTC — off the :00/:30 cron edges) survives restarts;
  // the boot readout double-fires at most once per deploy and the log is append-only, so that's fine.
  const logWeeklyReadout = async (): Promise<void> => {
    const readings = await sloWeeklyReview(systemExec);
    const counts = { ok: 0, breach: 0, empty: 0, unmeasured: 0, error: 0 };
    for (const r of readings) {
      counts[r.status] += 1;
      console.log(
        `[slo] weekly ${JSON.stringify({ signal: r.key, status: r.status, value: r.value, target: r.target, threshold: r.threshold })}`,
      );
    }
    console.log(`[slo] weekly-summary ${JSON.stringify(counts)}`);
  };
  await boss.work("slo.review.weekly", logWeeklyReadout);
  await boss.schedule("slo.review.weekly", "12 7 * * 1");
  void logWeeklyReadout().catch((err: unknown) =>
    console.error("[worker] slo weekly readout failed:", errorLogValue(err)),
  );

  // CITE.1 (REQ-VIS-9; ADR-084) — the cross-tenant citation-completeness rollup: a REPORTED signal
  // (deliberately not a §13.5 SLO row). Daily on the system executor, flagged test tenants excluded:
  // the trailing-7d aggregate upserts `citation_completeness_daily` and logs one `[cite]` JSON line —
  // the table is the durable time series, the log line the metric seam. A failure (a not-yet-migrated
  // column on a partial deploy) logs and retries next sweep — never fatal.
  const citeTick = async (): Promise<void> => {
    const agg = await recordCitationCompletenessDaily(systemExec);
    console.log(
      `[cite] completeness ${JSON.stringify({
        runs: agg.runs,
        cited: agg.cited,
        covered: agg.covered,
        missed: agg.missed,
        stripped: agg.stripped,
        backfillRanRuns: agg.backfillRanRuns,
        backfillResolved: agg.backfillResolved,
        searchCovered: agg.searchCovered,
        rate: agg.rate,
      })}`,
    );
  };
  await boss.work("cite.completeness.daily", citeTick);
  await boss.schedule("cite.completeness.daily", "45 3 * * *");
  void citeTick().catch((err: unknown) => console.error("[worker] cite completeness failed:", errorLogValue(err)));

  await boss.work(LEDGER_JOBS.sweepParked, async () => {
    await handleParkedSweep(deps);
  });
  await boss.schedule(LEDGER_JOBS.sweepParked, "0 * * * *");

  // PRB.08 — the §14.6 processing half: `stripe.event` consumes the parked stripe_events rows (top-up grant,
  // chargeback, dispute-won). A failed process throws → pg-boss retries; every arm is idempotent.
  await boss.work<StripeEventJobPayload>(STRIPE_EVENT_JOB, async (jobs) => {
    for (const job of jobs) {
      const outcome = await handleStripeEvent(deps, job.data);
      if (outcome.kind === "unresolved")
        throw new Error(`stripe event unresolved: ${outcome.reason}`);
      console.log(`[worker] stripe.event ${job.data.eventId} → ${outcome.kind}`);
    }
  });
  // the withheld-delivery re-drive (a chargeback's stash; enqueued by the dispute-won / reinstate path).
  await boss.work<RunDeliverJobPayload>(RUN_JOBS.deliver, async (jobs) => {
    for (const job of jobs) await handleRunDeliver(deps, job.data);
  });

  // P1.13 — the deterministic figure render (the render step's commit enqueues; the job renders the
  // committed spec server-side and emits figure.rendered). A render fault throws → pg-boss retries.
  await boss.work<{ figureId: string; runId: string; workspaceId: string }>(
    FIGURE_RENDER_QUEUE,
    async (jobs) => {
      for (const job of jobs) {
        const outcome = await handleFigureRender(deps, job.data);
        console.log(`[worker] figure.render ${job.data.figureId} → ${JSON.stringify(outcome)}`);
      }
    },
  );
  // REQ-BILL-13 — nightly provider-report reconciliation + the REQ-SPEC-24.1 balance assertion (3:15 UTC).
  await boss.work(USAGE_RECONCILE_JOB, async () => {
    const r = await handleUsageReconcile(deps);
    console.log(
      // R6OPS.1 — `reportError` distinguishes a bound-but-denied key (recorded + paged) from the
      // unconfigured skip; the balances verdict still prints either way.
      `[worker] usage.reconcile: report=${r.report ? `${r.report.matched} matched, drift ${(r.report.driftPct * 100).toFixed(2)}%` : (r.reportError ?? "skipped")}, window=${r.window ? `report $${r.window.reportUsd.toFixed(4)} vs proxy $${r.window.proxyUsd.toFixed(4)} drift ${(r.window.driftPct * 100).toFixed(2)}%` : (r.reportError ?? "skipped")}, balances ${r.balances.ok ? "ok" : `${r.balances.divergences} divergences`}`,
    );
  });
  await boss.schedule(USAGE_RECONCILE_JOB, "15 3 * * *");

  // P1.16 — the billing crons (§14.2/14.3): hourly period tick (boundary grants, scheduled downgrades,
  // renewal-failure 7d-warning → +14d downgrade, trial expiry, daily Free allowance), hourly auto-reload
  // sweep (no `deps.stripe` ⇒ a logged `no_stripe_port` skip — never a fabricated charge), weekly
  // estimator re-fit (Sunday 04:30 UTC).
  await boss.work(BILLING_PERIOD_TICK_JOB, async () => {
    const r = await handleBillingPeriodTick(deps);
    console.log(`[worker] billing.period-tick → ${JSON.stringify(r)}`);
  });
  await boss.schedule(BILLING_PERIOD_TICK_JOB, "5 * * * *");
  await boss.work(BILLING_AUTO_RELOAD_JOB, async () => {
    const r = await handleAutoReloadSweep(deps);
    console.log(`[worker] billing.auto-reload → ${JSON.stringify(r)}`);
  });
  await boss.schedule(BILLING_AUTO_RELOAD_JOB, "20 * * * *");
  await boss.work(BILLING_REFIT_JOB, async () => {
    const r = await handleEstimatorRefit(deps);
    console.log(`[worker] billing.estimator-refit → ${JSON.stringify(r)}`);
  });
  await boss.schedule(BILLING_REFIT_JOB, "30 4 * * 0");

  // P1.15 — the ingestion consumers (§9.5). Provider faults land on the connection row verbatim
  // (handler never throws on a provider error); a thrown job is a transient infra fault → pg-boss
  // retries. The daily sweep enqueues a `ingest.sync` per auto_schedule'd connection.
  await boss.work<IngestSyncJobPayload>(INGEST_JOB_NAMES.sync, async (jobs) => {
    for (const job of jobs) {
      const r = await handleIngestSync(ingestDeps, job.data);
      console.log(`[worker] ingest.sync ${job.data.connectionId} → ${JSON.stringify(r)}`);
    }
  });
  await boss.work<IngestReconstructJobPayload>(INGEST_JOB_NAMES.reconstruct, async (jobs) => {
    for (const job of jobs) {
      const r = await handleIngestReconstruct(ingestDeps, job.data);
      console.log(
        `[worker] ingest.reconstruct ${job.data.itemId} (${job.data.tier}) → ${JSON.stringify(r)}`,
      );
    }
  });
  await boss.work<VoicePurgeJobPayload>(INGEST_JOB_NAMES.voicePurge, async (jobs) => {
    for (const job of jobs) {
      const r = await handleVoicePurge({ ...ingestDeps, systemExec }, job.data);
      console.log(`[worker] voice.purge ${job.data.personaId} → ${JSON.stringify(r)}`);
    }
  });
  await boss.work(INGEST_JOB_NAMES.syncSweep, async () => {
    const { queued } = await handleIngestSyncSweep({ ...ingestDeps, systemExec });
    if (queued > 0) console.log(`[worker] ingest.sync.sweep enqueued ${queued}`);
  });
  await boss.schedule(INGEST_JOB_NAMES.syncSweep, "40 3 * * *"); // daily, offset from the reconcile/retention crons

  await boss.work(RUN_EVENT_JOBS.retention, async () => {
    await handleRunEventsRetention({ db: systemExec, clock });
  });
  await boss.schedule(RUN_EVENT_JOBS.retention, "30 3 * * *");
  await boss.work(RETENTION_JOBS.adminActions, async () => {
    await handleAdminActionsRetention({ db: systemExec, clock });
  });
  await boss.schedule(RETENTION_JOBS.adminActions, "35 3 * * *"); // daily, offset from run_events.retention
  await boss.work(RUN_EVENT_JOBS.partition, async () => {
    await handleRunEventsPartition({ db: systemExec, clock });
  });
  await boss.schedule(RUN_EVENT_JOBS.partition, "0 3 * * *");

  // BL-115 (298_R6FIX.31) — the outbox drain: the delayed arms' marker + outbox row now commit in
  // one request tx (migration 0064); this cron replays each pending row onto pg-boss with the
  // stored send options verbatim. Every minute is fast enough for the delayed arms (the
  // startAfter contract lives in send_options, not the drain cadence); a failed send re-arms on
  // the claim lease, and attempts beyond OUTBOX_MAX_ATTEMPTS stay unsent-and-visible.
  await boss.work(OUTBOX_DRAIN_QUEUE, async () => {
    const r = await drainOutbox({ queue: deps.queue }, { system: systemExec });
    if (r.claimed > 0) console.log(`[worker] outbox.drain → ${JSON.stringify(r)}`);
  });
  await boss.schedule(OUTBOX_DRAIN_QUEUE, "*/1 * * * *");

  // PRB.09 — the notification consumers: `notify` (domain jobs — re-read state, claim, mint links, enqueue
  // mail) and `mail.send` (the Resend transport leg). Payloads are the NotificationJobPayload shapes.
  await boss.work("notify", async (jobs) => {
    for (const job of jobs)
      await handleNotifyJobPayload(deps, job.data as Parameters<typeof handleNotifyJobPayload>[1]);
  });
  await boss.work("mail.send", async (jobs) => {
    for (const job of jobs)
      await handleMailSendJobPayload(
        deps,
        job.data as Parameters<typeof handleMailSendJobPayload>[1],
      );
  });
  // P1.19 — the deferred §5.11 rows' sweeps. Each fans out one `notify` job per WORKSPACE through the
  // system client (cross-tenant enumeration must never ride the RLS-scoped tenant pool); the tenant-
  // scoped notify handler does the per-workspace work with its own dedup claims, so a re-fired sweep
  // is idempotent.
  const sweepWorkspaces = async (
    type: "voice_digest" | "trial_ending" | "run_digest",
    grainKey: string,
  ) => {
    const res = await systemExec.query(`select id from workspaces order by id`, []);
    for (const w of res.rows as { id: string }[]) {
      await deps.queue.send(
        "notify",
        { type, workspaceId: w.id },
        { singletonKey: `notify:${type}:${w.id}:${grainKey}` },
      );
    }
  };
  await boss.work("notify.sweep.weekly", async () => {
    await sweepWorkspaces("voice_digest", new Date().toISOString().slice(0, 10));
  });
  await boss.schedule("notify.sweep.weekly", "45 4 * * 1"); // Mondays 04:45 UTC — the voice-stale digest
  await boss.work("notify.sweep.daily", async () => {
    await sweepWorkspaces("trial_ending", new Date().toISOString().slice(0, 10));
  });
  await boss.schedule("notify.sweep.daily", "50 4 * * *"); // daily — the day-12 trial + payment-failed scan
  await boss.work("notify.sweep.hourly", async () => {
    await sweepWorkspaces("run_digest", new Date().toISOString().slice(0, 13));
  });
  await boss.schedule("notify.sweep.hourly", "55 * * * *"); // hourly — the optional run-finished digest

  // JOURNEY.1 (REQ-SPEC-29; ADR-020) — the test-tenant auto-purge: hourly, on the system pool (a
  // deliberate allowlisted cross-tenant scan). Flagged workspaces past TEST_TENANT_PURGE_HOURS are
  // routed through `account.hard-delete` (grace bypassed — flagged accounts only).
  const testTenantPurgeHours = Number(process.env.TEST_TENANT_PURGE_HOURS ?? 26);
  await boss.work<TestTenantPurgeJob>(TEST_TENANT_PURGE_JOB, async (jobs) => {
    for (const job of jobs) {
      const r = await handleTestTenantPurge(job.data, { systemExec, queue: deps.queue });
      if (r.purgedWorkspaces.length > 0) {
        console.log(`[worker] test-tenant.purge → ${JSON.stringify(r)}`);
      }
      // F-R6WATCH.2-1 — the tombstone watchdog: re-arm any `project.purge` job that vanished without
      // firing (the armed job for 01M3SK38… disappeared before its 10-30 fire date and nothing noticed).
      // Best-effort inside this hourly tick: a failure logs and retries next hour, never fails the
      // tenant sweep itself.
      try {
        const s = await handleProjectPurgeSweep({ systemExec, queue: deps.queue });
        if (s.scanned > 0) {
          console.log(`[worker] project.purge.sweep → ${JSON.stringify(s)}`);
        }
      } catch (err) {
        console.error("[worker] project.purge.sweep failed (will retry next tick):", errorLogValue(err));
      }
      // RH-4 (270_R6OPS.4) — the same watchdog for `account.hard-delete`: a pending
      // `deletion_requested_at` must hold a live arm or the account is never destroyed.
      try {
        const s = await handleAccountDeleteSweep({ systemExec, queue: deps.queue });
        if (s.scanned > 0) {
          console.log(`[worker] account.hard-delete.sweep → ${JSON.stringify(s)}`);
        }
      } catch (err) {
        console.error("[worker] account.hard-delete.sweep failed (will retry next tick):", err);
      }
    }
  });
  await boss.send(
    TEST_TENANT_PURGE_JOB,
    { olderThanHours: testTenantPurgeHours },
    { singletonKey: "boot" },
  );
  await boss.schedule(TEST_TENANT_PURGE_JOB, "10 * * * *", {
    olderThanHours: testTenantPurgeHours,
  });

  // PRB.16 — the auth-mail transport (magic links). A plain `to/subject/text/html` send — no notification
  // delivery row (pre-auth mail has no workspace). Unconfigured mailer ⇒ drop (the api's enqueue remains
  // as a dead-letter-visible claim; Resend is PRB.16's deferred live leg).
  await boss.work("auth.mail", async (jobs) => {
    for (const job of jobs) {
      const p = job.data as { to: string; subject: string; text: string; html: string };
      if (!deps.mailer) {
        // Never log the recipient address — a mailbox is PII (R6LOW.1 / RH-A1-6); the job id is enough
        // to correlate the dropped row with the pg-boss record.
        console.log(`[worker] auth.mail dropped (no mailer configured): job=${job.id}`);
        continue;
      }
      await deps.mailer.send({
        to: p.to,
        subject: p.subject,
        text: p.text,
        html: p.html,
        // pg-boss job id is the stable per-send identity — a redelivered job dedupes at the provider.
        idempotencyKey: `auth.mail:${job.id}`,
      });
    }
  });

  // P1.18 — the account-export build (REQ-ACCT-3): re-reads the account_exports row, builds the zip
  // via @rhema/archive, stores it content-addressed, mints the 7-day token, emails the link. The
  // handler never throws on a deterministic failure (the row lands `failed`; a fresh request
  // starts a new build) — a throw would burn retries on a build that cannot succeed.
  const accountExportDeps: WorkerAccountExportDeps = {
    systemExec,
    contentStoreFor: deps.contentStoreFor,
    clock,
    ...(deps.mailer ? { mailer: deps.mailer } : {}),
    ...(deps.emailFrom ? { emailFrom: deps.emailFrom } : {}),
    // the emailed link hits the API's token-gated /export/download (the web app proxies it).
    ...(env.apiPublicUrl
      ? { linkBaseUrl: env.apiPublicUrl }
      : env.appBaseUrl
        ? { linkBaseUrl: env.appBaseUrl }
        : {}),
  };
  await boss.work<AccountExportJobPayload>(ACCOUNT_EXPORT_QUEUE, async (jobs) => {
    for (const job of jobs) {
      const r = await handleAccountExport(accountExportDeps, job.data);
      console.log(`[worker] account.export ${job.data.exportId} → ${JSON.stringify(r)}`);
    }
  });

  // P1.20 — the account hard-delete (REQ-ACCT-4; §13.3): the api enqueues it at the grace end when
  // the user confirms; the handler re-checks the marker (a cancel inside grace no-ops), then past
  // grace destroys content + PII while retaining anonymized ledger/usage rows + the billing account.
  await boss.work<AccountHardDeleteJob>(ACCOUNT_HARD_DELETE_JOB, async (jobs) => {
    for (const job of jobs) {
      // RH-4 — the F-R6WATCH.2-1 loud-failure arm on the destruction path: pg-boss swallows a
      // handler throw into a silent `failed` row (no `error` event, the success log prints only
      // post-return) — a throwing hard-delete used to vanish with no trace AND leave the promised
      // deletion undone. Log the user id + error before rethrowing (retry semantics are pg-boss's).
      try {
        const r = await handleAccountHardDelete(job.data, { systemExec });
        console.log(`[worker] account.hard-delete ${job.data.userId} → ${JSON.stringify(r)}`);
      } catch (err) {
        console.error(
          `[worker] account.hard-delete ${job.data.userId} FAILED — pg-boss retries/fails per queue policy:`,
          err,
        );
        throw err;
      }
    }
  });

  // STB.2 / D-P1.04-2 — the project tombstone's purge sweep (REQ-ARCH-28): the api enqueues at
  // delete + 30d; the handler re-reads `projects.deleted_at` (a restore no-ops; a re-delete
  // re-schedules off the CURRENT tombstone) and past grace hard-deletes the project tree (the
  // `projects` cascade) + the now-unreferenced content-addressed object keys.
  const purgeBlobs = await createGcsBlobStore(env.objectsBucket);
  await boss.work<ProjectPurgeJob>(PROJECT_PURGE_JOB, async (jobs) => {
    for (const job of jobs) {
      // F-R6WATCH.2-1 — a handler throw must be LOUD, not invisible: pg-boss fails the job (retry →
      // terminal) without emitting an `error` event for handler failures, and the success log below
      // only prints after the handler returns — so a throwing purge vanished with no trace at all.
      // Log the project id + error before rethrowing (the retry/failure semantics are pg-boss's).
      try {
        const r = await handleProjectPurge(job.data, {
          systemExec,
          queue: deps.queue,
          blobs: purgeBlobs,
        });
        console.log(`[worker] project.purge ${job.data.projectId} → ${JSON.stringify(r)}`);
      } catch (err) {
        console.error(
          `[worker] project.purge ${job.data.projectId} FAILED — pg-boss retries/fails per queue policy:`,
          errorLogValue(err),
        );
        throw err;
      }
    }
  });

  console.log("[worker] run-lifecycle consumers + crons registered");

  // The health port binds LAST (see the top-of-init comment): until this listen succeeds the startup
  // probe stays unanswered, the instance stays `starting`, and the CPU boost keeps covering init —
  // including the eager k8s import above. Binding earlier is what let the throttled candidate starve
  // mid-init (R6SOAK.1's `pg-boss connect timeout → exit(1)`).
  health.listen(Number(process.env.PORT ?? 8080));
  console.log("[worker] startup: ready — health port bound, consumers live");
}

// Run when invoked as the container entrypoint (`node dist/main.js`), not when imported.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  startWorker().catch((err: unknown) => {
    console.error("[worker] failed to start:", errorLogValue(err));
    process.exit(1);
  });
}
