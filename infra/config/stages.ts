// Stage configuration (spec §13.2), as PURE data so the invariants are unit-testable without a live
// GCP deploy. The Pulumi program (`infra/pulumi/`) consumes this to build the real GCP resources, so
// the same numbers the tests assert are the numbers that deploy. The security-critical facts — the
// sandbox subnet has NO Cloud NAT and NO default internet route (REQ-ARCH-2), prod's managed Postgres
// stays warm (Cloud SQL, amended 2026-09-17 — dev/previews keep AlloyDB), previews are paused/small
// with isolated buckets and a per-run spend guard — live here
// and are asserted by tests, standing in for the live route/firewall checks that need H0 (the deployed
// VPC) to read directly (DEFERRALS D-P0.01-2).
//
// AWS→GCP amendment (2026-09-02): Aurora→AlloyDB, S3→GCS, IGW/NAT→Cloud NAT + default-route, security
// group→egress firewall. The abstract facts (no internet reachability for the sandbox; per-run caps;
// versioned isolated buckets) are provider-independent and carry over verbatim.

import type {
  DebitMode,
  PurchaseMode,
  RefundWindowMode,
  SignupMode,
} from "@rhema/contracts";

export type StageKind = "dev" | "preview" | "prod";

/**
 * PRB.15 — the production serving surface (§13.1; `D-PRB.02-1`'s IaC leg). **Amended 2026-09-17:** the
 * operator controls the single `rhema.tools` zone (the earlier `rhema.app` + `rhemausercontent.com`
 * scheme is superseded). The app rides the apex, the api the `api.` subdomain, and user-uploaded
 * content serves from the cookieless `usercontent.rhema.tools` origin (the `*.` wildcard for
 * per-workspace content hosts was dropped at Stage B 2026-09-17 — Google managed certs reject
 * wildcard SANs; reviving it needs Certificate Manager + DNS authorization). The
 * separate-registrable-domain split is gone, so cookie isolation
 * now rests on the `usercontent` origin setting NO cookies and every auth cookie being host-only
 * `__Host-`-prefixed — a `Domain=rhema.tools` cookie planted from a sibling subdomain can neither
 * shadow the session nor leak it back (see `apps/api/src/auth.ts`, asserted by `auth.test.ts`).
 * Non-prod stages keep the `${stack}.rhema.dev` placeholder and carry no `domains` block.
 */
export interface StageDomains {
  /** The web app's public origin (`rhema.tools` apex on prod). */
  readonly app: string;
  /** The api service's public origin (`api.rhema.tools` on prod — same LB, host-routed). */
  readonly api: string;
  /** The cookieless user-content origin host (bare host only — no `*.` wildcard; see above). */
  readonly userContent: string;
}

/** Every domain the prod managed certificate + URL map must cover (apex, api, user-content host). */
export const PROD_DOMAINS: StageDomains = {
  app: "rhema.tools",
  api: "api.rhema.tools",
  userContent: "usercontent.rhema.tools",
} as const;

/**
 * Every Secret Manager secret-id suffix the program provisions (stack-prefixed `rhema-<stack>-<id>`);
 * each stage's `requiredSecrets` names the subset that must carry a *version* before its services
 * serve. Values are always operator-set out of band — never in repo, Pulumi config, or any ledger
 * (HUMAN-H6; REQ-ARCH-30). `anthropic-api-key` stays reachable ONLY from the egress-proxy
 * (REQ-ARCH-31).
 */
export const ALL_SECRET_IDS = [
  "anthropic-api-key", // provider key — egress-proxy only (REQ-ARCH-31)
  "run-token-signing-key", // RS256 run-token keypair — api/worker mint+verify, proxy verifies
  "alloydb-password", // the postgres bootstrap password (H6) — engine-agnostic (AlloyDB on dev,
  //   Cloud SQL on prod); the operator builds DATABASE_URLs from it. Id kept for stack continuity.
  "better-auth-secret", // api — session/signing secret (PRB.12)
  "google-oauth-client-secret", // api — Google sign-in (PRB.12; the client id is deploy config)
  "stripe-secret", // api + worker — Checkout/Portal + auto-reload off-session charges (P1.16; was worker-only PRB.08)
  "stripe-webhook-secret", // api — the whsec_… verifying POST /stripe/webhook (PRB.08)
  "email-action-secret", // api verifies + worker mints the one-click HMAC (PRB.09)
  "resend-api-key", // worker — the mail.send transport (PRB.09)
  "anthropic-admin-key", // worker — the Usage & Cost report for usage.reconcile (PRB.08)
  "ops-alert-webhook-url", // worker — the >2%-drift / balance-divergence alert sink (PRB.08).
  //   REQUIRED on prod again (amended 2026-09-18 — PRB.17's gate answer chose the "tiny webhook
  //   catcher" alert path, so the worker's OPS_ALERT_WEBHOOK_URL env must exist before prod serves)
  "user-content-signing-key", // api — the CDN edge-signing key for the PRIVATE user-content bucket.
  //   INERT since 2026-10-21 (ADR-113, R6UCD.1): the edge-signed path never worked (LB→bucket
  //   origin read denied) and the operator ruled its repair out — the api mints GCS V4 signed GETs
  //   on storage.googleapis.com instead (IAM signBlob, no key material). The secret + the backend
  //   bucket's key entry stay deployed (CDN removal is a separate cost/infra decision) but NO code
  //   reads them — the api SA's objectAdmin grant on the bucket is what makes minting possible.
  "app-database-url", // SEC.1 — the `rhema_app_login` user-serving DSN for api + worker. Its version
  //   is PULUMI-MANAGED (a @pulumi/random password materialized as the version by the program itself
  //   — never operator-seeded, never committed; the value sits encrypted in stack state + SM only).
  "collab-database-url", // SEC.1 — the `rhema_collab` role's DSN (REQ-ARCH-30: no plaintext env on
  //   collab). Operator-seeded like the rest — seed BEFORE the deploy that flips collab's env to
  //   secretKeyRef or the service crash-loops on a versionless secret.
  "turbo-cache-token", // OPS.2 — the Bearer every CI/local turbo client presents to the self-hosted
  //   remote-cache service (apps/turbo-cache). Its version is PULUMI-MANAGED on EVERY stage (a
  //   @pulumi/random value the program writes — never operator-seeded, never committed; REQ-ARCH-30).
  //   The token is the endpoint's only authz (the Cloud Run service is deliberately unauthenticated
  //   for GitHub-hosted runners — see the OPS.2 cache-server ADR).
] as const;

