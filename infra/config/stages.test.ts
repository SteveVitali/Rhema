import { describe, it, expect } from "vitest";
import {
  ALL_SECRET_IDS,
  NONPROD_GENERATED_SECRET_IDS,
  PROD_DOMAINS,
  PROD_REQUIRED_SECRETS,
  STAGES,
  stageConfigFor,
  stageKindFor,
  sandboxSubnetOf,
  withPostureOverrides,
} from "./stages.js";
import { SPA_SURFACES } from "@rhema/contracts";

describe("stage kinds (§13.2)", () => {
  it("maps concrete stack names to kinds", () => {
    expect(stageKindFor("dev")).toBe("dev");
    expect(stageKindFor("prod")).toBe("prod");
    expect(stageKindFor("pr-123")).toBe("preview");
    expect(stageKindFor("someones-branch")).toBe("preview"); // safest default
  });
});

describe("sandbox subnet has no internet reachability (REQ-ARCH-2, AC3 — GCP)", () => {
  for (const stage of ["dev", "pr-7", "prod"]) {
    it(`stage ${stage}`, () => {
      const cfg = stageConfigFor(stage);
      const sandbox = sandboxSubnetOf(cfg);
      expect(sandbox).toBeDefined();
      // No 0.0.0.0/0 default route AND no Cloud NAT — the two independent ways out, both closed.
      expect(sandbox!.hasDefaultInternetRoute).toBe(false);
      expect(sandbox!.hasCloudNat).toBe(false);
      // Its only egress target is the egress-proxy firewall tag.
      expect(sandbox!.egressTargets).toEqual(["fw:egress-proxy"]);
      expect(sandbox!.cidrMask).toBe(20); // subnets sized /20
    });
  }
});

describe("sandbox node bootstrap egress is scoped, pod egress stays proxy-only (D-P0.15c-8)", () => {
  for (const stage of ["dev", "pr-7", "prod"]) {
    it(`stage ${stage}`, () => {
      const sandbox = sandboxSubnetOf(stageConfigFor(stage))!;
      // The POD guarantee is unchanged — the NetworkPolicy confines pods to the proxy (REQ-ARCH-2).
      expect(sandbox.egressTargets).toEqual(["fw:egress-proxy"]);
      // The NODE firewall additionally permits exactly the two bootstrap targets — Google APIs via the PGA
      // VIP and the GKE control plane — and nothing else. No default route / NAT (asserted above) means this
      // is still not arbitrary-internet egress.
      expect(sandbox.nodeEgressTargets).toEqual(["fw:egress-proxy", "pga:private-googleapis", "fw:gke-master"]);
      // the node egress is a strict SUPERSET of the pod egress (the pod layer only ever tightens).
      for (const t of sandbox.egressTargets) expect(sandbox.nodeEgressTargets).toContain(t);
    });
  }
});

describe("no other subnet accidentally opens the sandbox posture", () => {
  it("only the sandbox lacks both a default route and Cloud NAT", () => {
    for (const cfg of Object.values(STAGES)) {
      for (const subnet of cfg.vpc.subnets) {
        const isolated = !subnet.hasDefaultInternetRoute && !subnet.hasCloudNat;
        // The sandbox is the ONLY fully-isolated subnet; every other subnet has exactly one egress path.
        expect(isolated).toBe(subnet.name === "sandbox");
      }
    }
  });
});

