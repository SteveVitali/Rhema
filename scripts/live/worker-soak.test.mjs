// R6SOAK.1 (REQ-ENG-7; D-COST.1-3 (a)) — the soak driver's deterministic contract. Every leg must
// fail if the corresponding check is removed: the pr-<n> guard (the soak can ONLY aim at an owned
// preview), the pre-registered iteration bound, the failure-mode classification (launch budget +
// timeout/retry log markers), and the end-to-end loop over injected seams — N send/cancel pairs,
// a fresh revision per iteration, green only when every launch lands inside the budget.

import { describe, it, expect } from "vitest";
import {
  parseArgs,
  classifyIteration,
  verdictFor,
  fixtureIds,
  soak,
  LAUNCH_BUDGET_MS,
  RUN_START_QUEUE,
  RUN_CANCEL_QUEUE,
  workerLogFilter,
  logLines,
  workerMigName,
  firstMarkerAt,
  GCE_READY_MARKER,
} from "./worker-soak.mjs";

const ARGS = ["--stack", "pr-7", "--iterations", "3"];

describe("parseArgs — the soak can only aim at an owned pr-<n> preview", () => {
  it("refuses every non-pr-<digits> stack before any exec", () => {
    for (const bad of ["prod", "dev", "staging", "pr-x", "pr-", "pr1", "PR-7"]) {
      expect(() => parseArgs(["--stack", bad]), bad).toThrow(/refused|must be an owned/);
    }
    expect(() => parseArgs(["--iterations", "3"])).toThrow(); // stack required
  });
  it("bounds --iterations (1..20) and defaults to the pre-registered shape", () => {
    expect(() => parseArgs(["--stack", "pr-7", "--iterations", "0"])).toThrow();
    expect(() => parseArgs(["--stack", "pr-7", "--iterations", "21"])).toThrow();
    const a = parseArgs(["--stack", "pr-7"]);
    expect(a.iterations).toBe(6);
    expect(a.from).toBe(1);
    expect(a.launchBudgetMs).toBe(LAUNCH_BUDGET_MS);
    expect(a.project).toBe("rhema-507501");
  });
  it("bounds --from to 1..iterations (the resume flag for a driver-side crash)", () => {
    expect(parseArgs(["--stack", "pr-7", "--iterations", "6", "--from", "6"]).from).toBe(6);
    expect(() => parseArgs(["--stack", "pr-7", "--iterations", "6", "--from", "0"])).toThrow();
    expect(() => parseArgs(["--stack", "pr-7", "--iterations", "6", "--from", "7"])).toThrow();
  });
});

describe("classifyIteration — the D-P0.15h-3 failure-mode signature", () => {
  const budget = LAUNCH_BUDGET_MS;
  it("a launch inside the budget with no retry markers is clean", () => {
    expect(
      classifyIteration({ jobLaunchMs: 12_000, logMarkers: ["[worker] building GKE launcher…"] }, budget),
    ).toBe("clean");
  });
  it("a launch over the ensureLauncher budget is degraded — the throttle survived", () => {
    expect(classifyIteration({ jobLaunchMs: budget + 1, logMarkers: [] }, budget)).toBe("degraded");
  });
  it("a launch that needed the timeout/retry machinery is degraded even if it landed", () => {
    expect(
      classifyIteration({ jobLaunchMs: 5_000, logMarkers: ["launch attempt 1/3 failed after 60000ms"] }, budget),
    ).toBe("degraded");
    expect(
      classifyIteration({ jobLaunchMs: 5_000, logMarkers: ["timeout after 60000ms: GKE launcher build"] }, budget),
    ).toBe("degraded");
  });
  it("a launch that never landed inside the watch window is failed", () => {
    expect(classifyIteration({ jobLaunchMs: null, logMarkers: [] }, budget)).toBe("failed");
  });
});