/**
 * The prod secret set — every name HUMAN-H6 must seed a version of before `pulumi up prod` serves.
 * `ops-alert-webhook-url` is back IN (amended 2026-09-18 — the PRB.17 gate answer named the webhook
 * catcher the prod alert destination; the drift/balance-divergence alert path fails closed without it).
 */
export const PROD_REQUIRED_SECRETS: readonly string[] = ALL_SECRET_IDS;

/**
 * OPS.1 (REQ-ARCH-30/REQ-SPEC-30) — the non-prod secrets whose VALUES are generated in-program and
 * materialized as Secret Manager versions by `infra/pulumi/index.ts` itself: `@pulumi/random`
 * passwords (better-auth, email-action, the postgres bootstrap, the `rhema_app_login`/`rhema_collab`
 * DSNs, the composed system DSN) and a `@pulumi/tls` RS256 run-token keypair. A fresh `dev`/`pr-<n>`
 * stack therefore needs NO hand-set `rhema:*DatabaseUrl` config and no two-pass role ceremony — the
 * migrate Job turns the generated role passwords live (`ALTER ROLE … LOGIN`). Values sit encrypted
 * in Pulumi state + Secret Manager only; prod NEVER runs this path (its set above is unchanged, and
 * `system-database-url`'s container is non-prod-only so prod's provisioned set does not drift).
 */
export const NONPROD_GENERATED_SECRET_IDS = [
  "run-token-signing-key",
  "better-auth-secret",
  "email-action-secret",
  "alloydb-password",
  "app-database-url",
  "collab-database-url",
  "system-database-url",
  "turbo-cache-token", // OPS.2 — program-written on every stage (all-stages generated: prod's token
  //   is ALSO IaC-minted — a brand-new secret with no operator-seeded state to adopt).
  "identity-headers-key", // 267_R6SEC.2 (RH-10) — the per-stage shared key the api's
  //   non-prod x-rhema-* identity-header shim demands on `x-rhema-identity-key`; program-minted
  //   like the rest of this set. NON-PROD ONLY: kept OUT of ALL_SECRET_IDS (the
  //   system-database-url precedent — prod's provisioned set stays byte-identical and the shim
  //   itself is never armed on prod).
] as const;

/** The dev secret set (OPS.1 — trimmed 2026-10-04): the shared-integration stack boots on the
 *  non-production provider key plus the IaC-generated set — no third-party credentials. Stripe /
 *  Resend / Google-OAuth / admin-key surfaces stay gated OFF on dev (each consumer fails closed with
 *  a named reason — `stripe_unconfigured`, the mail no-op, `/api/auth/*` 404); a ticket that needs
 *  one of them live on dev restores the id here AND has the operator seed a version. The ops-alert
 *  sink stays prod-only. */
export const DEV_REQUIRED_SECRETS: readonly string[] = [
  "anthropic-api-key",
  ...NONPROD_GENERATED_SECRET_IDS,
];

/** The preview secret set (OPS.1): the non-production provider key (the dev value, seeded into the
 *  preview's own `rhema-pr-<n>-anthropic-api-key` container — never `rhema-prod-*`) plus the
 *  IaC-generated set. Previews never carry production secrets or third-party keys (REQ-ARCH-38). */
export const PREVIEW_REQUIRED_SECRETS: readonly string[] = [
  "anthropic-api-key",
  ...NONPROD_GENERATED_SECRET_IDS,
];

/**
 * The managed Postgres engine for the stage (PRB.15 amended 2026-09-17 — prod moved to Cloud SQL for
 * cost: the operator's ~$50/mo prod infra budget cannot carry AlloyDB's ~$270/mo minimum primary;
 * §12's provider table already called Cloud SQL "the simpler swap"). Dev stays on AlloyDB (it is the
 * already-live dev substrate); previews keep the small/paused AlloyDB shape.
 */
export type DatabaseEngine = "alloydb" | "cloudsql";

export interface DatabaseConfig {
  engine: DatabaseEngine;
  /**
   * AlloyDB only: primary instance vCPU count (AlloyDB sizes by CPU). Ignored on Cloud SQL — the
   * `cloudSqlTier` drives the shape.
   */
  primaryCpuCount?: number;
  /**
   * Cloud SQL only: the machine tier. `db-g1-small` (1 shared vCPU / 1.7 GiB) is the minimal
   * prod-ready shared-core tier — `db-f1-micro` is the absolute floor (~0.6 GiB) but too thin to
   * call prod-ready. Ignored on AlloyDB.
   */
  cloudSqlTier?: string;
  /**
   * Cloud SQL only: `settings.availabilityType`. `ZONAL` = single-zone (no standby); `REGIONAL`
   * = HA with a synchronous standby in a second zone (the GD-HA.R6 ruling landed prod on
   * REGIONAL 2026-10-22 — R6INF.1; ~2× the instance+storage price, +$25.55 core per ADR-082).
   * The ZONAL→REGIONAL transition is an in-place settings patch with an instance restart —
   * never a replace; a `pulumi preview` showing `+-` on `rhema-prod-postgres` aborts the
   * deploy. Ignored on AlloyDB (its instance has its own `availabilityType`).
   * 2026-11-29 (ADR-138, `GD-COST-TRIM.R7`): prod returns to ZONAL — the operator ruled HA
   * optional for the cost cut; the REGIONAL→ZONAL direction is the same in-place patch +
   * restart (the standby is dropped; the primary zone, private IP, backups and PITR stay).
   */
  cloudSqlAvailabilityType?: "ZONAL" | "REGIONAL";
  /**
   * Whether the database is stopped/paused when idle (previews only, to avoid idle spend). Dev and
   * prod keep the primary warm; a preview's database is the small/paused stand-in (REQ-ARCH-38).
   */
  paused: boolean;
  /**
   * Backup + point-in-time-recovery retention in days (REQ-ARCH-28). AlloyDB: the continuous-backup
   * recovery window (35d). Cloud SQL: that many DAILY automated backups retained — its PITR
   * transaction-log window hard-caps at 7 days, so the PITR half lands at 7 regardless (the honest
   * ceiling; the 35-day spirit survives as the backup horizon, not the recovery granularity).
   */
  backupRetentionDays: number;
}