describe("managed Postgres engine + preview guards (AC2 — GCP; prod→Cloud SQL amended 2026-09-17)", () => {
  it("prod runs Cloud SQL — db-g1-small (minimal prod-ready shared-core), warm, 35-day backups", () => {
    const d = STAGES.prod.database;
    expect(d.engine).toBe("cloudsql");
    expect(d.cloudSqlTier).toBe("db-g1-small");
    expect(d.paused).toBe(false); // warm — never paused
    expect(d.backupRetentionDays).toBe(35); // daily automated backups; PITR caps at 7d (Cloud SQL)
  });

  it("prod Cloud SQL is ZONAL — GD-COST-TRIM.R7 reverses GD-HA.R6's SQL arm (ADR-138)", () => {
    // History: the paid-launch HA ruling (LEDGER GD-HA.R6, 2026-10-20) took prod
    // ZONAL→REGIONAL (R6INF.1). 2026-11-29 the operator ruled HA optional for the GCP cost
    // cut ("Rhema SQL single-zone" — GD-COST-TRIM.R7, ADR-138): back to ZONAL (≈ −$25.5/mo).
    // Either direction is an in-place `settings.availabilityType` patch with one instance
    // restart — never a resource replace. Pinning the fact: flipping back to "REGIONAL" is
    // itself a posture change requiring its own ruling. Backups + PITR are unchanged.
    expect(STAGES.prod.database.cloudSqlAvailabilityType).toBe("ZONAL");
    expect(STAGES.prod.database.backupRetentionDays).toBe(35);
  });

  it("dev + preview stay on AlloyDB (dev is the already-live substrate; preview is small/paused)", () => {
    expect(STAGES.dev.database.engine).toBe("alloydb");
    expect(STAGES.dev.database.paused).toBe(false);
    const p = STAGES.preview;
    expect(p.database.engine).toBe("alloydb");
    expect(p.database.paused).toBe(true);
    expect(p.database.primaryCpuCount).toBeLessThanOrEqual(2); // smallest AlloyDB shape
    expect(p.isolatedBuckets).toBe(true);
    expect(p.maxUsdPerRun).toBe(3);
    expect(p.allowsProductionSecrets).toBe(false); // never production secrets in previews
  });

  it("the engine descriptor is internally consistent (tier + availability only on cloudsql, vCPU only on alloydb)", () => {
    for (const [name, cfg] of Object.entries(STAGES)) {
      if (cfg.database.engine === "cloudsql") {
        expect(cfg.database.cloudSqlTier, name).toMatch(/^db-/);
      } else {
        expect(cfg.database.primaryCpuCount, name).toBeGreaterThanOrEqual(1);
        // The Cloud-SQL-only availability fact must not be set on an AlloyDB stage — a
        // stranded fact would silently do nothing while looking like a posture decision.
        expect(cfg.database.cloudSqlAvailabilityType, name).toBeUndefined();
      }
    }
  });

  it("every stage versions its GCS buckets and isolates them (REQ-ARCH-28)", () => {
    for (const cfg of Object.values(STAGES)) {
      expect(cfg.gcsVersioning).toBe(true);
      expect(cfg.isolatedBuckets).toBe(true);
    }
  });
});