describe("verdictFor — green only when every iteration is clean", () => {
  it("six clean launches → green", () => {
    const recs = Array.from({ length: 6 }, () => ({ jobLaunchMs: 10_000, logMarkers: [] }));
    expect(verdictFor(recs).verdict).toBe("green");
  });
  it("one degraded launch → red (the floor stays)", () => {
    const recs = Array.from({ length: 6 }, () => ({ jobLaunchMs: 10_000, logMarkers: [] }));
    recs[3] = { jobLaunchMs: LAUNCH_BUDGET_MS + 1, logMarkers: [] };
    expect(verdictFor(recs).verdict).toBe("red");
    expect(verdictFor(recs).classes).toEqual(["clean", "clean", "clean", "degraded", "clean", "clean"]);
  });
  it("one failed launch → red", () => {
    const recs = [{ jobLaunchMs: null, logMarkers: [] }];
    expect(verdictFor(recs).verdict).toBe("red");
  });
  it("zero recorded iterations → red (fail-closed — nothing attested)", () => {
    expect(verdictFor([]).verdict).toBe("red");
  });
});

describe("fixtureIds — deterministic and stack-scoped", () => {
  it("produces greppable ids per iteration", () => {
    const ids = fixtureIds({ fixturePrefix: "r6soak", stack: "pr-7" }, 2);
    expect(ids.runId).toBe("run_r6soak_pr-7_2");
    expect(ids.workspaceId).toBe("ws_r6soak");
  });
});

// ---- the end-to-end loop over injected seams: N revision bumps + N run.start + N run.cancel ----

function fakeInfra({ launchMs = 8_000, neverLaunch = false } = {}) {
  let rev = 0;
  const gcloudCalls = [];
  const samples = new Map(); // runId -> slo_samples rows
  const runs = new Map(); // runId -> state
  const gcloud = (argv) => {
    gcloudCalls.push(argv.join(" "));
    if (argv[1] === "services" && argv[2] === "update") { rev += 1; return { status: 0, stdout: "" }; }
    if (argv[1] === "services" && argv[2] === "list") {
      return { status: 0, stdout: JSON.stringify([{ metadata: { name: "rhema-pr-7-worker-abc123" } }]) };
    }
    if (argv[1] === "services" && argv[2] === "describe") {
      const name = `rhema-pr-7-worker-${String(rev).padStart(5, "0")}-x`;
      return {
        status: 0,
        stdout: JSON.stringify({
          status: { latestReadyRevisionName: name, traffic: [{ percent: 100, revisionName: name }] },
          spec: { template: { spec: { containers: [{ resources: { limits: { cpu: "500m", memory: "512Mi" } } }] } } },
        }),
      };
    }
    if (argv[0] === "logging") return { status: 0, stdout: JSON.stringify([{ textPayload: "[worker] building GKE launcher (lazy)…" }]) };
    return { status: 0, stdout: "" };
  };
  const sends = [];
  const boss = {
    send: async (queue, payload, opts) => {
      sends.push({ queue, payload, opts });
      if (queue === RUN_START_QUEUE && !neverLaunch) {
        runs.set(payload.runId, "provisioning");
        samples.set(payload.runId, [
          { detail: "admit_mint", value_ms: 120 },
          { detail: "job_launch", value_ms: launchMs },
        ]);
      }
      return "job-id";
    },
  };
  const db = {
    query: async (sql, params = []) => {
      if (sql.includes("insert into runs")) { runs.set(params[0], "queued"); return { rows: [] }; }
      if (sql.includes("from runs where id")) {
        const state = runs.get(params[0]);
        return { rows: state ? [{ state, state_since_ms: 0 }] : [] };
      }
      if (sql.includes("from slo_samples")) return { rows: samples.get(params[0]) ?? [] };
      return { rows: [] }; // fixture inserts + cleanup deletes
    },
  };
  return { gcloud, gcloudCalls, boss, sends, db };
}

const baseArgs = {
  stack: "pr-7", iterations: 3, project: "rhema-507501", region: "us-central1",
  launchBudgetMs: LAUNCH_BUDGET_MS, watchTimeoutMs: 1, revisionWaitMs: 60_000,
  fixturePrefix: "r6soak",
};
const io0 = { log: () => {}, sleep: () => Promise.resolve() };