export interface VpcSubnet {
  name: string;
  /** CIDR mask size; spec sizes subnets at /20. */
  cidrMask: number;
  /**
   * A `0.0.0.0/0` default route to the default internet gateway. The sandbox subnet MUST be false —
   * with no default route, packets to the internet have nowhere to go (REQ-ARCH-2).
   */
  hasDefaultInternetRoute: boolean;
  /**
   * Cloud NAT egress. The sandbox subnet MUST be false — not even NATed egress is permitted; the ONLY
   * way out is the egress-proxy (which itself sits on a NATed subnet). (REQ-ARCH-2)
   */
  hasCloudNat: boolean;
  /**
   * The POD-level egress guarantee for this subnet. For the sandbox this stays the egress-proxy ONLY
   * (REQ-ARCH-2) — enforced at the pod layer by the `runs`-namespace NetworkPolicy (dataplane-v2), which is
   * strictly tighter than the node firewall. This is the security-critical fact the boundary rests on.
   */
  egressTargets: string[];
  /**
   * The NODE-level egress the subnet's firewall permits, which is broader than `egressTargets` by design: a
   * private GKE node with no NAT still must reach the Private-Google-APIs VIP (image pull, GCS, Secret Manager)
   * and the GKE control plane to bootstrap (D-P0.15c-8). This is NOT arbitrary-internet egress and does NOT
   * loosen the pod guarantee above — the NetworkPolicy still confines the pods to the proxy + kube-dns.
   */
  nodeEgressTargets?: string[];
}

export interface VpcConfig {
  subnets: VpcSubnet[];
}

/**
 * COST.1 (REQ-COST-3) — the Cloud Run serving posture as test-asserted stage facts, moved out
 * of `compute.ts`'s ternaries so a lever is a data flip the tests pin (REQ-COST-1/2 execution
 * evidence = the fact + the `pulumi up`, not an inferred program behavior). `convertSvc` sits
 * beside `services` because it is declared outside the services loop (ONB.1).
 */
export type CloudRunServiceName = "export" | "fetcher" | "api" | "web" | "worker" | "collab";

/**
 * CPU-billing posture — maps to the container `cpuIdle` field / `run.googleapis.com/cpu-
 * throttling` annotation. `"request"` (cpuIdle=true) allocates CPU only while a request is
 * being processed — the cold-floor posture; `"instance"` (cpuIdle=false) keeps CPU allocated
 * between requests, required ONLY for services doing real background work (the worker's
 * pg-boss consumers + crons). Instance-billed min instances bill at ~5× the request-billed
 * min-instance rate — the convert-svc drift class COST.1 reverts.
 */
export type CpuBillingMode = "request" | "instance";

export interface CloudRunServicePosture {
  /** Resident instances. 0 = scale-to-zero (cold floor — the ruling-(a) default); ≥1 = warm floor. */
  minInstances: number;
  maxInstances: number;
  cpuBilling: CpuBillingMode;
  /** Explicit container resource shape (worker right-size / convert-svc headroom levers). */
  resources?: {
    cpu: string;
    memory: string;
    /** Free burst CPU during instance startup — blunts cold-start latency (worker cold-import, convert-svc previews). */
    startupCpuBoost?: boolean;
  };
}

export interface CloudRunPosture {
  /** The services-loop posture (export/fetcher/api/web/worker/collab). */
  services: Record<CloudRunServiceName, CloudRunServicePosture>;
  /** ONB.1's warm convert service — its min floor exists FOR `import_preview_p95_s` ≤ 20 s. */
  convertSvc: CloudRunServicePosture;
}

/**
 * R8COST.1 (ADR-140) — where the always-on worker runs.
 * - `"cloud-run"`: the Cloud Run service (min=1, instance-billed — ≈ $46 gross / $27 net per month
 *   on prod, the largest controllable line after the E2 commitment).
 * - `"both"`: the cutover window — the Cloud Run worker keeps running (its deletion protection
 *   lifted so the next step can remove it) AND the VM worker joins. pg-boss consumers and crons
 *   are multi-instance safe (the Cloud Run worker already scales to `workerMax` = 3), so two
 *   workers side by side is a supported shape, not a split brain. Monitoring stays on Cloud Run.
 * - `"gce"`: only the VM worker — a size-1 zonal MIG of COS VMs running the SAME worker image,
 *   billed on demand (Google cancelled the E2 commitment on 2026-12-10). Its size is `WORKER_VM`
 *   below, chosen by soak (ADR-141). Monitoring follows the VM (`cos_containers` log shape).
 */
export type WorkerRuntime = "cloud-run" | "both" | "gce";

/**
 * The sandbox cluster's shape. Prod's values are one object so a preview can take them whole
 * (`rhema:runTaskPoolShape: prod`, R8COST.3) instead of copying them.
 */
export interface RunTaskClusterFacts {
  /** One zone (`<region>-a`) or the whole region with nodes pinned to two zones. */
  readonly zonal: boolean;
  readonly machineType: string;
  /**
   * R8COST.1 — the pool's boot-disk size (GiB). Undefined ⇒ GKE's 100 GiB default (dev/previews
   * unchanged). Prod measured 16 GiB used of 100 (rootfs incl. a 10 GiB image fs, kubelet stats
   * summary 2026-12-03); 40 GiB keeps >2× headroom for image pulls and cuts ≈ $4.8/mo of
   * pd-balanced capacity. The pool must keep its NAME (an in-place update): the AppArmor-loader
   * and image-prepull DaemonSets (`infra/k8s`) and the worker's `SANDBOX_NODE_POOL` select nodes
   * by pool name, so a REPLACE (a new autonamed pool) would strand run pods on a node without the
   * `rhema-run-task` profile. A preview showing `+-` on the node pool aborts the apply.
   */
  readonly diskSizeGb?: number;
  /**
   * R8COST.3 (ADR-142) — let GKE size the pool. Undefined ⇒ one node, always. Set ⇒ Pulumi owns
   * only the limits and never the node count. The limits are PER ZONE, so this needs `zonal`.
   * `minNodes: 0` alone does not empty the cluster's only pool: that also takes GKE 1.37 and a
   * cluster setting Pulumi does not manage (`docs/ops/run-task-pool.md`).
   */
  readonly autoscale?: { readonly minNodes: number; readonly maxNodes: number };
}

/** R8COST.1 — the VM worker's shape (read only when `workerRuntime` is `"both"` or `"gce"`). */
export interface WorkerVmPosture {
  /**
   * `e2-micro` = 2 shared vCPU + 1 GiB, the smallest E2 size that passed the ADR-141 soak. The
   * worker's cold `@kubernetes/client-node` import is CPU-bound (D-P0.15h-3, the R6SOAK.1/.2 RED
   * soaks on Cloud Run); shared-core E2 bursts through it, and still launches in 18.5 s with the
   * burst budget spent. The worker, COS and Docker need about 500 MiB. Next size up: `e2-small`.
   */
  readonly machineType: string;
  /** COS boot disk (GiB) — the image pull + logs; COS's minimum is 10. */
  readonly bootDiskSizeGb: number;
}

