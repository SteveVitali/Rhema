// Monitoring (P1.22 W9; §13.5; REQ-ARCH-34) — the SLO dashboard + alert policies, as code.
//
// Wiring: the worker's `slo.probe` sweep (apps/worker/src/main.ts → @rhema/orchestrator `probeSlos`)
// measures the DB-backed §13.5 signals every 5 minutes and logs ONE structured line per breach —
// `[slo] violation {"signal":...,"value":...,"threshold":...}` — on the worker service's Cloud Run logs.
// This module turns those lines into a `logging.googleapis.com/user/rhema_slo_violations` counter
// (labelled by `signal`), raises one AlertPolicy per probed signal (a breach line IS the breach — the
// probe already applies the §13.5 thresholds, so the policy fires on count > 0), stands up the API
// availability SLO as a Cloud Run request-based `gcp.monitoring.Slo` (the `api_availability_monthly_pct`
// row is measured platform-side, not by the DB probe), and lays out the §13.5 dashboard.
//
// Notification channels (RH-27 code half, 2026-11-16): three paths to a human —
//   (a) `webhook_tokenauth` → the ops-alert sink; its URL is a SECRET (Pulumi secret config
//       `rhema:opsAlertWebhookUrl`, mirroring the worker's OPS_ALERT_WEBHOOK_URL Secret Manager
//       container). A log line in the catcher is NOT a page (docs/ops/on-call.md) — it proves the
//       sink received, nothing about a human being woken.
//   (b) `email` → the on-call address from Pulumi secret config `rhema:opsAlertEmail` (the operator
//       fills the key; no personal address is ever committed).
//   (c) GCP mobile-app push → the real page. A `mobile_app` channel CANNOT be provisioned by this
//       program: GCP's API 404s every create/get/update on that type — pairing the Google Cloud
//       Console app in the console is the only mint path, and it is the operator's act (HUMAN row
//       274). The scaffolding here binds the result: after pairing, the operator sets
//       `rhema:opsMobileChannelName` to the paired channel's `projects/<p>/notificationChannels/<id>`
//       resource name and this program attaches it to every policy on the next `up`.
// Every channel exists only when its config is set — the policies still record incidents
// unnotified on unseeded stages, which keeps `pulumi preview` clean.

import * as pulumi from "@pulumi/pulumi";
import * as gcp from "@pulumi/gcp";
import type { StageDomains, WorkerRuntime } from "../config/stages";
import { workerLogSelector } from "./worker-vm";

export interface MonitoringArgs {
  readonly stack: string;
  readonly project: pulumi.Input<string>;
  /** the api Cloud Run service name (for the availability Slo's monitored-service labels). */
  readonly apiServiceName?: pulumi.Input<string>;
  /** the worker Cloud Run service name (for the `[slo] *` log-metric filters — see below). */
  readonly workerServiceName?: pulumi.Input<string>;
  /**
   * R8COST.1 (ADR-140) — where the worker runs. `"gce"` moves the worker's log metrics, their
   * alert/dashboard resource types and the dead-worker signal onto the VM's `cos_containers`
   * stream; `"cloud-run"` and the `"both"` soak window keep everything on Cloud Run (unchanged).
   */
  readonly workerRuntime?: WorkerRuntime;
  /** the api service's region (Cloud Run serviceLabel `location`). */
  readonly region: pulumi.Input<string>;
  /** the ops webhook URL (Pulumi secret config) — the channel exists only when set. */
  readonly opsAlertWebhookUrl?: pulumi.Output<string> | string;
  /** the on-call email (Pulumi secret config `rhema:opsAlertEmail`) — the channel exists only when set. */
  readonly opsAlertEmail?: pulumi.Output<string> | string;
  /**
   * The resource name of the operator-PAIRED `mobile_app` channel (plain config
   * `rhema:opsMobileChannelName` — a resource name, not a secret). GCP's API refuses `mobile_app`
   * creates (console pairing is the only mint), so this program binds the paired channel by name
   * rather than building one. Unset ⇒ the mobile leg simply isn't attached.
   */
  readonly opsMobileChannelName?: pulumi.Input<string>;
  /**
   * The stage's public domains — uptime checks target `domains.app`/`domains.api` `/healthz`
   * (RH-22). Domain-less stages get no checks: there is no public host to probe (a `*.run.app`
   * origin would only prove Cloud Run answered, and the GFE already intercepts bare `/healthz`
   * there — VERIF.2/F-OPS.1-10).
   */
  readonly domains?: StageDomains;
  /**
   * R8COST.3 (ADR-142) — the sandbox GKE cluster's name, set only where its pool scales to zero. There a
   * Review needs GKE to add a machine first, so the autoscaler failing to get one has its own alert.
   */
  readonly autoscaledCluster?: pulumi.Input<string>;
}

/** The §13.5 signals the worker probe measures + logs as `[slo] violation` lines. One policy each. */
export const SLO_ALERT_SIGNALS = [
  "run_start_latency_p95_s",
  "run_success_rate_24h_pct",
  "gate_resume_latency_p95_s",
  "orphaned_runs",
  "mirror_errors_10m",
  "egress_denied_10m",
  "provider_429_5xx_pct_5m",
  "proxy_vs_sdk_cost_runs_over5pct_1h",
  "absorbed_adjustments_pct_24h",
  // STB.2 / D-P0.08b-3 + D-P1.22-1 — now probed off `slo_samples` (migration 0042): the SSE
  // append→flush p95 and the server-side autosave p95. Both alert at the same breach line shape.
  "event_delivery_latency_p95_s",
  "autosave_roundtrip_p95_ms",
  // RES.2 — the weekly Unverified-review rate (ADR-015's revisit trigger: > 1% of Reviews in a week).
  "unverified_review_rate_7d_pct",
  // ONB.1 — REQ-GROWTH-1's amended text-import latency: presign→preview-ready p95 ≤ 20 s, alerting
  // when the rolling 30-minute p95 exceeds 40 s (the probe's `slo_samples.import_preview_ms` window
  // IS the 30-minute duration; the breach line only exists while that window's p95 is breached).
  "import_preview_p95_s",
] as const;