describe("soak — the N-iteration loop over injected seams", () => {
  it("runs exactly N send/cancel pairs, one fresh revision per iteration, green when all land", async () => {
    process.env.RHEMA_SOAK_DATABASE_URL = "postgresql://x";
    const infra = fakeInfra();
    const res = await soak({ ...baseArgs }, { ...io0, ...infra });
    expect(res.verdict).toBe("green");
    expect(res.records).toHaveLength(3);
    // N revision bumps — a distinct cold instance each time — and N start + N cancel sends
    expect(infra.gcloudCalls.filter((c) => c.includes("services update")).length).toBe(3);
    const starts = infra.sends.filter((s) => s.queue === RUN_START_QUEUE);
    const cancels = infra.sends.filter((s) => s.queue === RUN_CANCEL_QUEUE);
    expect(starts).toHaveLength(3);
    expect(cancels).toHaveLength(3);
    // the api's real send shape: {runId, workspaceId} singleton-keyed on the runId
    expect(starts[0].payload).toEqual({ runId: "run_r6soak_pr-7_1", workspaceId: "ws_r6soak" });
    expect(starts[0].opts.singletonKey).toBe("run_r6soak_pr-7_1");
    expect(new Set(res.records.map((r) => r.revision)).size).toBe(3);
    expect(res.records.every((r) => r.classification === "clean")).toBe(true);
    delete process.env.RHEMA_SOAK_DATABASE_URL;
  });

  it("a launch that never lands inside the watch window is recorded failed → red", async () => {
    process.env.RHEMA_SOAK_DATABASE_URL = "postgresql://x";
    const infra = fakeInfra({ neverLaunch: true });
    const res = await soak({ ...baseArgs, iterations: 2 }, { ...io0, ...infra });
    expect(res.verdict).toBe("red");
    expect(res.records.map((r) => r.classification)).toEqual(["failed", "failed"]);
    delete process.env.RHEMA_SOAK_DATABASE_URL;
  });

  it("refuses to run without the tunnel DSN", async () => {
    delete process.env.RHEMA_SOAK_DATABASE_URL;
    await expect(soak({ ...baseArgs, iterations: 1 }, { ...io0, ...fakeInfra() })).rejects.toThrow(/RHEMA_SOAK_DATABASE_URL/);
  });
});