export interface StageConfig {
  kind: StageKind;
  /** The stage's managed Postgres (AlloyDB on dev/preview; Cloud SQL on prod — amended 2026-09-17). */
  database: DatabaseConfig;
  vpc: VpcConfig;
  /** GCS buckets isolated per stage (never shared across stages). */
  isolatedBuckets: boolean;
  /** GCS object versioning on (REQ-ARCH-28). */
  gcsVersioning: boolean;
  /** Per-run spend guard in USD; previews are capped hard (Base tier only, $3/run — REQ-ARCH-38). */
  maxUsdPerRun: number;
  /** Previews never receive production secrets or user-text fixtures (REQ-ARCH-38). */
  allowsProductionSecrets: boolean;
  /**
   * PRB.13 — `signup.mode` (REQ-BETA-19 amended 2026-09-16), deployed to BOTH consumers as `SIGNUP_MODE`
   * (the api's `POST /signup` admission gate + the web `/login` pre-gate — one source of truth, never a
   * secret). `invite` keeps the PRB.01 private-beta gate; `open` is the self-serve paid beta. Every stage
   * stays `invite` until the prod bring-up (PRB.15) deliberately flips prod — the flag fails closed.
   */
  signupMode: SignupMode;
  /**
   * BILL.3 — `purchase.mode` (ADR-028; REQ-BILL-16), deployed to the api as `PURCHASE_MODE` (a mode
   * string — never a secret). `closed` refuses Checkout session mints for real users
   * (`purchase_closed`); JOURNEY.1 `is_test` workspaces stay allowlisted so the N9 journey exercises
   * the real Stripe pages. Every stage ships `closed` — the operator re-opens by flipping this field
   * in a commit (auditable), never by a flag that could fail open.
   */
  purchaseMode: PurchaseMode;
  /**
   * ECON.1 — `debit.mode` (REQ-SPEC-32(a); ADR-031), deployed to the api AND the worker as
   * `DEBIT_MODE` (a mode string — never a secret). `committed` keeps the launched charge semantics
   * (commits debit max(pod claim, metered catch-up); the settle only tops up); `metered` charges
   * exactly the proxy meter `min(metered, cap)` on every charging terminal path. Every stage ships
   * `committed` — the operator flips the stage fact to `metered` in a commit (auditable) ONLY after
   * the calibrated caps deploy and the paid-account notice goes out (the ADR-013-paused flip;
   * `docs/ops/playbooks/metered-debit-flip.md`). Unset/unknown env parses `committed` — fail-closed.
   */
  debitMode: DebitMode;
  /**
   * DEF.4 — `refundWindow.mode` (ADR-071; REQ-SPEC-29), deployed to the api as `REFUND_WINDOW_MODE`
   * (a mode string — never a secret). `off` refuses `refund_closed` and renders no affordance
   * anywhere; `test_tenants` admits only server-flagged `is_test` workspaces — the Stage-B
   * posture, which is still closed for every real user; `open` flips only after BL-30's product
   * ruling (D-DEF.4-3 — an operator commit, auditable, never a flag that could fail open).
   * Unset/unknown env parses `off` — fail-closed on a money path.
   */
  refundWindowMode: RefundWindowMode;
  // SPA.28 — STAGE-FACT MIGRATION NOTE (REQ-SEQ-4's removal leg): `spaSurfaces` is REMOVED from
  // the stage facts. All 14 surface flips landed (dev: SPA.11…23; prod: SPAF.1…14), SPA.27
  // deleted the SSR documents, and the consult + override channels are gone — a stage flag
  // that can no longer change any serving behavior is dead machinery, not a safety knob. The
  // surface vocabulary survives as an always-on fact in `@rhema/contracts` (`SPA_SURFACES`).
  // Post-removal rollback of a flipped surface is revert+redeploy only (D-SPA.27-1).
  /**
   * PRB.15 — the stage's public serving surface (undefined off prod: previews keep the
   * `${stack}.rhema.dev` placeholder and never need real DNS). The Pulumi program builds the managed
   * cert's SAN list + the URL map's host rules from this block — the numbers the tests assert are the
   * numbers that deploy.
   */
  readonly domains?: StageDomains;
  /**
   * PRB.15 — the Secret Manager ids (unprefixed — the program prefixes `rhema-<stack>-`) that must
   * carry a version before this stage serves. `requiredSecrets` is the operator's seeding checklist
   * (HUMAN-H6); provisioning stays versionless, values never enter the program or any ledger.
   */
  readonly requiredSecrets: readonly string[];
  /**
   * OPS.2 — the Cloud Billing account this stage's budget alert + billing-export dataset attach to
   * (`billingAccounts/…` id, a non-secret fact). Prod only: the $50/mo budget alert (the operator's
   * stated ceiling — ADR-010's ~$50 target / ~$95 floor) is a prod posture, and the export dataset
   * lives in the prod project so the console export flip is one step (D-OPS.2-1). Undefined ⇒ the
   * billing module creates nothing.
   */
  readonly billingAccountId?: string;
  /**
   * R8COST.1 (2026-12-03, operator "continue with your recommendations") — the monthly USD
   * amount of the prod budget alert (`billing.ts`). OPS.2 set it at the $50 posture target;
   * the billed-actuals run-rate after ADR-138/139 is ≈ $150/mo, so a $50 alert trips every
   * month and can no longer flag a regression. Set just above the measured run-rate so the
   * 50% / 100% / 90%-forecast thresholds signal real drift. Read only when `billingAccountId`
   * is set (prod).
   */
  readonly budgetUsdPerMonth?: number;
  /** The sandbox GKE cluster + node pool the run-task Jobs land on (see `RunTaskClusterFacts`). */
  readonly runTaskCluster: RunTaskClusterFacts;
  /**
   * R8COST.3 — the GKE version a preview pins (`rhema:gkeVersion`). Never a stage fact: dev and prod
   * follow their release channel, and prod's 1.37 upgrade is a manual step (`docs/ops/run-task-pool.md`).
   */
  readonly gkeVersion?: string;
  /** R8COST.1 (ADR-140) — where the always-on worker runs (see `WorkerRuntime`). */
  readonly workerRuntime: WorkerRuntime;
  /** R8COST.1 (ADR-140) — the VM worker's machine shape. */
  readonly workerVm: WorkerVmPosture;
  /**
   * COST.1 — the Cloud Run serving posture (REQ-COST-3; min-instance counts, CPU-billing
   * mode, per-service resource shapes). The deployed numbers the tests assert are the
   * numbers that deploy — a lever is a fact flip + `pulumi up`, never a program edit.
   */
  readonly cloudRun: CloudRunPosture;
  /**
   * R6INF.1 (REQ-DEP-3; GD-HA.R6) — the egress-proxy regional MIG's `targetSize` (instance
   * count). GD-HA.R6 authorized prod ×2 (+$12.2/mo, ADR-082), but the bare flip CANNOT
   * converge: the MIG template pins the one reserved `networkIp` (`10.8.16.4` on prod) so
   * `proxyBaseUrl`/`ANTHROPIC_BASE_URL` never dangles — and exactly one resource may hold a
   * static internal IP, so a second instance's create fails permanently (F-R6INF.1-1).
   * Real ×2 needed a shared frontend first — ADR-122 (ruled by GD-REMAINING.R6,
   * 2026-10-23) lands it: the internal passthrough NLB below owns the one address
   * consumers dial, the NICs go ephemeral, and only then may the fact exceed 1 —
   * `compute.ts` enforces that at eval time. 2026-11-29 (ADR-138): prod is back to 1 on
   * the `"direct-ip"` frontend (the ILB's forwarding-rule minimum was the cost).
   */
  readonly egressProxyTargetSize: number;
  /**
   * R6INF.2 (ADR-122) — the egress-proxy frontend addressing design:
   * - `"direct-ip"`: the pre-ILB shape — consumers dial the MIG's one reserved
   *   `networkInterfaces[].networkIp`; `targetSize` must stay 1 (the single static
   *   internal IP can have exactly one holder) AND `egressProxyIpPin` must be true (an
   *   unpinned direct-ip NIC changes address on every recreate — `compute.ts` throws).
   *   ADR-138 (2026-11-29) returns prod here: no forwarding rule, the reserved `proxy-ip`
   *   follows autoheal/template rolls, and consumers self-wire to it.
   * - `"ilb"`: an internal passthrough NLB (the `proxy-vip` reserved internal Address +
   *   `proxy-be` RegionBackendService + `proxy-fr` ForwardingRule) fronts the MIG — the
   *   VIP, never a NIC, is the address `rhema:proxyBaseUrl` consumers dial.
   */
  readonly egressProxyFrontend: "direct-ip" | "ilb";
  /**
   * R6INF.2 (ADR-122 §Migration) — the transitional pin. While true the proxy template
   * keeps `networkInterfaces[].networkIp` bound to the reserved `proxy-ip` address even
   * when `egressProxyFrontend` is `"ilb"` — the `up` A/B window, where the frontend is
   * already live and the MIG's instance sits HEALTHY behind the VIP while consumers still
   * dial the old direct IP. Final posture is false everywhere: the VIP replaces the NIC
   * pin and the `proxy-ip` reservation stays reserved-but-unused as the rollback path
   * (ADR-122 §Rollback). `targetSize > 1` is legal only when this is false AND the
   * frontend is `"ilb"` — the `compute.ts` guard asserts exactly that. ADR-138: the pin is
   * also the PERMANENT half of the `"direct-ip"` frontend (required true there), and a
   * pinned template rolls by RECREATE (no surge — a surge instance can't take the one IP).
   */
  readonly egressProxyIpPin: boolean;
}