export function createMonitoring(args: MonitoringArgs): {
  sloViolationsMetric: gcp.logging.Metric;
  sloWeeklyMetric: gcp.logging.Metric;
  sloWeeklyValueMetric: gcp.logging.Metric;
  lb5xxMetric: gcp.logging.Metric;
  route5xxMetric: gcp.logging.Metric;
  dashboard: gcp.monitoring.Dashboard;
  alertPolicies: gcp.monitoring.AlertPolicy[];
  apiAvailabilitySlo: gcp.monitoring.Slo;
  uptimeChecks: gcp.monitoring.UptimeCheckConfig[];
  notificationChannel?: gcp.monitoring.NotificationChannel;
  emailChannel?: gcp.monitoring.NotificationChannel;
} {
  const { stack, project, region } = args;

  // OPS.1 — log-based metric names are PROJECT-GLOBAL, not stack-scoped: prod already owns
  // `rhema_lb_5xx_requests`/`rhema_route_5xx_errors`/the `rhema_slo_*` names, so every non-prod
  // stack suffixes its own (`rhema_dev_lb_5xx_requests`, `rhema_pr_1_…`) or the create 409s —
  // surfaced live on the first dev full-stack up (OPS.1 Stage B). Prod keeps the bare names so
  // its deployed metrics/filters don't churn (a rename deletes + recreates the metric).
  const metricPrefix = stack === "prod" ? "rhema" : `rhema_${stack.replace(/-/g, "_")}`;
  const METRIC = {
    sloViolations: `${metricPrefix}_slo_violations`,
    sloWeekly: `${metricPrefix}_slo_weekly`,
    sloWeeklyValue: `${metricPrefix}_slo_weekly_value`,
    lb5xx: `${metricPrefix}_lb_5xx_requests`,
    route5xx: `${metricPrefix}_route_5xx_errors`,
  } as const;

  // Cloud Run services are Pulumi-AUTONAMED — `rhema-prod-worker` deploys as e.g.
  // `rhema-prod-worker-cbdaf0f`, and THAT full name is the `service_name` resource label on every
  // log line + run.googleapis.com metric. Any filter naming the base string silently matches
  // nothing: the violations counter, the weekly metrics, the api-availability Slo and the dashboard's
  // api tiles all read zero until the real name is threaded through (found on prod at SLO.1 close).
  const workerServiceName = args.workerServiceName ?? `rhema-${stack}-worker`;
  const apiServiceName = args.apiServiceName ?? `rhema-${stack}-api`;
  // R8COST.1 (ADR-140) — the worker's log stream follows its runtime. For `"cloud-run"`/`"both"`
  // every filter/extractor below renders byte-identical to the pre-ADR-140 strings (prod's
  // metrics must not churn until the cutover flip).
  const workerRuntime: WorkerRuntime = args.workerRuntime ?? "cloud-run";
  const workerLog = pulumi
    .all([args.project, workerServiceName])
    .apply(([p, n]) => workerLogSelector(workerRuntime, p, n, stack));
  const workerText = workerLogSelector(workerRuntime, "", "", stack).textField;
  const workerResourceType = workerLogSelector(workerRuntime, "", "", stack).resourceType;
  const workerLines = (needle: string) =>
    workerLog.apply((s) => `${s.baseFilter} AND ${s.textField}:"${needle}"`);

  // The notification channels — each exists only when its config is set (unseeded stages still get
  // the policies; they record incidents, they just don't page). Three paths to a human (RH-27):
  // the ops-webhook catcher, the on-call email, and the operator-paired GCP mobile-app channel.
  let notificationChannel: gcp.monitoring.NotificationChannel | undefined;
  if (args.opsAlertWebhookUrl) {
    notificationChannel = new gcp.monitoring.NotificationChannel(`rhema-${stack}-ops-webhook`, {
      type: "webhook_tokenauth",
      displayName: `rhema-${stack} ops alert webhook`,
      project,
      labels: { url: args.opsAlertWebhookUrl },
      enabled: true,
    });
  }
  // The email channel — `rhema:opsAlertEmail` is the operator's config act (never a committed
  // address; secret-config so the address stays encrypted in stack state).
  let emailChannel: gcp.monitoring.NotificationChannel | undefined;
  if (args.opsAlertEmail) {
    emailChannel = new gcp.monitoring.NotificationChannel(`rhema-${stack}-ops-email`, {
      type: "email",
      displayName: `rhema-${stack} ops alert email`,
      project,
      labels: { email_address: args.opsAlertEmail },
      enabled: true,
    });
  }
  // The mobile-app channel is bound by resource name only — see the file header: GCP's API cannot
  // mint `mobile_app` channels, so the operator's console pairing produces it and
  // `rhema:opsMobileChannelName` binds it here (their only remaining acts: pair + config + up).
  const channels: pulumi.Input<string>[] = [
    ...(notificationChannel ? [notificationChannel.name] : []),
    ...(emailChannel ? [emailChannel.name] : []),
    ...(args.opsMobileChannelName ? [args.opsMobileChannelName] : []),
  ];

  // The log-based counter over the worker's `[slo] violation` lines, labelled by signal.
  const sloViolationsMetric = new gcp.logging.Metric(`rhema-${stack}-slo-violations`, {
    name: METRIC.sloViolations,
    project,
    filter: workerLines("[slo] violation"),
    metricDescriptor: {
      metricKind: "DELTA",
      valueType: "INT64",
      unit: "1",
      labels: [{ key: "signal", valueType: "STRING", description: "the §13.5 signal key" }],
    },
    labelExtractors: {
      // line shape: `[slo] violation {"signal":"key",...}` — extract the signal value.
      signal: `REGEXP_EXTRACT(${workerText}, "\\"signal\\":\\"([a-z0-9_]+)\\"")`,
    },
  });

  // SLO.1 / REQ-ARCH-34 — the weekly review's log-based metrics. The `slo.review.weekly` cron logs one
  // `[slo] weekly {"signal":…,"status":…,"value":…}` line per reading; `rhema_slo_weekly` counts them by
  // signal + status (an `empty`/`unmeasured`/`error` status is VISIBLE on the tile — never silently
  // absent) and `rhema_slo_weekly_value` distributions the numeric value (a null value — an empty or
  // unmeasured reading — extracts nothing, correctly recording no point). The `[slo] weekly-summary`
  // rollup line is the one-glance row; both are what the docs/ops/slo-review.md weekly checklist reads.
  const sloWeeklyMetric = new gcp.logging.Metric(`rhema-${stack}-slo-weekly`, {
    name: METRIC.sloWeekly,
    project,
    filter: workerLines("[slo] weekly {"),
    metricDescriptor: {
      metricKind: "DELTA",
      valueType: "INT64",
      unit: "1",
      labels: [
        { key: "signal", valueType: "STRING", description: "the §13.5 signal key" },
        { key: "status", valueType: "STRING", description: "ok|breach|empty|unmeasured|error" },
      ],
    },
    labelExtractors: {
      signal: `REGEXP_EXTRACT(${workerText}, "\\"signal\\":\\"([a-z0-9_]+)\\"")`,
      status: `REGEXP_EXTRACT(${workerText}, "\\"status\\":\\"([a-z_]+)\\"")`,
    },
  });
  const sloWeeklyValueMetric = new gcp.logging.Metric(`rhema-${stack}-slo-weekly-value`, {
    name: METRIC.sloWeeklyValue,
    project,
    filter: workerLines("[slo] weekly {"),
    metricDescriptor: {
      metricKind: "DELTA",
      valueType: "DISTRIBUTION",
      unit: "1",
      labels: [{ key: "signal", valueType: "STRING", description: "the §13.5 signal key" }],
    },
    // GCP 400s a DISTRIBUTION log metric with no explicit buckets (update 127). Explicit bounds
    // cover the §13.5 scales: ms-class autosave/delivery values up to minute-class latencies.
    bucketOptions: {
      exponentialBuckets: { numFiniteBuckets: 14, growthFactor: 2, scale: 0.01 },
    },
    valueExtractor: `REGEXP_EXTRACT(${workerText}, "\\"value\\":([0-9.eE+-]+)")`,
    labelExtractors: {
      signal: `REGEXP_EXTRACT(${workerText}, "\\"signal\\":\\"([a-z0-9_]+)\\"")`,
    },
  });

  // OBS.1 — the spec'd log-based 5xx metric, over HOT.1's LB request logs: every request the external
  // HTTPS LB answered 5xx (`httpRequest.status>=500`), labelled by the backend service that served (or
  // failed to serve) it. The LB log is the outermost frame of the trace trail — it sees 5xxs the app
  // never reached (backend timeout, no healthy backend) — and `resource.labels.backend_service_name`
  // is the join key to the backend, while `trace` on the entry joins the app line.
  const lb5xxMetric = new gcp.logging.Metric(`rhema-${stack}-lb-5xx`, {
    name: METRIC.lb5xx,
    project,
    filter:
      'resource.type="http_load_balancer" AND ' +
      "httpRequest.status>=500",
    metricDescriptor: {
      metricKind: "DELTA",
      valueType: "INT64",
      unit: "1",
      labels: [
        { key: "backend_service", valueType: "STRING", description: "the LB backend service name" },
        { key: "status", valueType: "STRING", description: "the httpRequest.status the LB logged" },
      ],
    },
    labelExtractors: {
      backend_service: "EXTRACT(resource.labels.backend_service_name)",
      status: "EXTRACT(httpRequest.status)",
    },
  });

  // OBS.1 — the app-side counterpart: every unhandled/5xx route error emits ONE structured line
  // through the fixed allowlist formatter (@rhema/contracts observability):
  // {"severity":"ERROR","msg":"route_error|route_5xx|…","service":…,"route":"<hono template>",
  // "status":5xx,…}. Cloud Logging parses the JSON stdout line into jsonPayload and hoists the
  // `severity` field to entry severity, so `severity=ERROR` plus the `status>=500` + `service`/`msg`
  // presence predicates match exactly the trail an operator is meant to follow — and nothing else
  // can carry that field shape (the formatter does not accept arbitrary fields). requestId is
  // deliberately NOT a label: one label value per request would explode the metric's cardinality
  // (each distinct value is a new time series). The `route` label is the template — raw paths are
  // user-selected and never reach a log.
  const route5xxMetric = new gcp.logging.Metric(`rhema-${stack}-route-5xx`, {
    name: METRIC.route5xx,
    project,
    filter:
      'resource.type="cloud_run_revision" AND ' +
      'severity=ERROR AND ' +
      'jsonPayload.status>=500 AND ' +
      'jsonPayload.service:* AND ' +
      'jsonPayload.msg:*',
    metricDescriptor: {
      metricKind: "DELTA",
      valueType: "INT64",
      unit: "1",
      labels: [
        { key: "service", valueType: "STRING", description: "emitting service (api|web|…)" },
        { key: "route", valueType: "STRING", description: "the registered route template, never a raw path" },
        { key: "status", valueType: "STRING", description: "HTTP status emitted" },
        { key: "msg", valueType: "STRING", description: "the structured event name (route_error, route_5xx, …)" },
      ],
    },
    labelExtractors: {
      service: "EXTRACT(jsonPayload.service)",
      route: "EXTRACT(jsonPayload.route)",
      status: "EXTRACT(jsonPayload.status)",
      msg: "EXTRACT(jsonPayload.msg)",
    },
  });

  // OBS.1 — the alert keys the LB-view counter (ADR-055): the LB log is the outermost frame, so it
  // catches 5xxs the app never saw. Any 5xx is the defect signal (the request was user-visible and
  // must leave exactly one trail), so the policy fires on count > 0 over the 300s alignment window.
  // On stages without the ops webhook configured it still records incidents unnotified — the trail
  // is the deliverable; paging is H7's.
  //
  // `resource.type` here is `l7_lb_rule`, NOT the log filter's `http_load_balancer`: the metric
  // selects log entries under the LOGGING resource type, but logs-based metric TIME SERIES for an
  // external HTTPS LB land on the "Application Load Balancer Rule (Logs-based Metrics)" MONITORING
  // resource `l7_lb_rule` (GCP LB docs, monitoring-resource table). Alert/dashboard queries address
  // the time series, not the log. (Update 124 proved `http_load_balancer` is not a Monitoring
  // descriptor — the API 400'd on exactly this field.)
  const route5xxPolicy = new gcp.monitoring.AlertPolicy(`rhema-${stack}-route-5xx`, {
    displayName: `route 5xx errors — LB-observed (${stack})`,
    project,
    combiner: "OR",
    conditions: [
      {
        displayName: "LB request log 5xx",
        conditionThreshold: {
          filter:
            `metric.type="logging.googleapis.com/user/${METRIC.lb5xx}" AND ` +
            'resource.type="l7_lb_rule"',
          comparison: "COMPARISON_GT",
          thresholdValue: 0,
          duration: "0s",
          aggregations: [{ alignmentPeriod: "300s", perSeriesAligner: "ALIGN_COUNT" }],
          trigger: { count: 1 },
        },
      },
      {
        displayName: "app route 5xx structured error logged",
        conditionThreshold: {
          filter:
            `metric.type="logging.googleapis.com/user/${METRIC.route5xx}" AND ` +
            'resource.type="cloud_run_revision"',
          comparison: "COMPARISON_GT",
          thresholdValue: 0,
          duration: "0s",
          aggregations: [{ alignmentPeriod: "300s", perSeriesAligner: "ALIGN_COUNT" }],
          trigger: { count: 1 },
        },
      },
    ],
    notificationChannels: channels,
    alertStrategy: { autoClose: "1800s" },
    enabled: true,
  }, {
    // OPS.1 (live finding — the first dev full-stack up): a fresh log-metric's descriptor takes up
    // to ~10 min to be usable in alert filters. dependOn orders the policies after the metric
    // resources; on a cold stack a still-propagating descriptor can still 404 once — rerun `up`
    // converges (documented in the runbook's preview path).
    dependsOn: [lb5xxMetric, route5xxMetric],
  });

  // One alert policy per probed signal — a breach line is already thresholded by the probe; the policy
  // fires on count > 0 over the alignment window.
  const alertPolicies = SLO_ALERT_SIGNALS.map(
    (sig) =>
      new gcp.monitoring.AlertPolicy(`rhema-${stack}-slo-${sig.replace(/_/g, "-")}`, {
        displayName: `SLO breach — ${sig} (${stack})`,
        project,
        combiner: "OR",
        conditions: [
          {
            displayName: `${sig} breached (probe-logged)`,
            conditionThreshold: {
              filter:
                `metric.type="logging.googleapis.com/user/${METRIC.sloViolations}" AND ` +
                `resource.type="${workerResourceType}" AND ` +
                `metric.labels.signal="${sig}"`,
              comparison: "COMPARISON_GT",
              thresholdValue: 0,
              duration: "0s",
              aggregations: [
                { alignmentPeriod: "300s", perSeriesAligner: "ALIGN_COUNT" },
              ],
              trigger: { count: 1 },
            },
          },
        ],
        notificationChannels: channels,
        alertStrategy: { autoClose: "1800s" },
        enabled: true,
      }, {
        // Same propagation guard as route5xxPolicy — the signal filters read
        // `METRIC.sloViolations`, a fresh descriptor on cold stacks.
        dependsOn: [sloViolationsMetric],
      }),
  );

  // API availability — a Cloud Run request-based SLO on the api service (the §13.5 99.9%/month row;
  // measured platform-side, `api_availability_monthly_pct` is unmeasured at the DB layer on purpose).
  // `deleteBeforeReplace`: the serviceId is the resource's physical name — a create-replacement of a
  // renamed monitored service would collide. Deleting a monitored service cascade-deletes its SLOs,
  // so the Slo below carries `deletedWith` to be recreated in lockstep (one `up`, no orphan).
  const apiService = new gcp.monitoring.GenericService(
    `rhema-${stack}-api-svc`,
    {
      serviceId: `api-${stack}`,
      basicService: {
        serviceType: "CLOUD_RUN",
        serviceLabels: {
          service_name: apiServiceName,
          location: region,
        },
      },
    },
    { deleteBeforeReplace: true },
  );
  const apiAvailabilitySlo = new gcp.monitoring.Slo(
    `rhema-${stack}-api-availability`,
    {
      service: apiService.serviceId,
      sloId: `api-availability-${stack}`,
      displayName: "API availability 99.9% monthly (§13.5)",
      goal: 0.999,
      calendarPeriod: "MONTH",
      requestBasedSli: {
        goodTotalRatio: {
          // good: 2xx/3xx/4xx; total: all requests. 5xx burns the budget (error-budget burn >2x alerts).
          // Scoped to the api service — an unscoped filter would fold every Cloud Run service's
          // request count into the api's availability (the pre-SLO.1 filters did exactly that).
          goodServiceFilter: pulumi.interpolate`metric.type="run.googleapis.com/request_count" AND resource.type="cloud_run_revision" AND resource.labels.service_name="${apiServiceName}" AND metric.labels.response_code_class!="5xx"`,
          totalServiceFilter: pulumi.interpolate`metric.type="run.googleapis.com/request_count" AND resource.type="cloud_run_revision" AND resource.labels.service_name="${apiServiceName}"`,
        },
      },
    },
    // deletedWith pairs the replace with the monitored service's (GCP cascade-deletes SLOs with
    // their service); deleteBeforeReplace avoids an sloId collision on the replacement create.
    { deletedWith: apiService, deleteBeforeReplace: true },
  );

  // RH-20 — the §13.5 error-budget burn alert ADR-054 records as implemented ("the §13.5 rule,
  // already implemented for the availability SLO" — it wasn't; only the Slo resource existed).
  // `select_slo_burn_rate` is the Monitoring time-series selector for SLO burn rate: the condition's
  // `filter` IS the selector (SLO conditions take no metric/resource pair), the `3600s` lookback is
  // the documented burn window for a monthly budget, and threshold 2 is the spec's literal ">2×" —
  // a sustained double-rate burn over the past hour pages; isolated spikes stay under it.
  const apiBurnRatePolicy = new gcp.monitoring.AlertPolicy(
    `rhema-${stack}-api-burn-rate`,
    {
      displayName: `API availability error-budget burn > 2x (${stack})`,
      project,
      combiner: "OR",
      conditions: [
        {
          displayName: "SLO burn rate > 2x (1h lookback)",
          conditionThreshold: {
            filter: pulumi.interpolate`select_slo_burn_rate("projects/${project}/services/${apiService.serviceId}/serviceLevelObjectives/${apiAvailabilitySlo.sloId}", "3600s")`,
            comparison: "COMPARISON_GT",
            thresholdValue: 2,
            duration: "0s",
            trigger: { count: 1 },
          },
        },
      ],
      notificationChannels: channels,
      alertStrategy: { autoClose: "1800s" },
      enabled: true,
    },
    { dependsOn: [apiAvailabilitySlo] },
  );

  // RH-22 + RH-27 — uptime checks on the public edge hosts' `/healthz`. An edge that is DOWN never
  // emits a 5xx line (the LB/app trail this file's other policies read only exists while something
  // serves), so a dead edge went unnoticed until this check: the probe is platform-side, from GCP's
  // checker regions, independent of the app. Domain-less stages get no checks — there is no public
  // host to probe (see MonitoringArgs.domains).
  const uptimeTargets: ReadonlyArray<readonly [string, string]> = args.domains
    ? [
        ["app", args.domains.app],
        ["api", args.domains.api],
      ]
    : [];
  const uptimeChecks = uptimeTargets.map(
    ([key, host]) =>
      new gcp.monitoring.UptimeCheckConfig(`rhema-${stack}-uptime-${key}`, {
        displayName: `${key} /healthz (${stack})`,
        project,
        period: "60s",
        timeout: "10s",
        httpCheck: { path: "/healthz", port: 443, useSsl: true, validateSsl: true },
        monitoredResource: {
          type: "uptime_url",
          labels: { project_id: project, host },
        },
        // The healthz handler's literal `"ok":true` marks the app-owned answer — a bare 200 from a
        // fallback or parked surface still fails the check.
        contentMatchers: [{ content: '"ok":true', matcher: "CONTAINS_STRING" }],
      }),
  );

  // The uptime alert: `check_passed` carries one series per checker region; ALIGN_NEXT_OLDER keeps
  // each region's latest verdict and REDUCE_COUNT_FALSE counts the failing regions — page when 2+
  // regions fail inside the window (a single-region blip is a GCP-side transient, not a page).
  const uptimeFailPolicy =
    uptimeChecks.length > 0
      ? new gcp.monitoring.AlertPolicy(
          `rhema-${stack}-uptime-fail`,
          {
            displayName: `public edge /healthz failing (2+ regions, ${stack})`,
            project,
            combiner: "OR",
            conditions: uptimeChecks.map((chk, i) => ({
              displayName: `${uptimeTargets[i]![0]} /healthz — 2+ checker regions failing`,
              conditionThreshold: {
                filter: pulumi.interpolate`metric.type="monitoring.googleapis.com/uptime_check/check_passed" AND resource.type="uptime_url" AND metric.labels.check_id="${chk.uptimeCheckId}"`,
                comparison: "COMPARISON_GT",
                thresholdValue: 1,
                duration: "0s",
                aggregations: [
                  {
                    alignmentPeriod: "300s",
                    perSeriesAligner: "ALIGN_NEXT_OLDER",
                    crossSeriesReducer: "REDUCE_COUNT_FALSE",
                    groupByFields: ["resource.label.project_id", "resource.label.host"],
                  },
                ],
                trigger: { count: 1 },
              },
            })),
            notificationChannels: channels,
            alertStrategy: { autoClose: "1800s" },
            enabled: true,
          },
          { dependsOn: uptimeChecks },
        )
      : undefined;

  // The absence/no-data half of RH-22: a failed check fires the policy above, but a check (or a
  // service) that emits NOTHING is the silent-death class — `conditionAbsent` pages when the
  // platform stops receiving points. Two arms: (a) the uptime metric itself goes quiet (the check
  // pipeline is dead — the failure alert above cannot see that); (b) the always-on worker's
  // `billable_instance_time` goes quiet — the worker is min-instances 1 instance-billed, so a live
  // worker emits points continuously and 15 min of silence means the worker is dead.
  // R8COST.1 (ADR-140) — the VM worker's liveness counter: its hourly `[worker] billing.*` cron
  // lines (`billing.period-tick` / `billing.auto-reload`, one each per hour — observed on prod).
  const workerCronTicks =
    workerRuntime === "gce"
      ? new gcp.logging.Metric(`rhema-${stack}-worker-cron-ticks`, {
          name: `${metricPrefix}_worker_cron_ticks`,
          project,
          filter: workerLines("[worker] billing."),
          metricDescriptor: { metricKind: "DELTA", valueType: "INT64", unit: "1" },
        })
      : undefined;
  const uptimeAbsentPolicy = new gcp.monitoring.AlertPolicy(`rhema-${stack}-monitoring-absent`, {
    displayName: `monitoring silence — uptime/worker no-data (${stack})`,
    project,
    combiner: "OR",
    conditions: [
      ...uptimeChecks.map((chk, i) => ({
        displayName: `${uptimeTargets[i]![0]} uptime check emitting no data`,
        conditionAbsent: {
          filter: pulumi.interpolate`metric.type="monitoring.googleapis.com/uptime_check/check_passed" AND resource.type="uptime_url" AND metric.labels.check_id="${chk.uptimeCheckId}"`,
          duration: "900s",
          trigger: { count: 1 },
          // DELTA-kind metrics require an explicit per-series aligner on create (gcloud 400:
          // "aggregation.perSeriesAligner is required when the metric kind is DELTA") — surfaced
          // live on pr-385 update 5.
          aggregations: [{ alignmentPeriod: "300s", perSeriesAligner: "ALIGN_COUNT" }],
        },
      })),
      ...(workerRuntime === "gce"
        ? [
            // R8COST.1 (ADR-140) — a VM worker has no `billable_instance_time`. Two arms instead:
            // (a) the MIG's VM stops reporting uptime (instance gone/stopped — autoheal normally
            // replaces it inside this window); (b) the worker's hourly `[worker] billing.*` cron
            // lines go quiet for two ticks — the container is dead or pg-boss is wedged even
            // though the VM is up (the arm `billable_instance_time` could never see).
            {
              displayName: "worker VM uptime silence (dead worker VM)",
              conditionAbsent: {
                filter: `metric.type="compute.googleapis.com/instance/uptime" AND resource.type="gce_instance" AND metric.labels.instance_name=starts_with("rhema-${stack}-worker-")`,
                duration: "900s",
                trigger: { count: 1 },
                aggregations: [{ alignmentPeriod: "300s", perSeriesAligner: "ALIGN_MEAN" }],
              },
            },
            {
              displayName: "worker hourly-cron log silence (dead or wedged worker)",
              conditionAbsent: {
                filter: `metric.type="logging.googleapis.com/user/${metricPrefix}_worker_cron_ticks" AND resource.type="gce_instance"`,
                duration: "7200s",
                trigger: { count: 1 },
                aggregations: [{ alignmentPeriod: "3600s", perSeriesAligner: "ALIGN_COUNT" }],
              },
            },
          ]
        : [
            {
              displayName: "worker billable-instance silence (dead worker)",
              conditionAbsent: {
                filter: pulumi.interpolate`metric.type="run.googleapis.com/container/billable_instance_time" AND resource.type="cloud_run_revision" AND resource.labels.service_name="${workerServiceName}"`,
                duration: "900s",
                trigger: { count: 1 },
                aggregations: [{ alignmentPeriod: "300s", perSeriesAligner: "ALIGN_COUNT" }],
              },
            },
          ]),
    ],
    notificationChannels: channels,
    alertStrategy: { autoClose: "3600s" },
    enabled: true,
  }, workerCronTicks ? { dependsOn: [workerCronTicks] } : undefined);

  // R8COST.1 follow-up (ADR-140; D-R8COST.1-1) — the run-launch failure tripwire. The worker logs
  // `[worker] launch attempt N/3 failed (will retry): …` for every failed GKE Job launch
  // (apps/worker/src/main.ts), so a run whose launch exhausts its three attempts emits three lines.
  // This is the class the VM cutover could introduce and no other policy sees: a launch that never
  // happens records no `run_start_stage_ms` sample, so the latency SLO stays silent (the R8COST.1
  // pr-446 soak's first RED was exactly this: `secrets is forbidden` on every attempt). Threshold
  // > 2 lines in 10 min = at least one fully failed launch; a single transient retry stays quiet.
  // Runtime-aware through `workerLines`, so it follows the worker on Cloud Run or the VM.
  const workerLaunchFailures = new gcp.logging.Metric(`rhema-${stack}-worker-launch-failures`, {
    name: `${metricPrefix}_worker_launch_failures`,
    project,
    filter: workerLines("[worker] launch attempt"),
    metricDescriptor: { metricKind: "DELTA", valueType: "INT64", unit: "1" },
  });
  new gcp.monitoring.AlertPolicy(`rhema-${stack}-worker-launch-failures`, {
    displayName: `run launch failing — worker GKE Job launch attempts (${stack})`,
    project,
    combiner: "OR",
    conditions: [
      {
        displayName: "worker logged > 2 failed launch attempts in 10 min",
        conditionThreshold: {
          filter: `metric.type="logging.googleapis.com/user/${metricPrefix}_worker_launch_failures" AND resource.type="${workerResourceType}"`,
          comparison: "COMPARISON_GT",
          thresholdValue: 2,
          duration: "0s",
          aggregations: [
            { alignmentPeriod: "600s", perSeriesAligner: "ALIGN_SUM", crossSeriesReducer: "REDUCE_SUM" },
          ],
          trigger: { count: 1 },
        },
      },
    ],
    notificationChannels: channels,
    alertStrategy: { autoClose: "3600s" },
    enabled: true,
  }, { dependsOn: [workerLaunchFailures] });

  // R8COST.3 (ADR-142) — a start that really failed. The stranded sweep fails a run that is still
  // `provisioning` after 15 minutes and logs one `provisioning_failed` line (settled, refunded, user
  // notified). Such a run never reaches `running`, so the start-latency SLO never sees it. Slow starts
  // from an empty pool succeed inside the limit and never log this line, so they never page.
  new gcp.monitoring.AlertPolicy(`rhema-${stack}-run-start-failed`, {
    displayName: `run failed to start — no heartbeat within 15 min (${stack})`,
    project,
    combiner: "OR",
    conditions: [
      {
        displayName: "the worker failed a run stuck in provisioning",
        conditionMatchedLog: { filter: workerLines("provisioning_failed") },
      },
    ],
    documentation: {
      mimeType: "text/markdown",
      content:
        "A Review was created but its sandbox pod never reported in, so the worker failed it and refunded it. " +
        "Steps: `docs/ops/run-task-pool.md` § A Review did not start.",
    },
    notificationChannels: channels,
    alertStrategy: { notificationRateLimit: { period: "300s" }, autoClose: "3600s" },
    enabled: true,
  });

  // R8COST.3 (ADR-142) — GKE could not add the machine a waiting Review needs: a zone stockout, a quota, an
  // instance that never appeared. It pages before the 15-minute limit fails the run, and only on the
  // autoscaler's own errors: "nothing to do" decisions and slow but successful scale-ups stay silent.
  if (args.autoscaledCluster) {
    new gcp.monitoring.AlertPolicy(`rhema-${stack}-sandbox-no-machine`, {
      displayName: `sandbox pool cannot get a machine — GKE scale-up error (${stack})`,
      project,
      combiner: "OR",
      conditions: [
        {
          displayName: "cluster autoscaler reported scale.up.error.*",
          conditionMatchedLog: {
            filter: pulumi
              .output(args.autoscaledCluster)
              .apply((cluster) =>
                [
                  'resource.type="k8s_cluster"',
                  `resource.labels.cluster_name="${cluster}"`,
                  'logName:"container.googleapis.com%2Fcluster-autoscaler-visibility"',
                  'jsonPayload.resultInfo.results.errorMsg.messageId=~"^scale\\.up\\.error\\."',
                ].join(" AND "),
              ),
          },
        },
      ],
      documentation: {
        mimeType: "text/markdown",
        content:
          "GKE tried to add the sandbox node and failed, so no Review can start. " +
          "Steps: `docs/ops/run-task-pool.md` § A Review did not start.",
      },
      notificationChannels: channels,
      alertStrategy: { notificationRateLimit: { period: "3600s" }, autoClose: "3600s" },
      enabled: true,
    });
  }

  // 2026-12-04 (operator, GCP case 78354140) — the commitment-change tripwire. On 2026-11-17 an
  // automated coding agent bought a 12-month E2 committed-use discount (`rhema-e2-usc1-1yr`) under
  // the operator's gcloud login. Nothing paged, and the purchase went unnoticed for 17 days. On
  // 2026-12-04 another session turned its auto-renew on without approval. A commitment can't be
  // cancelled through the console or the API, so the only defence is noticing at once. This pages
  // on every Admin Activity audit entry for an accepted request that creates or changes a regional
  // commitment (insert, update, updateReservations, any API version). It matches the log entry
  // directly, with no metric in between, so a single purchase is enough to page. Commitments are
  // scoped to the project, not to a stack, so only prod owns this policy; preview stacks in the
  // same project would otherwise page several times for one event.
  if (stack === "prod") {
    new gcp.monitoring.AlertPolicy(`rhema-${stack}-commitment-change`, {
      displayName: "GCP committed-use commitment created or changed",
      project,
      combiner: "OR",
      conditions: [
        {
          displayName: "Admin Activity audit log: regionCommitments insert/update",
          conditionMatchedLog: {
            filter: [
              'logName:"cloudaudit.googleapis.com%2Factivity"',
              'protoPayload.serviceName="compute.googleapis.com"',
              'protoPayload.methodName=~"\\.compute\\.regionCommitments\\.(insert|update|updateReservations)$"',
              // One entry per ACCEPTED request (its long-running operation's first entry), so a
              // purchase that later fails on quota still pages, while a request GCP rejects up
              // front (no operation, e.g. a retry blocked by a pending change) stays silent.
              "operation.first=true",
            ].join(" AND "),
            labelExtractors: {
              method: "EXTRACT(protoPayload.methodName)",
              commitment: "EXTRACT(protoPayload.resourceName)",
            },
          },
        },
      ],
      documentation: {
        mimeType: "text/markdown",
        content:
          "A committed-use **commitment was created or changed** in this project. A commitment is a 1- or 3-year " +
          "spend obligation that the console and API cannot cancel. Check the audit entry's principal and user agent " +
          "immediately. If nobody intended it, open a Cloud Billing support case at once (see GCP case 78354140, " +
          "2026-12-04), and confirm that auto-renew is OFF with `gcloud compute commitments list`.",
      },
      notificationChannels: channels,
      alertStrategy: { notificationRateLimit: { period: "300s" }, autoClose: "1800s" },
      enabled: true,
    });
  }

  // The §13.5 dashboard — one widget per probe signal's breach counter + the api request latency/error
  // tiles + the availability SLO tile (select_slo_health over the Slo resource, name interpolated after
  // the Slo exists). dashboardJson is the Cloud Monitoring grid layout.
  const dashboard = new gcp.monitoring.Dashboard(`rhema-${stack}-slo-dashboard`, {
    project,
    // Built via pulumi.all + JSON.stringify (not a hand-escaped interpolate template): the provider
    // validates dashboard_json at plan time, and a serialized Output inside a raw string literal
    // produced invalid JSON live (update 75 preview: "invalid character 'l' after object key:value").
    dashboardJson: pulumi.all([apiAvailabilitySlo.name, apiServiceName]).apply(([sloName, apiName]) =>
      JSON.stringify({
        displayName: `rhema-${stack} — §13.5 SLOs`,
        gridLayout: {
          columns: "2",
          widgets: [
            {
              title: "SLO breach events by signal (probe-logged)",
              xyChart: {
                dataSets: [
                  {
                    timeSeriesQuery: {
                      timeSeriesFilter: {
                        filter:
                          `metric.type="logging.googleapis.com/user/${METRIC.sloViolations}" resource.type="${workerResourceType}"`,
                        aggregation: {
                          alignmentPeriod: "300s",
                          perSeriesAligner: "ALIGN_COUNT",
                          groupByFields: ["metric.label.signal"],
                        },
                      },
                    },
                    plotType: "STACKED_BAR",
                  },
                ],
                yAxis: { label: "breaches", scale: "LINEAR" },
              },
            },
            {
              // OBS.1 — the LB-observed 5xx count by backend service: the outermost frame of the
              // trace trail, including 5xxs the app never reached. (`l7_lb_rule` — the
              // logs-based-metrics monitoring resource; see the alert policy note.)
              title: "LB 5xx requests by backend service",
              xyChart: {
                dataSets: [
                  {
                    timeSeriesQuery: {
                      timeSeriesFilter: {
                        filter:
                          `metric.type="logging.googleapis.com/user/${METRIC.lb5xx}" resource.type="l7_lb_rule"`,
                        aggregation: {
                          alignmentPeriod: "300s",
                          perSeriesAligner: "ALIGN_COUNT",
                          groupByFields: ["metric.label.backend_service"],
                        },
                      },
                    },
                    plotType: "STACKED_BAR",
                  },
                ],
                yAxis: { label: "5xx requests", scale: "LINEAR" },
              },
            },
            {
              // OBS.1 — the app-side 5xx trail, broken down by service + route template.
              title: "route 5xx errors (structured log)",
              xyChart: {
                dataSets: [
                  {
                    timeSeriesQuery: {
                      timeSeriesFilter: {
                        filter:
                          `metric.type="logging.googleapis.com/user/${METRIC.route5xx}" resource.type="cloud_run_revision"`,
                        aggregation: {
                          alignmentPeriod: "300s",
                          perSeriesAligner: "ALIGN_COUNT",
                          groupByFields: ["metric.label.service", "metric.label.route"],
                        },
                      },
                    },
                    plotType: "STACKED_BAR",
                  },
                ],
                yAxis: { label: "5xx errors", scale: "LINEAR" },
              },
            },
            {
              title: "api request count by response class",
              xyChart: {
                dataSets: [
                  {
                    timeSeriesQuery: {
                      timeSeriesFilter: {
                        filter: `metric.type="run.googleapis.com/request_count" resource.type="cloud_run_revision" resource.labels.service_name="${apiName}"`,
                        aggregation: {
                          alignmentPeriod: "60s",
                          perSeriesAligner: "ALIGN_RATE",
                          groupByFields: ["metric.label.response_code_class"],
                        },
                      },
                    },
                    plotType: "STACKED_AREA",
                  },
                ],
                yAxis: { label: "req/s", scale: "LINEAR" },
              },
            },
            {
              title: "api request latencies (p95)",
              xyChart: {
                dataSets: [
                  {
                    timeSeriesQuery: {
                      timeSeriesFilter: {
                        filter: `metric.type="run.googleapis.com/request_latencies" resource.type="cloud_run_revision" resource.labels.service_name="${apiName}"`,
                        aggregation: {
                          alignmentPeriod: "60s",
                          perSeriesAligner: "ALIGN_PERCENTILE_95",
                        },
                      },
                    },
                    plotType: "LINE",
                  },
                ],
                yAxis: { label: "ms", scale: "LINEAR" },
              },
            },
            {
              title: "API availability SLO health (99.9% monthly)",
              scorecard: {
                timeSeriesQuery: {
                  timeSeriesFilter: { filter: `select_slo_health("${sloName}")` },
                },
              },
            },
            {
              // SLO.1 / REQ-ARCH-34 — the weekly-review tile: every `[slo] weekly` reading's status,
              // grouped. An `empty`/`unmeasured`/`error` bar is an honest "not measured" flag; a
              // `breach` bar is the budget-breach the ops runbook's weekly checklist acts on.
              title: "weekly SLO review — readings by status",
              xyChart: {
                dataSets: [
                  {
                    timeSeriesQuery: {
                      timeSeriesFilter: {
                        filter:
                          `metric.type="logging.googleapis.com/user/${METRIC.sloWeekly}" resource.type="${workerResourceType}"`,
                        aggregation: {
                          alignmentPeriod: "86400s",
                          perSeriesAligner: "ALIGN_COUNT",
                          groupByFields: ["metric.label.status"],
                        },
                      },
                    },
                    plotType: "STACKED_BAR",
                  },
                ],
                yAxis: { label: "readings", scale: "LINEAR" },
              },
            },
            {
              // SLO.1 — the weekly readout's measured values per signal (one point per signal per
              // week; mean over a 7-day alignment collapses the single weekly sample to itself).
              title: "weekly SLO review — measured value by signal",
              xyChart: {
                dataSets: [
                  {
                    timeSeriesQuery: {
                      timeSeriesFilter: {
                        filter:
                          `metric.type="logging.googleapis.com/user/${METRIC.sloWeeklyValue}" resource.type="${workerResourceType}"`,
                        aggregation: {
                          alignmentPeriod: "604800s",
                          perSeriesAligner: "ALIGN_MEAN",
                          groupByFields: ["metric.label.signal"],
                        },
                      },
                    },
                    plotType: "LINE",
                  },
                ],
                yAxis: { label: "value", scale: "LINEAR" },
              },
            },
          ],
        },
      }),
    ),
  });

  return {
    sloViolationsMetric,
    sloWeeklyMetric,
    sloWeeklyValueMetric,
    lb5xxMetric,
    route5xxMetric,
    dashboard,
    alertPolicies: [
      ...alertPolicies,
      route5xxPolicy,
      apiBurnRatePolicy,
      ...(uptimeFailPolicy ? [uptimeFailPolicy] : []),
      uptimeAbsentPolicy,
    ],
    apiAvailabilitySlo,
    uptimeChecks,
    ...(notificationChannel ? { notificationChannel } : {}),
    ...(emailChannel ? { emailChannel } : {}),
  };
}