describe("cloudRun posture stage facts (COST.1; REQ-COST-1/2/3; H9 ruling-(a) class A)", () => {
  const ALL_SERVICES = ["export", "fetcher", "api", "web", "worker", "collab"] as const;

  it("prod: every request-billed service scales to ZERO — the authorized cold floor (−$48.60/mo)", () => {
    const s = STAGES.prod.cloudRun.services;
    for (const svc of ["export", "fetcher", "api", "web", "collab"] as const) {
      expect(s[svc].minInstances, svc).toBe(0);
      expect(s[svc].cpuBilling, svc).toBe("request");
    }
    // collab stays single-writer at every stage (§5.10 — no Redis sync tier yet).
    expect(s.collab.maxInstances).toBe(1);
    // prod's burst ceiling is 10 for the standard services.
    for (const svc of ["export", "fetcher", "api", "web"] as const) {
      expect(s[svc].maxInstances, svc).toBe(10);
    }
  });

  it("prod: the worker is min=1 INSTANCE-billed — forbidden to scale to zero (pg-boss + all crons)", () => {
    const w = STAGES.prod.cloudRun.services.worker;
    expect(w.minInstances).toBe(1);
    expect(w.cpuBilling).toBe("instance"); // cpuIdle:false — CPU outside requests
    expect(w.maxInstances).toBe(3);
    // the D-P0.15h-3 cold-import shape is pinned in the fact, not a program ternary.
    expect(w.resources).toEqual({ cpu: "1", memory: "1Gi", startupCpuBoost: true });
  });

  it("prod: convert-svc is REQUEST-billed and scales to zero (R8COST.1 Tier 2 — measured cold start fits the SLO)", () => {
    const c = STAGES.prod.cloudRun.convertSvc;
    // REQ-COST-2: the live `cpu-throttling:"false"` divergence is reverted — the fact pins
    // request billing explicitly so the `up` converges live to IaC intent.
    expect(c.cpuBilling).toBe("request");
    // R8COST.1 Tier 2 (ADR-140): the min=1 floor that existed FOR import_preview_p95_s ≤ 20 s
    // (ONB.1/ADR-044) is retired — measured cold first-request ≤ 2.5 s (+ ~1.3 s pdfjs import).
    expect(c.minInstances).toBe(0);
    expect(c.maxInstances).toBe(4);
    expect(c.resources).toEqual({ cpu: "1", memory: "1Gi", startupCpuBoost: true });
  });

  it("preview: the worker runs the D-P0.15h-3-pinned shape — the 0.5/512Mi candidate is NOT adopted (R6SOAK.1 RED)", () => {
    // REQ-ENG-7's soak on pr-206 (2026-10-22) returned RED — 6/6 cold-import iterations failed
    // on the 0.5 vCPU/512Mi request-billed candidate. R6DEP.1 reverts the preview pin to the
    // same 1 vCPU/1Gi instance-billed shape dev/prod carry: a verification preview needs a
    // worker that consumes its queues (auth.mail, sweeps). A redesigned candidate + fresh
    // green soak re-opens the question on R6INF.1's terms.
    const w = STAGES.preview.cloudRun.services.worker;
    expect(w.minInstances).toBe(1);
    expect(w.cpuBilling).toBe("instance");
    expect(w.maxInstances).toBe(1);
    expect(w.resources).toEqual({ cpu: "1", memory: "1Gi", startupCpuBoost: true });
    // dev is NOT the soak target — it keeps the D-P0.15h-3-pinned shape.
    expect(STAGES.dev.cloudRun.services.worker.resources).toEqual({
      cpu: "1",
      memory: "1Gi",
      startupCpuBoost: true,
    });
    expect(STAGES.dev.cloudRun.services.worker.cpuBilling).toBe("instance");
  });

  it("every stage: the worker can never be scaled to zero or request-billed", () => {
    // R6SOAK.1's `preview` exception (the request-billed 0.5 vCPU soak candidate) is RETIRED
    // on the RED verdict — all three stages now pin the D-P0.15h-3 instance-billed fix.
    for (const name of ["dev", "prod", "preview"] as const) {
      const w = STAGES[name].cloudRun.services.worker;
      expect(w.minInstances, name).toBeGreaterThanOrEqual(1);
      expect(w.cpuBilling, name).toBe("instance");
    }
    // the preview worker still never scales to zero — min=1 survives the candidate shape.
    expect(STAGES.preview.cloudRun.services.worker.minInstances).toBeGreaterThanOrEqual(1);
  });

  it("non-prod stages keep their cold floor + smaller ceilings (shape preserved)", () => {
    for (const stage of ["dev", "preview"] as const) {
      const s = STAGES[stage].cloudRun;
      for (const svc of ALL_SERVICES) {
        if (svc === "worker") continue;
        expect(s.services[svc].minInstances, `${stage}/${svc}`).toBe(0);
        expect(s.services[svc].cpuBilling, `${stage}/${svc}`).toBe("request");
      }
      expect(s.services.export.maxInstances).toBe(2);
      expect(s.services.worker.maxInstances).toBe(1);
      expect(s.convertSvc.minInstances).toBe(0);
      expect(s.convertSvc.maxInstances).toBe(2);
      expect(s.convertSvc.cpuBilling).toBe("request");
    }
  });

  it("posture covers exactly the six services-loop names + convert-svc", () => {
    for (const cfg of Object.values(STAGES)) {
      expect(Object.keys(cfg.cloudRun.services).sort()).toEqual([...ALL_SERVICES].sort());
      expect(cfg.cloudRun.convertSvc).toBeDefined();
    }
  });
});