describe("R8COST.1 — --runtime gce aims the soak at the VM worker (ADR-140)", () => {
  it("defaults to cloud-run and refuses an unknown runtime", () => {
    expect(parseArgs(ARGS).runtime).toBe("cloud-run");
    expect(parseArgs([...ARGS, "--runtime", "gce"]).runtime).toBe("gce");
    expect(() => parseArgs([...ARGS, "--runtime", "lambda"])).toThrow(/--runtime must be one of/);
  });

  it("pins the gce log filter to the stack-scoped container name and the soak's own instance id", () => {
    const args = parseArgs([...ARGS, "--runtime", "gce"]);
    const f = workerLogFilter(args, { instanceId: "123" }, "2026-12-03T00:00:00Z");
    expect(f).toContain('resource.labels.instance_id="123"');
    expect(f).toContain('logName="projects/rhema-507501/logs/cos_containers"');
    expect(f).toContain('jsonPayload."cos.googleapis.com/container_name"="rhema-pr-7-worker"');
    // the Cloud Run arm is the pre-R8COST.1 filter, unchanged
    expect(workerLogFilter(parseArgs(ARGS), "rhema-pr-7-worker-abc", "T")).toBe(
      'resource.type="cloud_run_revision" AND resource.labels.service_name="rhema-pr-7-worker-abc" AND timestamp>="T"',
    );
  });

  it("reads the text from the right field per runtime, trimming COS's trailing newline", () => {
    const entries = [{ jsonPayload: { message: "a\n" } }, { textPayload: "b" }, {}];
    expect(logLines(entries, "gce")).toEqual(["a"]);
    expect(logLines(entries, "cloud-run")).toEqual(["b"]);
  });

  it("resolves exactly one stack-owned MIG — never another stack's, never an ambiguous pair", () => {
    const one = JSON.stringify([{ name: "rhema-pr-7-worker-mig-c146bb1" }, { name: "rhema-pr-77-worker-mig-aa" }, { name: "rhema-prod-worker-mig-1" }]);
    expect(workerMigName(one, "pr-7")).toBe("rhema-pr-7-worker-mig-c146bb1");
    const two = JSON.stringify([{ name: "rhema-pr-7-worker-mig-a1" }, { name: "rhema-pr-7-worker-mig-b2" }]);
    expect(workerMigName(two, "pr-7")).toBeNull();
    expect(workerMigName("not json", "pr-7")).toBeNull();
  });

  it("--cold-boot defaults to reset, refuses an unknown mode, and recreate/none need the VM runtime", () => {
    expect(parseArgs(ARGS).coldBoot).toBe("reset");
    expect(parseArgs([...ARGS, "--runtime", "gce", "--cold-boot", "recreate"]).coldBoot).toBe("recreate");
    expect(() => parseArgs([...ARGS, "--runtime", "gce", "--cold-boot", "warm"])).toThrow(/--cold-boot must be one of/);
    expect(() => parseArgs([...ARGS, "--cold-boot", "recreate"])).toThrow(/needs --runtime gce/);
  });

  it("reads the ready time from the marker's own entry — earliest wins, absent is null", () => {
    const line = (timestamp, message) => ({ timestamp, jsonPayload: { message } });
    const entries = [
      line("2026-12-30T00:02:00Z", `${GCE_READY_MARKER}; creating queues\n`),
      line("2026-12-30T00:01:00Z", `${GCE_READY_MARKER}; creating queues\n`),
      line("2026-12-30T00:00:00Z", "[worker] startup: health server listening"),
    ];
    expect(firstMarkerAt(entries, "gce", GCE_READY_MARKER)).toBe("2026-12-30T00:01:00Z");
    expect(firstMarkerAt(entries.slice(2), "gce", GCE_READY_MARKER)).toBeNull();
  });

  it("recreate: ready means a ready line logged AFTER the command, on the re-resolved instance", async () => {
    process.env.RHEMA_SOAK_DATABASE_URL = "postgres://x";
    const calls = [];
    let polls = 0;
    const reply = (v) => ({ status: 0, stdout: JSON.stringify(v) });
    const g = (a) => {
      calls.push(a.join(" "));
      if (a.includes("recreate-instances")) return reply([]);
      // mid-replacement the MIG lists no instance: the driver must keep waiting, not fail
      if (a.includes("list-instances")) return reply(++polls > 1 ? [{ instance: "zones/z/instances/rhema-pr-7-worker-aa" }] : []);
      if (a[0] === "compute" && a.includes("list")) return reply([{ name: "rhema-pr-7-worker-mig-a1" }]);
      if (a.includes("describe")) return reply({ id: "2", machineType: "x/e2-small", status: "RUNNING" });
      if (a[0] === "logging") {
        return reply([{ timestamp: new Date(Date.now() + 40_000).toISOString(), jsonPayload: { message: GCE_READY_MARKER } }]);
      }
      throw new Error(`unexpected gcloud ${a.join(" ")}`);
    };
    const res = await soak(
      { ...parseArgs(["--stack", "pr-7", "--iterations", "1", "--runtime", "gce", "--cold-boot", "recreate"]) },
      {
        ...io0,
        ...fakeInfra(),
        gcloud: g,
        workerTarget: { mig: "rhema-pr-7-worker-mig-a1", instance: "rhema-pr-7-worker-aa", zone: "us-central1-a", instanceId: "1" },
      },
    );
    delete process.env.RHEMA_SOAK_DATABASE_URL;
    expect(res.verdict).toBe("green");
    expect(res.records[0].machineType).toBe("e2-small");
    expect(res.records[0].bootMs).toBeGreaterThan(30_000);
    expect(polls).toBe(2);
    const logReads = calls.filter((c) => c.startsWith("logging"));
    expect(logReads.length).toBeGreaterThan(0);
    // the filter's time floor is the recreate command, so the old process's ready line can't match
    expect(logReads.every((c) => c.includes('instance_id="2"') && c.includes("timestamp>="))).toBe(true);
  });
});