/**
 * The sandbox subnet is identical across stages: no default internet route, no Cloud NAT, egress only
 * to the egress-proxy firewall target. This is the network half of REQ-ARCH-2 (the process half is the
 * two-uid run-task image); a live deploy asserts these same facts against the real VPC (D-P0.01-2).
 */
function sandboxSubnet(): VpcSubnet {
  return {
    name: "sandbox",
    cidrMask: 20, // /20 per §13.2
    hasDefaultInternetRoute: false, // REQ-ARCH-2 — no 0.0.0.0/0 default route
    hasCloudNat: false, // REQ-ARCH-2 — no NATed egress either
    egressTargets: ["fw:egress-proxy"], // POD egress (NetworkPolicy): the proxy only — the security invariant
    // NODE egress (firewall): the proxy PLUS the PGA VIP + GKE master, so a no-NAT node can bootstrap +
    // pull images (D-P0.15c-8). Broader than the pod guarantee, never arbitrary-internet.
    nodeEgressTargets: ["fw:egress-proxy", "pga:private-googleapis", "fw:gke-master"],
  };
}

function baseVpc(): VpcConfig {
  return {
    subnets: [
      // Serverless/public tier: Cloud Run + the external HTTPS LB reach the internet directly.
      { name: "public", cidrMask: 20, hasDefaultInternetRoute: true, hasCloudNat: false, egressTargets: ["*"] },
      // Private app tier: no external IPs; egress to the internet is via Cloud NAT only.
      { name: "private-app", cidrMask: 20, hasDefaultInternetRoute: false, hasCloudNat: true, egressTargets: ["*"] },
      sandboxSubnet(),
    ],
  };
}

/**
 * COST.1 — the shared Cloud Run posture every stage starts from: EVERYTHING scale-to-zero
 * and request-billed (the cold floor) except the always-on worker — it consumes pg-boss and
 * runs every cron (run.reap, slo.probe, test-tenant.purge, usage.reconcile, slo.review.weekly),
 * so it can NEVER scale to zero and needs CPU allocated outside a request (`instance`-billed).
 * The worker's explicit 1 vCPU/1Gi + startup-boost shape is pinned by the live cold-import
 * finding (D-P0.15h-3: the throttled ~9-min @kubernetes/client-node import on 512Mi); convert
 * carries the same 1Gi headroom for mammoth/pdf.js spikes (ONB.1).
 */