describe("egress-proxy MIG + the ILB frontend (R6INF.1/R6INF.2; REQ-DEP-3; GD-HA.R6; ADR-122)", () => {
  it("prod is ONE pinned direct-ip VM — no ILB (ADR-138 / GD-COST-TRIM.R7)", () => {
    // History: GD-REMAINING.R6 approved ADR-122 and prod ran ×2 behind the ILB VIP from
    // 2026-10-24 (R6INF.2). 2026-11-29 the operator ruled the single proxy VM ("Rhema single
    // proxy VM", GD-COST-TRIM.R7): the ILB's ≈$18/mo forwarding-rule minimum goes, the MIG
    // drops to 1 and the template pins a reserved `proxy-ip` so the consumer address survives
    // autoheal + template rolls (ADR-122's own revisit trigger: "revert to size-1-with-
    // autoheal").
    expect(STAGES.prod.egressProxyFrontend).toBe("direct-ip");
    expect(STAGES.prod.egressProxyIpPin).toBe(true);
    expect(STAGES.prod.egressProxyTargetSize).toBe(1);
  });

  it("non-prod runs the final ILB posture at size 1 — self-wired to the VIP", () => {
    // Non-prod self-wires `proxyBaseUrl`, so its cutover needs no config repoint: the ILB
    // frontend + ephemeral NICs land in one `up`. GD-HA.R6's ×2 stays prod-only.
    for (const kind of ["dev", "preview"] as const) {
      expect(STAGES[kind].egressProxyFrontend, kind).toBe("ilb");
      expect(STAGES[kind].egressProxyIpPin, kind).toBe(false);
      expect(STAGES[kind].egressProxyTargetSize, kind).toBe(1);
    }
  });

  it("INVARIANT: targetSize > 1 only when frontend === 'ilb' AND ipPin === false; direct-ip ⇒ pinned ×1 (F-R6INF.1-1, ADR-138)", () => {
    // The cross-stage form of compute.ts's eval-time guard — a stage whose facts express
    // the non-converging shape (×2 while a static IP is pinned, or ×2 with no frontend)
    // fails here even before preview. This is the assertion F-R6INF.1-1 owes forever.
    for (const [name, cfg] of Object.entries(STAGES)) {
      if (cfg.egressProxyTargetSize > 1) {
        expect(cfg.egressProxyFrontend, name).toBe("ilb");
        expect(cfg.egressProxyIpPin, name).toBe(false);
      }
      // ADR-138: the direct-ip frontend is the pinned single-holder shape — consumers dial
      // the template's reserved `networkIp`, so it must be pinned (an unpinned NIC changes
      // address on every recreate) and stay at size 1 (one static IP, one holder). The pin
      // with the ILB stays legal as ADR-122's transitional A/B window.
      if (cfg.egressProxyFrontend === "direct-ip") {
        expect(cfg.egressProxyIpPin, name).toBe(true);
        expect(cfg.egressProxyTargetSize, name).toBe(1);
      }
      expect(Number.isInteger(cfg.egressProxyTargetSize), name).toBe(true);
      expect(cfg.egressProxyTargetSize, name).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("R8COST.1 cost facts (2026-12-03 audit — budget alert + run-task boot disk)", () => {
  it("prod's budget alert sits just above the billed run-rate, not the retired $50 target", () => {
    expect(STAGES.prod.budgetUsdPerMonth).toBe(165);
    // only prod carries a billing account, so only prod reads the amount
    expect(STAGES.dev.billingAccountId).toBeUndefined();
    expect(STAGES.preview.billingAccountId).toBeUndefined();
  });

  it("prod's run-task node boot disk is 40 GiB (16 GiB measured used); non-prod keeps GKE's default", () => {
    expect(STAGES.prod.runTaskCluster.diskSizeGb).toBe(40);
    // headroom floor: never below 2× the measured 16 GiB rootfs use
    expect(STAGES.prod.runTaskCluster.diskSizeGb).toBeGreaterThanOrEqual(32);
    expect(STAGES.dev.runTaskCluster.diskSizeGb).toBeUndefined();
    expect(STAGES.preview.runTaskCluster.diskSizeGb).toBeUndefined();
  });
});

describe("R8COST.3 sandbox pool on demand (ADR-142)", () => {
  it("prod's pool is zonal, e2-medium, and GKE sizes it between 0 and 1", () => {
    expect(STAGES.prod.runTaskCluster).toEqual({
      zonal: true,
      machineType: "e2-medium",
      diskSizeGb: 40,
      autoscale: { minNodes: 0, maxNodes: 1 },
    });
    // prod follows its release channel; 1.37 is a manual upgrade, never a Pulumi input
    expect(STAGES.prod.gkeVersion).toBeUndefined();
  });

  it("dev and previews keep one always-on node per zone, and only a zonal pool autoscales", () => {
    for (const kind of ["dev", "preview"] as const) {
      expect(STAGES[kind].runTaskCluster).toEqual({ zonal: false, machineType: "e2-standard-2" });
      expect(STAGES[kind].gkeVersion).toBeUndefined();
    }
    // GKE applies the limits per zone, so a regional pool's "max 1" would mean one node in each zone
    for (const cfg of Object.values(STAGES)) {
      if (cfg.runTaskCluster.autoscale) expect(cfg.runTaskCluster.zonal).toBe(true);
    }
  });

  it("a preview can take prod's whole shape and pin a GKE version", () => {
    const cfg = withPostureOverrides(STAGES.preview, {
      runTaskPoolShape: "prod",
      gkeVersion: "1.37.3-gke.1303000",
    });
    expect(cfg.runTaskCluster).toBe(STAGES.prod.runTaskCluster);
    expect(cfg.gkeVersion).toBe("1.37.3-gke.1303000");
    // nothing else of prod's comes with it
    expect(cfg.kind).toBe("preview");
    expect(cfg.maxUsdPerRun).toBe(STAGES.preview.maxUsdPerRun);
    expect(withPostureOverrides(STAGES.preview, {}).runTaskCluster).toBe(STAGES.preview.runTaskCluster);
  });

  it("prod and dev refuse both keys; a typo never silently keeps the preview shape", () => {
    for (const kind of ["prod", "dev"] as const) {
      expect(() => withPostureOverrides(STAGES[kind], { runTaskPoolShape: "prod" })).toThrow(/refused on/);
      expect(() => withPostureOverrides(STAGES[kind], { gkeVersion: "1.37.3-gke.1303000" })).toThrow(/refused on/);
    }
    expect(() =>
      withPostureOverrides(STAGES.preview, { runTaskPoolShape: "Prod" as unknown as "prod" }),
    ).toThrow(/must be "prod"/);
    for (const bad of ["1.37", "latest", "1.37.3"]) {
      expect(() => withPostureOverrides(STAGES.preview, { gkeVersion: bad })).toThrow(/full GKE version/);
    }
  });
});

describe("R8COST.1 worker runtime (ADR-140)", () => {
  it("every stage carries a runtime + the one soaked E2 VM shape (e2-micro, ADR-141)", () => {
    for (const kind of ["dev", "preview", "prod"] as const) {
      expect(["cloud-run", "both", "gce"]).toContain(STAGES[kind].workerRuntime);
      expect(STAGES[kind].workerVm).toEqual({ machineType: "e2-micro", bootDiskSizeGb: 10 });
    }
    // dev + preview stay on Cloud Run unless a preview stack opts in per stack
    expect(STAGES.dev.workerRuntime).toBe("cloud-run");
    expect(STAGES.preview.workerRuntime).toBe("cloud-run");
  });

  it("a preview may override the runtime per stack; prod refuses the override", () => {
    expect(withPostureOverrides(STAGES.preview, { workerRuntime: "gce" }).workerRuntime).toBe("gce");
    expect(withPostureOverrides(STAGES.preview, {}).workerRuntime).toBe(STAGES.preview.workerRuntime);
    expect(() => withPostureOverrides(STAGES.prod, { workerRuntime: "gce" })).toThrow(/refused on prod/);
    expect(() =>
      withPostureOverrides(STAGES.preview, { workerRuntime: "lambda" as unknown as "gce" }),
    ).toThrow(/workerRuntime must be one of/);
  });
});

describe("signup.mode stage flag (PRB.13; REQ-BETA-19 amended 2026-09-16)", () => {
  it("prod is open (PRB.15's deliberate flip); every non-prod stage stays invite — the flag fails closed", () => {
    expect(STAGES.prod.signupMode).toBe("open");
    for (const [name, cfg] of Object.entries(STAGES)) {
      if (name === "prod") continue;
      expect(cfg.signupMode, `stage ${name}`).toBe("invite");
    }
  });
});

describe("spa.surfaces stage flag — RETIRED (SPA.28; REQ-SEQ-4's removal leg)", () => {
  it("no StageConfig carries `spaSurfaces` — the flag can no longer be set, let alone consulted", () => {
    // SPA.28 — REMOVAL-DETECTING: the strangler flag is gone (all 14 flips landed, SPA.27 deleted
    // the SSR documents, the consult + override channels are removed). A stage flag that can no
    // longer change any serving behavior is dead machinery, not a safety knob — post-removal
    // rollback is revert+redeploy only (D-SPA.27-1). If `spaSurfaces` ever reappears on a stage it
    // would silently be dead config; this pin refuses that.
    for (const [name, cfg] of Object.entries(STAGES)) {
      expect(Object.prototype.hasOwnProperty.call(cfg, "spaSurfaces"), `stage ${name}`).toBe(false);
    }
    // The surface vocabulary itself survives — as the always-on fact in @rhema/contracts
    // (`SPA_SURFACES`) the journey markers + the SPA route map enumerate — never as a stage flag.
    expect(SPA_SURFACES.length).toBeGreaterThan(0);
  });

});

describe("purchase.mode stage flag (BILL.3; REQ-BILL-16)", () => {
  it("prod is open (R6LCH.1's launch flip, GD-LAUNCH-MONEY.R6); non-prod stays closed — the flag fails closed", () => {
    expect(STAGES.prod.purchaseMode).toBe("open");
    for (const [name, cfg] of Object.entries(STAGES)) {
      if (name === "prod") continue;
      expect(cfg.purchaseMode, `stage ${name}`).toBe("closed");
    }
  });
});

describe("refundWindow.mode stage flag (DEF.4; REQ-SPEC-29; ADR-071)", () => {
  it("prod is open (R6LCH.1's launch flip, GD-LAUNCH-MONEY.R6); non-prod stays test_tenants — the flag fails closed", () => {
    expect(STAGES.prod.refundWindowMode).toBe("open");
    for (const [name, cfg] of Object.entries(STAGES)) {
      if (name === "prod") continue;
      expect(cfg.refundWindowMode, `stage ${name}`).toBe("test_tenants");
    }
  });
});

describe("debit.mode stage flag (ECON.1; REQ-SPEC-32(a); ADR-031)", () => {
  it("every stage ships committed — the metered flip is the operator's, after notice + calibrated caps", () => {
    for (const [name, cfg] of Object.entries(STAGES)) {
      expect(cfg.debitMode, `stage ${name}`).toBe("committed");
    }
  });
});

describe("prod serving surface (PRB.15 — §13.1 / D-PRB.02-1 IaC leg)", () => {
  it("prod carries the real domains: rhema.tools apex + api.rhema.tools + the cookieless usercontent.rhema.tools (amended 2026-09-17)", () => {
    expect(STAGES.prod.domains).toEqual(PROD_DOMAINS);
    expect(STAGES.prod.domains!.app).toBe("rhema.tools");
    expect(STAGES.prod.domains!.api).toBe("api.rhema.tools");
    expect(STAGES.prod.domains!.userContent).toBe("usercontent.rhema.tools");
    // Amended 2026-09-17: the operator controls ONE zone (rhema.tools), so the user-content origin is a
    // SIBLING subdomain on the app's own registrable domain — the earlier separate-registrable-domain
    // isolation (rhemausercontent.com) is superseded. The origin is still a distinct host + a distinct
    // origin (different port of entry on the LB, a different backend, zero Set-Cookie), and the session
    // side of the boundary is enforced by host-only `__Host-` cookies (asserted in
    // apps/api/src/auth.test.ts): a `Domain=rhema.tools` plant from usercontent.* can neither shadow the
    // `__Host-`-named session cookie nor receive it.
    expect(STAGES.prod.domains!.userContent.endsWith(`.${STAGES.prod.domains!.app}`)).toBe(true); // same zone
    expect(STAGES.prod.domains!.userContent).not.toBe(STAGES.prod.domains!.app); // a distinct host/origin
    expect(STAGES.prod.domains!.api.endsWith(`.${STAGES.prod.domains!.app}`)).toBe(true);
  });

  it("non-prod stages carry no domains block (the placeholder `${stack}.rhema.dev` cert suffices)", () => {
    expect(STAGES.dev.domains).toBeUndefined();
    expect(STAGES.preview.domains).toBeUndefined();
  });
});

describe("stage secret requirements (PRB.15 — HUMAN-H6's seeding checklist; REQ-ARCH-30)", () => {
  it("prod requires the full production secret set (ops webhook re-added 2026-09-18 for PRB.17)", () => {
    for (const id of ALL_SECRET_IDS) {
      expect(PROD_REQUIRED_SECRETS, `missing ${id}`).toContain(id);
    }
    // The H6-named prod credentials are all present.
    for (const id of [
      "alloydb-password",
      "anthropic-api-key",
      "anthropic-admin-key",
      "resend-api-key",
      "stripe-secret",
      "stripe-webhook-secret",
      "google-oauth-client-secret",
    ]) {
      expect(STAGES.prod.requiredSecrets, `missing ${id}`).toContain(id);
    }
    // The ops-alert sink is required on prod again (PRB.17's gate answer made the webhook catcher the
    // prod alert destination — the drift/balance-divergence alert path must not be inert).
    expect(ALL_SECRET_IDS).toContain("ops-alert-webhook-url");
    expect(PROD_REQUIRED_SECRETS).toContain("ops-alert-webhook-url");
  });

  it("previews require only the non-production keys; prod is the only allowsProductionSecrets stage", () => {
    expect(STAGES.preview.requiredSecrets).not.toContain("stripe-secret");
    expect(STAGES.preview.requiredSecrets).not.toContain("resend-api-key");
    expect(STAGES.preview.allowsProductionSecrets).toBe(false);
    expect(STAGES.dev.allowsProductionSecrets).toBe(false);
    expect(STAGES.prod.allowsProductionSecrets).toBe(true);
  });

  it("OPS.1 — non-prod stages require ONLY the provider key + the IaC-generated set (REQ-ARCH-38)", () => {
    const expected = ["anthropic-api-key", ...NONPROD_GENERATED_SECRET_IDS];
    for (const stage of ["dev", "preview"] as const) {
      expect([...STAGES[stage].requiredSecrets].sort(), stage).toEqual([...expected].sort());
      // no third-party credential id is ever REQUIRED on a non-prod stack — each consumer fails
      // closed with a named reason when its secret name is unwired.
      for (const thirdParty of [
        "stripe-secret",
        "stripe-webhook-secret",
        "resend-api-key",
        "google-oauth-client-secret",
        "anthropic-admin-key",
        "ops-alert-webhook-url",
        "user-content-signing-key",
      ]) {
        expect(STAGES[stage].requiredSecrets, `${stage}/${thirdParty}`).not.toContain(thirdParty);
      }
    }
    // The generated set + the shared ALL_SECRET_IDS cover every required non-prod id — a required
    // id with no provisioned container would hang the wiring (the `system-database-url` +
    // `identity-headers-key` containers are provisioned by the program's extraIds path, asserted
    // in compute.test.ts).
    for (const id of STAGES.dev.requiredSecrets) {
      expect(
        id === "system-database-url" ||
          id === "identity-headers-key" ||
          (ALL_SECRET_IDS as readonly string[]).includes(id),
        `${id} must have a provisioned container`,
      ).toBe(true);
    }
    // Prod is untouched: system-database-url never enters prod's provisioned or required set.
    expect(ALL_SECRET_IDS).not.toContain("system-database-url");
    expect(PROD_REQUIRED_SECRETS).not.toContain("system-database-url");
    // RH-10 — the identity-header shim's key is non-prod-only the same way: a prod container
    // would imply a prod shim, and prod's provisioned/required sets stay byte-identical.
    expect(ALL_SECRET_IDS).not.toContain("identity-headers-key");
    expect(PROD_REQUIRED_SECRETS).not.toContain("identity-headers-key");
  });
});

describe("withPostureOverrides (R6POST.2; REQ-POST-6; GD-PREAUTH-ACTS.R6)", () => {
  const stageDomains = {
    app: "pr-212.34.8.177.69.sslip.io",
    api: "api.pr-212.34.8.177.69.sslip.io",
    userContent: "uc.pr-212.34.8.177.69.sslip.io",
  };

  it("a non-prod stage gains domains (the collab wire arm) + extended requiredSecrets", () => {
    const cfg = withPostureOverrides(STAGES.preview, {
      domains: stageDomains,
      extraRequiredSecrets: ["stripe-secret"],
    });
    expect(cfg.domains).toEqual(stageDomains);
    expect(cfg.requiredSecrets).toContain("stripe-secret");
    // The base facts are untouched — the override is a per-stack merge, never a stage mutation.
    expect(STAGES.preview.domains).toBeUndefined();
    expect(STAGES.preview.requiredSecrets).not.toContain("stripe-secret");
  });

  it("dedups an id the stage already requires", () => {
    const cfg = withPostureOverrides(STAGES.preview, {
      extraRequiredSecrets: ["anthropic-api-key"],
    });
    expect(cfg.requiredSecrets.filter((id) => id === "anthropic-api-key")).toHaveLength(1);
  });

  it("unknown secret ids refuse loudly — a typo can never silently no-op a mount gate", () => {
    expect(() =>
      withPostureOverrides(STAGES.preview, { extraRequiredSecrets: ["stripe-secre"] }),
    ).toThrow(/unknown secret ids/);
  });

  it("prod refuses ANY posture override — its domains/requiredSecrets are stage facts only", () => {
    expect(() => withPostureOverrides(STAGES.prod, { domains: stageDomains })).toThrow(
      /refused on prod/,
    );
    expect(() =>
      withPostureOverrides(STAGES.prod, { extraRequiredSecrets: ["stripe-secret"] }),
    ).toThrow(/refused on prod/);
    // An EMPTY override is a no-op on prod (a ruled stage config left dangling can't brick it).
    expect(withPostureOverrides(STAGES.prod, {})).toEqual(STAGES.prod);
  });

  it("domain hosts must be hostnames — junk can't reach the cert/URL-map machinery", () => {
    for (const bad of [
      { ...stageDomains, app: "https://x" },
      { ...stageDomains, api: "" },
      { ...stageDomains, userContent: 42 },
    ]) {
      // @ts-expect-error — the tests deliberately pass malformed shapes.
      expect(() => withPostureOverrides(STAGES.preview, { domains: bad })).toThrow(
        /not a hostname/,
      );
    }
  });
});
