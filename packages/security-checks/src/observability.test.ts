import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SLO_SIGNALS } from "@rhema/orchestrator";

// P1.22 W9 — the observability audit (§13.5; REQ-ARCH-34). Asserts the chain is wired end-to-end:
//   SLO registry (orchestrator) → worker `slo.probe` sweep → `[slo] violation` log lines → log-based
//   metric + per-signal alert policies (monitoring.ts) → ops webhook channel → dashboard; and that the
//   five playbooks + the REQ-ARCH-34 review rule exist verbatim.

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");

const monitoring = read("infra/pulumi/monitoring.ts");
const worker = read("apps/worker/src/main.ts");
const workerVm = read("infra/pulumi/worker-vm.ts");
const index = read("infra/pulumi/index.ts");

describe("the §13.5 SLO wiring — registry → sweep → metric → policies → channel (REQ-ARCH-34)", () => {
  it("every probed signal has a matching alert policy in infra/pulumi/monitoring.ts", () => {
    const probed = SLO_SIGNALS.filter((s) => s.probe !== undefined).map((s) => s.key);
    const alertList = monitoring.match(/export const SLO_ALERT_SIGNALS = \[([\s\S]*?)\]/)?.[1] ?? "";
    for (const key of probed) {
      expect(alertList, `monitoring.ts is missing an alert policy for ${key}`).toContain(`"${key}"`);
    }
  });

  it("the worker registers the 5-minute slo.probe sweep and logs [slo] violation lines", () => {
    expect(worker).toContain("probeSlos(systemExec, sloOptions)");
    // R6LOW.1 (N-A6 #4) — the 5-minute sweep rides a pg-boss `slo.probe` cron (queue created, consumer
    // bound, `*/5` schedule) so each tick is a visible job row — never an in-process setInterval.
    expect(worker).toContain('"slo.probe", // P1.22');
    expect(worker).toContain('boss.work("slo.probe"');
    expect(worker).toContain('boss.schedule("slo.probe", "*/5 * * * *")');
    expect(worker).not.toContain("setInterval(probeTick");
    expect(worker).toContain("[slo] violation");
    // R6LOW.1 (N-A6 #9) — an `error` reading is logged every tick, not left invisible until the review.
    expect(worker).toContain("[slo] probe-error");
    expect(worker).toContain('kind: "slo_violation"');
  });

  it("the log-based metric keys on the worker's breach lines and is labelled by signal", () => {
    // OPS.1 — metric names are stack-scoped off prod (log metrics are project-global): the
    // template is `${metricPrefix}_slo_violations` → `rhema_slo_violations` on prod exactly,
    // `rhema_<stack>_slo_violations` on dev/pr-<n>.
    expect(monitoring).toContain('_slo_violations`');
    // R8COST.1 (ADR-140) — the filter is runtime-aware: `workerLines` renders
    // `textPayload:"[slo] violation"` on Cloud Run and `jsonPayload.message:"…"` on the VM worker.
    expect(monitoring).toContain('workerLines("[slo] violation")');
    expect(workerVm).toContain('textField: "textPayload"');
    expect(workerVm).toContain('textField: "jsonPayload.message"');
    expect(monitoring).toContain('key: "signal"');
    expect(monitoring).toContain("labelExtractors");
  });

  it("the API availability SLO is a real Cloud Monitoring Slo resource at 99.9% monthly", () => {
    expect(monitoring).toContain("gcp.monitoring.Slo");
    expect(monitoring).toContain("goal: 0.999");
    expect(monitoring).toContain('calendarPeriod: "MONTH"');
    expect(monitoring).toContain("GenericService");
    expect(monitoring).toContain('serviceType: "CLOUD_RUN"');
  });

  it("the ops notification channel exists but only when the webhook secret is configured", () => {
    expect(monitoring).toContain('type: "webhook_tokenauth"');
    expect(monitoring).toContain("args.opsAlertWebhookUrl");
    expect(index).toContain('rhemaConfig.getSecret("opsAlertWebhookUrl")');
    expect(index).toContain("createMonitoring");
  });

  it("the dashboard is wired with the breach-counter, api tiles, and the SLO health scorecard", () => {
    expect(monitoring).toContain("gcp.monitoring.Dashboard");
    expect(monitoring).toContain("§13.5 SLOs");
    expect(monitoring).toContain("select_slo_health");
  });
});

describe("the ops docs — five playbooks + the REQ-ARCH-34 review rule", () => {
  const playbooks = readdirSync(join(REPO, "docs/ops/playbooks"));

  it.each([
    "provider-outage.md",
    "orphan-storm.md",
    "cost-anomaly.md",
    "boundary-violation.md",
    "egress-denied-spike.md",
  ])("%s exists and names its alert + steps", (file) => {
    const body = read(`docs/ops/playbooks/${file}`);
    expect(body).toMatch(/\*\*Alert/i);
    expect(body.length).toBeGreaterThan(500);
  });

  it("all five §13.5 playbooks are present", () => {
    expect(playbooks.sort()).toEqual(
      ["boundary-violation.md", "cost-anomaly.md", "egress-denied-spike.md", "orphan-storm.md", "provider-outage.md"].sort(),
    );
  });

  it("REQ-ARCH-34's weekly-review + breach-pauses-feature-work rule is recorded", () => {
    const review = read("docs/ops/slo-review.md");
    expect(review).toContain("REQ-ARCH-34");
    expect(review).toContain("weekly");
    expect(review).toMatch(/breach.*pauses feature work|pauses feature work.*breach/i);
    expect(review).toContain("unmeasured");
  });
});