function cloudRunPosture(p: {
  /** max scale for the standard services (prod 10, non-prod 2). */
  max: number;
  /** worker max (prod 3, non-prod 1). */
  workerMax: number;
  /** convert-svc min — prod keeps the SLO floor warm, non-prod scales to zero. */
  convertMin: number;
  /** convert-svc max (prod 4, non-prod 2). */
  convertMax: number;
  /**
   * R6SOAK.1 (REQ-ENG-7; D-COST.1-3 (a)) — an explicit worker posture override for the stage.
   * Unset ⇒ the D-P0.15h-3-pinned 1 vCPU/1Gi instance-billed shape; the preview stage carries
   * the right-size candidate (0.5 vCPU/512Mi + request billing — live finding on pr-206: Cloud
   * Run refuses `cpu < 1` under `cpuIdle:false`, so the candidate exists ONLY throttled, which
   * IS the D-P0.15h-3 posture under test) so the pr-<n> soak measures exactly the shape a
   * green verdict authorizes for prod — a stage-fact flip R6INF.1 owns, never a prod change here.
   */
  workerResources?: CloudRunServicePosture["resources"];
  /** R6SOAK.1 — see `workerResources`; the throttled-candidate billing mode rides the same override. */
  workerCpuBilling?: CpuBillingMode;
}): CloudRunPosture {
  return {
    services: {
      export: { minInstances: 0, maxInstances: p.max, cpuBilling: "request" },
      fetcher: { minInstances: 0, maxInstances: p.max, cpuBilling: "request" },
      api: { minInstances: 0, maxInstances: p.max, cpuBilling: "request" },
      web: { minInstances: 0, maxInstances: p.max, cpuBilling: "request" },
      // collab is the single-writer MVP shape (§5.10): max=1 at EVERY stage until the
      // multi-instance design lands — a Redis sync tier is the named upgrade.
      collab: { minInstances: 0, maxInstances: 1, cpuBilling: "request" },
      worker: {
        // Forbidden to zero (D1-F5): min=0 kills every consumer + cron. `instance` billing
        // keeps CPU alive between requests for the queue loops.
        minInstances: 1,
        maxInstances: p.workerMax,
        cpuBilling: p.workerCpuBilling ?? "instance",
        resources: p.workerResources ?? { cpu: "1", memory: "1Gi", startupCpuBoost: true },
      },
    },
    convertSvc: {
      // The warm floor IS the service's purpose (ONB.1/ADR-044: `import_preview_p95_s` ≤ 20 s).
      // Request-BILLED either way — the live `cpu-throttling:"false"` drift COST.1 reverts
      // (−$42/mo) while keeping the resident instance for the SLO. Zeroing the floor rides
      // the cold-start re-probe (D-COST.1-2).
      minInstances: p.convertMin,
      maxInstances: p.convertMax,
      cpuBilling: "request",
      resources: { cpu: "1", memory: "1Gi", startupCpuBoost: true },
    },
  };
}

/** R8COST.1 (ADR-140; sized by ADR-141) — the one VM worker shape every stage uses. */
export const WORKER_VM: WorkerVmPosture = { machineType: "e2-micro", bootDiskSizeGb: 10 };

export const STAGES: Record<StageKind, StageConfig> = {
  dev: {
    kind: "dev",
    database: { engine: "alloydb", primaryCpuCount: 2, paused: false, backupRetentionDays: 35 },
    vpc: baseVpc(),
    isolatedBuckets: true,
    gcsVersioning: true,
    maxUsdPerRun: 10,
    allowsProductionSecrets: false,
    signupMode: "invite", // PRB.13 — dev keeps the private-beta invite gate (open is prod-only)
    purchaseMode: "closed", // BILL.3 — purchase stays closed everywhere until the operator re-opens (ADR-028)
    debitMode: "committed", // ECON.1 — the metered flip is operator-paused; ship dark (ADR-031)
    refundWindowMode: "test_tenants", // DEF.4 — test-tenant-only everywhere until the go-live ruling
    // SPA.28 — `spaSurfaces` retired (see the StageConfig migration note): the dev flips
    // SPA.10…23 all landed and the field no longer wires to anything.
    requiredSecrets: DEV_REQUIRED_SECRETS,
    cloudRun: cloudRunPosture({ max: 2, workerMax: 1, convertMin: 0, convertMax: 2 }),
    workerRuntime: "cloud-run",
    workerVm: WORKER_VM,
    runTaskCluster: { zonal: false, machineType: "e2-standard-2" },
    egressProxyTargetSize: 1, // non-prod keeps the single-VM proxy floor (GD-HA.R6 is prod-only)
    // R6INF.2 (ADR-122): non-prod goes straight to the ILB posture — its `proxyBaseUrl`
    // self-wires to the VIP, so no consumer ever dials the dropped NIC pin.
    egressProxyFrontend: "ilb",
    egressProxyIpPin: false,
  },
  preview: {
    kind: "preview",
    database: { engine: "alloydb", primaryCpuCount: 2, paused: true, backupRetentionDays: 1 }, // small + paused
    vpc: baseVpc(),
    isolatedBuckets: true,
    gcsVersioning: true,
    maxUsdPerRun: 3, // REQ-ARCH-38
    allowsProductionSecrets: false, // REQ-ARCH-38
    signupMode: "invite", // PRB.13 — previews never self-serve
    purchaseMode: "closed", // BILL.3 — never a real purchase on a preview
    debitMode: "committed", // ECON.1 — previews keep the launched charge semantics (ADR-031)
    refundWindowMode: "test_tenants", // DEF.4 — test-tenant-only everywhere until the go-live ruling
    requiredSecrets: PREVIEW_REQUIRED_SECRETS,
    // R6SOAK.1 (REQ-ENG-7) measured the right-size CANDIDATE shape (0.5 vCPU/512Mi,
    // request-billed — Cloud Run refuses cpu<1 instance-billed) on pr-206: VERDICT RED, 6/6
    // iterations failed on the throttled cold-import (D-P0.15h-3 reproduced verbatim).
    // R6DEP.1 (2026-10-22): the candidate is NOT adopted — the preview worker reverts to the
    // D-P0.15h-3-pinned 1 vCPU/1Gi instance-billed default so every later pr-<n> (this deploy's
    // verification preview included) runs a worker that can actually consume its queues. The
    // override params stay in the posture seam; prod's flip remains R6INF.1's, gated on a
    // redesigned candidate + a fresh green soak.
    cloudRun: cloudRunPosture({
      max: 2,
      workerMax: 1,
      convertMin: 0,
      convertMax: 2,
    }),
    // R8COST.1 — previews stay on Cloud Run by default; a preview opts into the VM worker per
    // stack with `rhema:workerRuntime` (the ADR-140 soak), never by editing this fact.
    workerRuntime: "cloud-run",
    workerVm: WORKER_VM,
    runTaskCluster: { zonal: false, machineType: "e2-standard-2" },
    egressProxyTargetSize: 1, // non-prod keeps the single-VM proxy floor (GD-HA.R6 is prod-only)
    // R6INF.2 (ADR-122): same as dev — straight to the ILB posture (self-wire → VIP).
    egressProxyFrontend: "ilb",
    egressProxyIpPin: false,
  },
  prod: {
    kind: "prod",
    // Cloud SQL on prod (amended 2026-09-17): db-g1-small is the minimal prod-ready shared-core tier —
    // warm/ALWAYS (never paused; the F32 cold-start concern is moot at this size — it stays up).
    // 2026-10-22 (R6INF.1, REQ-DEP-3 / GD-HA.R6): REGIONAL — the ruled HA posture for a paid
    // public launch (synchronous standby in a second zone; +$25.55/mo core per ADR-082,
    // excepted from the $15 deploy rule). The ZONAL→REGIONAL transition is an in-place
    // `availabilityType` patch with an instance restart — backups + the 7-day PITR window are
    // preserved (PROD-BRINGUP §12c). 35 daily backups retained.
    // 2026-11-29 (ADR-138 / GD-COST-TRIM.R7 — operator, AskUserQuestion in the GCP cost-audit
    // session: "Rhema SQL single-zone"; HA ruled optional): back to ZONAL (≈ −$25.5/mo). This
    // reverses GD-HA.R6's SQL arm. Same in-place `availabilityType` patch + one restart; the
    // 35 daily backups + 7-day PITR are unchanged. A zone outage now means downtime until the
    // zone recovers or a PITR restore/clone into another zone (the R6OPS.1 drill: RTO 579 s).
    database: {
      engine: "cloudsql",
      cloudSqlTier: "db-g1-small",
      cloudSqlAvailabilityType: "ZONAL",
      paused: false,
      backupRetentionDays: 35,
    },
    vpc: baseVpc(),
    isolatedBuckets: true,
    gcsVersioning: true,
    maxUsdPerRun: 100,
    allowsProductionSecrets: true,
    signupMode: "open", // PRB.15 — self-serve paid beta on prod (REQ-BETA-19 amended)
    purchaseMode: "open", // R6LCH.1 flip 2 (GD-LAUNCH-MONEY.R6) — real-user purchase open at launch
    debitMode: "committed", // ECON.1 — flips only after calibrated caps + paid-account notice (ADR-031)
    refundWindowMode: "open", // R6LCH.1 flip 3 (GD-LAUNCH-MONEY.R6 / BL-30) — the §14.4 refund window open to real workspaces
    // SPA.28 — `spaSurfaces` retired (see the StageConfig migration note): the prod flips
    // SPAF.1…14 all landed (SPAF.14 = `editor`, the last — REQ-ED-13) and each surface's
    // session gates + the Page family's phone/showcase forced-SSR check still run ahead of
    // the shell serve exactly as the flip history describes — the flag consult between them
    // is simply gone. Post-removal there is no flag to revert: a renderer regression is a
    // revert+redeploy of the serving code (D-SPA.27-1), never a stage-fact change.
    domains: PROD_DOMAINS,
    requiredSecrets: PROD_REQUIRED_SECRETS,
    // OPS.2 — the prod billing account (verified live: `gcloud billing projects describe
    // rhema-507501`). Enables the $50 budget alert + the `billing_export` BigQuery dataset.
    billingAccountId: "018CB8-639CF9-C243C7",
    // R8COST.1 — the alert tracks the ≈ $150/mo billed run-rate, not the retired $50 target.
    budgetUsdPerMonth: 165,
    // e2-medium (2 shared vCPU / 4 GiB) is the cheapest machine that still schedules the baseline run
    // pod. R8COST.1 — 100 → 40 GiB boot disk (16 GiB used). R8COST.3 (ADR-142) — at most one node, and
    // none while no Review has run for three hours. In-place node-pool updates only.
    runTaskCluster: {
      zonal: true,
      machineType: "e2-medium",
      diskSizeGb: 40,
      autoscale: { minNodes: 0, maxNodes: 1 },
    },
    // COST.1 (H9 ruling-(a), class A "all scale-to-zero floors") — prod's request-billed
    // services scale to ZERO: api/web/collab/export/fetcher join dev/preview in the cold
    // floor (−$48.60/mo vs the 5×min=1 warm floor). The worker stays min=1 instance-billed
    // (forbidden to zero); convert-svc keeps ONLY its min=1 SLO floor, request-billed — the
    // codified revert of the live `cpu-throttling:"false"` drift (−$42.12/mo, REQ-COST-2).
    // R8COST.1 Tier 2 (ADR-140) — convert-svc's min=1 floor → 0. Measured 2026-12-03 on three
    // min=0 clones of the prod revision (same digest/SA/1 CPU/1Gi/startup boost/gcsfuse mount):
    // cold first-request latency 1.35 / 2.44 / 2.45 s server-side (+ ~1.3 s first-PDF pdfjs
    // lazy import) — inside import_preview_p95_s ≤ 20 s and the api's 60 s client timeout,
    // whose expiry already falls back to the convert Job. Evidence:
    // docs/build/reports/2026-12-03_R8COST.1/tier2-coldprobe.md.
    cloudRun: cloudRunPosture({ max: 10, workerMax: 3, convertMin: 0, convertMax: 4 }),
    // R6INF.2 (ADR-122 / GD-REMAINING.R6): the cutover shape — `up` C, the ruled maintenance
    // window the ADR orders last. The `up` A/B window (frontend live + `egressProxyIpPin:true`
    // + size 1) completed: consumers repointed to the VIP via `rhema:proxyBaseUrl`, so this
    // drops the transitional `networkIp` pin (ephemeral NICs — the VIP, never a NIC, is the
    // stable endpoint) and grows the regional MIG to TWO instances for the HA posture
    // (GD-HA.R6). F-R6INF.1-1's guard stays: `>1` remains illegal under a pin or no frontend.
    // 2026-11-29 (ADR-138 / GD-COST-TRIM.R7 — operator, AskUserQuestion in the GCP cost-audit
    // session: "Rhema single proxy VM"): ONE proxy VM on the direct-ip frontend. The internal
    // passthrough NLB (`proxy-vip`/`proxy-be`/`proxy-fr`, ≈ $18/mo forwarding-rule minimum)
    // is removed; the template pins a reserved `proxy-ip` (auto-assigned, kept across
    // autoheal + RECREATE rolls) and prod's consumers self-wire to it (`rhema:proxyBaseUrl`
    // is no longer set in Pulumi.prod.yaml). Reverses GD-HA.R6's proxy arm / ADR-122's ×2:
    // an instance loss is now minutes of fail-closed egress outage until autoheal.
    egressProxyTargetSize: 1,
    egressProxyFrontend: "direct-ip",
    egressProxyIpPin: true,
    // R8COST.1 (ADR-140) — the worker's runtime. Cutover is two stage-fact flips, each its own
    // `up`: `"cloud-run"` → `"both"` (VM joins; soak) → `"gce"` (Cloud Run worker deleted).
    // Rollback from either is the reverse flip. 2026-12-03: `"both"` after the pr-446 soak went
    // GREEN (3/3 launches ≈2.0 s from fresh VM boots; reports/2026-12-03_R8COST.1/soak/).
    // 2026-12-04: `"gce"` after a 24 h `"both"` soak on prod — VM HEALTHY throughout, no autoheal
    // or container restart, both workers drained the shared queues with zero error lines.
    workerRuntime: "gce",
    workerVm: WORKER_VM,
  },
};

/** Map a concrete Pulumi stack name (dev | pr-<n> | prod) to its stage kind. */
export function stageKindFor(stageName: string): StageKind {
  if (stageName === "prod") return "prod";
  if (stageName === "dev") return "dev";
  if (/^pr-/.test(stageName)) return "preview";
  // Unknown personal/ephemeral stacks inherit the safest (preview) posture.
  return "preview";
}

export function stageConfigFor(stageName: string): StageConfig {
  return STAGES[stageKindFor(stageName)];
}

/**
 * R6POST.2 (REQ-POST-6; GD-PREAUTH-ACTS.R6 "authorize both") — per-STACK posture overrides for
 * the two ruled posture stages, applied in `infra/pulumi/index.ts` over `stageConfigFor(stack)`:
 *
 *  - `domains`: a domains-bearing `pr-<n>` stage fronted by real DNS (the N8/R10.keepalive
 *    collab legs — `COLLAB_WS_URL` only exists when `domains` does). The merged block drives
 *    the same machinery prod's facts drive (cert SANs, URL-map host rules, `wss://<app>/collab`,
 *    the derived origins + bucket CORS) — the facts themselves stay prod-only.
 *  - `extraRequiredSecrets`: the Stripe test-mode stage's `stripe-secret` opt-in so
 *    `requires("stripe-secret")` wires `STRIPE_SECRET_KEY_NAME` on that one stack (every other
 *    preview keeps the `stripe_unconfigured` posture — REQ-ARCH-38).
 *
 * Fail-closed: prod refuses ANY override (its facts are the only authority); unknown secret ids
 * throw at merge time so a typo can never silently no-op a gate.
 */
export interface PostureOverrides {
  readonly domains?: StageDomains;
  readonly extraRequiredSecrets?: readonly string[];
  /**
   * R8COST.1 (ADR-140) — a non-prod stack's worker runtime (`rhema:workerRuntime`), so a preview
   * can soak the VM worker without editing the shared preview fact. Refused on prod: prod's
   * runtime is the test-pinned stage fact.
   */
  readonly workerRuntime?: WorkerRuntime;
  /**
   * R8COST.3 (ADR-142) — `prod` gives a preview prod's sandbox cluster shape (`rhema:runTaskPoolShape`):
   * zone, machine, disk and autoscaling, read from `STAGES.prod` so the two cannot drift. Previews only.
   */
  readonly runTaskPoolShape?: "prod";
  /** R8COST.3 — pin a preview's control plane and nodes to one GKE version (`rhema:gkeVersion`). Previews only. */
  readonly gkeVersion?: string;
}

const WORKER_RUNTIMES: readonly WorkerRuntime[] = ["cloud-run", "both", "gce"];

export function withPostureOverrides(cfg: StageConfig, o: PostureOverrides): StageConfig {
  const extra = o.extraRequiredSecrets ?? [];
  if (
    cfg.kind === "prod" &&
    (o.domains !== undefined || extra.length > 0 || o.workerRuntime !== undefined)
  ) {
    throw new Error(
      "posture overrides are refused on prod — prod's domains + requiredSecrets + workerRuntime are stage facts only (REQ-ARCH-38)",
    );
  }
  if (o.workerRuntime !== undefined && !WORKER_RUNTIMES.includes(o.workerRuntime)) {
    throw new Error(`workerRuntime must be one of ${WORKER_RUNTIMES.join("|")}: ${JSON.stringify(o.workerRuntime)}`);
  }
  if (cfg.kind !== "preview" && (o.runTaskPoolShape !== undefined || o.gkeVersion !== undefined)) {
    throw new Error(`runTaskPoolShape and gkeVersion are preview-only overrides — refused on ${cfg.kind}`);
  }
  if (o.runTaskPoolShape !== undefined && o.runTaskPoolShape !== "prod") {
    throw new Error(`runTaskPoolShape must be "prod": ${JSON.stringify(o.runTaskPoolShape)}`);
  }
  if (o.gkeVersion !== undefined && !/^\d+\.\d+\.\d+-gke\.\d+$/.test(o.gkeVersion)) {
    throw new Error(`gkeVersion must be a full GKE version like 1.37.3-gke.1303000: ${JSON.stringify(o.gkeVersion)}`);
  }
  const unknown = extra.filter((id) => !(ALL_SECRET_IDS as readonly string[]).includes(id));
  if (unknown.length > 0) {
    throw new Error(`extraRequiredSecrets names unknown secret ids: ${unknown.join(", ")}`);
  }
  if (o.domains !== undefined) {
    for (const [k, v] of Object.entries(o.domains)) {
      if (typeof v !== "string" || !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(v)) {
        throw new Error(`postureDomains.${k} is not a hostname: ${JSON.stringify(v)}`);
      }
    }
  }
  return {
    ...cfg,
    ...(o.domains !== undefined ? { domains: o.domains } : {}),
    ...(o.workerRuntime !== undefined ? { workerRuntime: o.workerRuntime } : {}),
    ...(o.runTaskPoolShape !== undefined ? { runTaskCluster: STAGES.prod.runTaskCluster } : {}),
    ...(o.gkeVersion !== undefined ? { gkeVersion: o.gkeVersion } : {}),
    requiredSecrets: [
      ...cfg.requiredSecrets,
      ...extra.filter((id) => !cfg.requiredSecrets.includes(id)),
    ],
  };
}

/** The sandbox subnet of a stage — the one that must never reach the internet directly. */
export function sandboxSubnetOf(cfg: StageConfig): VpcSubnet | undefined {
  return cfg.vpc.subnets.find((s) => s.name === "sandbox");
}
