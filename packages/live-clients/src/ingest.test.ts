import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SqlClient } from "@rhema/orchestrator";
import { createOrchestratorTestDb, type OrchestratorTestDb } from "@rhema/orchestrator/testing";
import {
  createGcsV4SignedUrlProvider,
  createFetcherServicePort,
  createConvertJobPreview,
  createConvertServicePreview,
  createImportPreviewTracker,
  IMPORT_PREVIEW_STAMP_TTL_MS,
  type ConvertJobArgs,
  type RestFetchLike,
  type GcsObjectsLike,
  type GcsSignedUrlStorageLike,
} from "./ingest.js";
import type { ConversionResult } from "@rhema/contracts";

// PRB.20 (D-PRB.02-1) — the live ingestion bindings, deterministic:
//  - the v4 presigner binds a content-length-range extension header and the workspace-scoped key,
//  - the convert-Job binding posts jobs:run with mounted-path container args, polls the Execution
//    (a Job-child resource the job-scoped IAM grant covers), and reads the converted/<ws>/<id>.json
//    object back — with an idempotent read-back-first path.

const RESULT: ConversionResult = {
  sourceFormat: "md",
  markdown: "# hi",
  counts: { words: 1, footnotes: 0, citationSpans: 0, tables: 0, figures: 0 },
  warnings: [],
  unconverted: [],
  quality: "clean",
  qualityNotes: [],
};

function fakeObjects(seed: Record<string, string> = {}): GcsObjectsLike & { written: string[] } {
  const written: string[] = [];
  return {
    written,
    file: (name: string) => ({
      download: async (): Promise<readonly [Uint8Array]> => {
        if (!(name in seed)) {
          const e = new Error("No such object") as Error & { code: number };
          e.code = 404;
          throw e;
        }
        return [new TextEncoder().encode(seed[name]!)] as const;
      },
    }),
  };
}

function fakeFetch(
  handler: (url: string, init: { method?: string; body?: string }) => { status: number; body: unknown },
): RestFetchLike & { calls: { url: string; method?: string; body?: string }[] } {
  const calls: { url: string; method?: string; body?: string }[] = [];
  const f = (async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url, method: init?.method, body: init?.body });
    const r = handler(url, init ?? {});
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
      text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)),
    };
  }) as RestFetchLike & { calls: typeof calls };
  f.calls = calls;
  return f;
}

const JOB = "projects/rhema/locations/us-central1/jobs/rhema-dev-convert";
const KEY = "quarantine/ws1/u1";

function baseArgs(over: Partial<ConvertJobArgs>): ConvertJobArgs {
  return {
    job: JOB,
    bucket: "rhema-dev-user-content",
    objects: fakeObjects(),
    tokenFor: async () => "tok",
    sleep: async () => undefined,
    ...over,
  };
}

describe("createGcsV4SignedUrlProvider", () => {
  it("signs a v4 PUT with the content-length-range bound into the signature + required headers", async () => {
    let seen: { key: string; cfg: Record<string, unknown> } | null = null;
    const storage: GcsSignedUrlStorageLike = {
      bucket: (name) => ({
        file: (key) => ({
          getSignedUrl: async (cfg) => {
            seen = { key, cfg: cfg as Record<string, unknown> };
            return [`https://storage.googleapis.com/${name}/${key}?X-Goog-Signature=abc`];
          },
        }),
      }),
    };
    const provider = createGcsV4SignedUrlProvider(storage, () => 1_000);
    const out = await provider.signedPut({ bucket: "b", key: KEY, maxBytes: 42, expiresSeconds: 300 });
    expect(seen!.key).toBe(KEY);
    expect(seen!.cfg).toMatchObject({
      version: "v4",
      action: "write",
      expires: 1_000 + 300_000,
      extensionHeaders: { "x-goog-content-length-range": "0,42" },
    });
    expect(out.url).toContain("X-Goog-Signature");
    // the client MUST echo the signed range header — the api hands it to the browser verbatim.
    expect(out.requiredHeaders).toEqual({ "x-goog-content-length-range": "0,42" });
  });
});

describe("createConvertJobPreview", () => {
  const EXEC = `${JOB}/executions/ex1`;

  it("runs the job with mounted-path container args, polls the Execution, and reads the converted object", async () => {
    const seed: Record<string, string> = {};
    const objects = fakeObjects(seed);
    let polled = 0;
    const f = fakeFetch((url) => {
      if (url.endsWith(":run")) {
        // jobs:run returns an Operation whose metadata.name is the EXECUTION resource (child of the
        // job — covered by the Job-scoped IAM grant; the operations/ resource is not).
        return { status: 200, body: { name: "projects/rhema/locations/us-central1/operations/op1", metadata: { name: EXEC } } };
      }
      // poll: first in-flight — the Completed condition exists from creation with status "Unknown"
      // ("Waiting for execution to start"); only True/False is terminal (surfaced live 2026-09-22).
      polled += 1;
      if (polled === 1) {
        return {
          status: 200,
          body: { name: EXEC, conditions: [{ type: "Completed", status: "Unknown", message: "Waiting for execution to start." }] },
        };
      }
      seed["converted/ws1/u1.json"] = JSON.stringify(RESULT);
      return { status: 200, body: { name: EXEC, completionTime: "t", succeededCount: 1, conditions: [{ type: "Completed", status: "True" }] } };
    });
    const conv = createConvertJobPreview(baseArgs({ objects, fetchImpl: f, mountPath: "/usercontent" }));
    const result = await conv.preview(KEY);
    expect(result).toEqual(RESULT);

    const run = f.calls.find((c) => c.url.endsWith(":run"))!;
    expect(run.method).toBe("POST");
    expect(JSON.parse(run.body!)).toEqual({
      overrides: {
        taskCount: 1,
        containerOverrides: [
          { args: [`/usercontent/${KEY}`, "/usercontent/converted/ws1/u1.json"] },
        ],
      },
    });
    // the execution polls carry the bearer token — never to GCS, only to run.googleapis.com.
    expect(f.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("read-back-first: an existing converted object skips the Job run entirely", async () => {
    const objects = fakeObjects({ "converted/ws1/u1.json": JSON.stringify(RESULT) });
    const f = fakeFetch(() => ({ status: 500, body: {} }));
    const conv = createConvertJobPreview(baseArgs({ objects, fetchImpl: f }));
    expect(await conv.preview(KEY)).toEqual(RESULT);
    expect(f.calls).toHaveLength(0); // no run call at all
  });

  it("rejects a malformed quarantine key before touching the job", async () => {
    const f = fakeFetch(() => ({ status: 500, body: {} }));
    const conv = createConvertJobPreview(baseArgs({ fetchImpl: f }));
    await expect(conv.preview("converted/ws1/x")).rejects.toThrow("invalid_quarantine_key");
    await expect(conv.preview("quarantine/../x")).rejects.toThrow("invalid_quarantine_key");
    expect(f.calls).toHaveLength(0);
  });

  it("surfaces a failed execution", async () => {
    const f = fakeFetch((url) =>
      url.endsWith(":run")
        ? { status: 200, body: { name: "op2", metadata: { name: EXEC } } }
        : {
            status: 200,
            body: {
              name: EXEC,
              failedCount: 1,
              conditions: [{ type: "Completed", status: "False", reason: "task_failed", message: "task failed" }],
            },
          },
    );
    const conv = createConvertJobPreview(baseArgs({ fetchImpl: f }));
    await expect(conv.preview(KEY)).rejects.toThrow("convert job failed: task failed");
  });

  it("times out when the execution never completes", async () => {
    const f = fakeFetch((url) =>
      url.endsWith(":run")
        ? { status: 200, body: { name: "op3", metadata: { name: EXEC } } }
        : { status: 200, body: { name: EXEC, conditions: [] } },
    );
    const conv = createConvertJobPreview(
      baseArgs({
        fetchImpl: f,
        timeoutMs: 1,
        // real 2ms sleep — guarantees the deadline check trips on the second iteration.
        sleep: () => new Promise((r) => setTimeout(r, 2)),
      }),
    );
    await expect(conv.preview(KEY)).rejects.toThrow("convert job timed out");
  });

  it("fails loud when the job completes but no converted object appears", async () => {
    const f = fakeFetch((url) =>
      url.endsWith(":run")
        ? { status: 200, body: { name: "op4", metadata: { name: EXEC } } }
        : { status: 200, body: { name: EXEC, completionTime: "t", conditions: [{ type: "Completed", status: "True" }] } },
    );
    const conv = createConvertJobPreview(baseArgs({ fetchImpl: f }));
    await expect(conv.preview(KEY)).rejects.toThrow("convert_output_missing");
  });

  // ---- PRB.21 — bounded wait + the in-flight marker (join-or-launch) ----

  /** A marker-capable object store: save honors ifGenerationMatch:0 (412 on existing), delete drops. */
  function markerObjects(seed: Record<string, string> = {}): GcsObjectsLike & { store: Record<string, string> } {
    const store = { ...seed };
    return {
      store,
      file: (name: string) => ({
        download: async (): Promise<readonly [Uint8Array]> => {
          if (!(name in store)) {
            const e = new Error("No such object") as Error & { code: number };
            e.code = 404;
            throw e;
          }
          return [new TextEncoder().encode(store[name]!)] as const;
        },
        save: async (data: string | Uint8Array, opts?: { preconditionOpts?: { ifGenerationMatch?: number } }) => {
          if (opts?.preconditionOpts?.ifGenerationMatch === 0 && name in store) {
            const e = new Error("Precondition Failed") as Error & { code: number };
            e.code = 412;
            throw e;
          }
          store[name] = typeof data === "string" ? data : new TextDecoder().decode(data);
        },
        delete: async () => {
          delete store[name];
        },
      }),
    };
  }

  it("a bounded wait returns null (pending) while the execution still runs — one launch only", async () => {
    const objects = markerObjects();
    const f = fakeFetch((url) =>
      url.endsWith(":run")
        ? { status: 200, body: { name: "op5", metadata: { name: EXEC } } }
        : { status: 200, body: { name: EXEC, conditions: [{ type: "Completed", status: "Unknown" }] } },
    );
    const conv = createConvertJobPreview(
      baseArgs({ objects, fetchImpl: f, sleep: () => new Promise((r) => setTimeout(r, 2)) }),
    );
    // waitMs = 0 ⇒ the first poll-loop iteration already exceeds the soft deadline.
    expect(await conv.preview(KEY, { waitMs: 0 })).toBeNull();
    expect(f.calls.filter((c) => c.url.endsWith(":run"))).toHaveLength(1);
    // the marker recorded the launched execution for the join path.
    const marker = JSON.parse(objects.store["converting/ws1/u1.json"]!) as { execution?: string };
    expect(marker.execution).toBe(EXEC);
  });

  it("a retried preview JOINS the marker's execution — never a duplicate jobs:run", async () => {
    const objects = markerObjects();
    let polls = 0;
    const f = fakeFetch((url) => {
      if (url.endsWith(":run")) return { status: 200, body: { name: "op6", metadata: { name: EXEC } } };
      polls += 1;
      // the execution completes on the THIRD poll overall — so the second preview's join sees it done.
      if (polls < 3) return { status: 200, body: { name: EXEC, conditions: [{ type: "Completed", status: "Unknown" }] } };
      objects.store["converted/ws1/u1.json"] = JSON.stringify(RESULT);
      return { status: 200, body: { name: EXEC, completionTime: "t", conditions: [{ type: "Completed", status: "True" }] } };
    });
    const conv = createConvertJobPreview(
      baseArgs({ objects, fetchImpl: f, sleep: () => new Promise((r) => setTimeout(r, 1)) }),
    );
    // first call: launches, waits ~1 poll, budget expires → pending.
    expect(await conv.preview(KEY, { waitMs: 1 })).toBeNull();
    // retry: joins the SAME execution (no second :run), polls it to completion, reads the result.
    const out = await conv.preview(KEY, { waitMs: 60_000 });
    expect(out).toEqual(RESULT);
    expect(f.calls.filter((c) => c.url.endsWith(":run"))).toHaveLength(1);
    // the marker is cleared once the converted object lands.
    expect("converting/ws1/u1.json" in objects.store).toBe(false);
  });

  it("two SIMULTANEOUS previews dedupe on the atomic claim — one jobs:run total", async () => {
    const objects = markerObjects();
    let polls = 0;
    const f = fakeFetch((url) => {
      if (url.endsWith(":run")) return { status: 200, body: { name: "op7", metadata: { name: EXEC } } };
      polls += 1;
      if (polls < 2) return { status: 200, body: { name: EXEC, conditions: [{ type: "Completed", status: "Unknown" }] } };
      objects.store["converted/ws1/u1.json"] = JSON.stringify(RESULT);
      return { status: 200, body: { name: EXEC, completionTime: "t", conditions: [{ type: "Completed", status: "True" }] } };
    });
    const conv = createConvertJobPreview(
      baseArgs({ objects, fetchImpl: f, sleep: () => new Promise((r) => setTimeout(r, 1)) }),
    );
    const [a, b] = await Promise.all([
      conv.preview(KEY, { waitMs: 60_000 }),
      conv.preview(KEY, { waitMs: 60_000 }),
    ]);
    // One claims + launches; the other joins the published execution (or reports pending once, in which
    // case its retry joins) — either way there is exactly ONE jobs:run.
    expect(f.calls.filter((c) => c.url.endsWith(":run"))).toHaveLength(1);
    expect(a === null || a.markdown === RESULT.markdown).toBe(true);
    expect(b === null || b.markdown === RESULT.markdown).toBe(true);
  });

  it("a marker whose execution 404s is stale — the retried preview clears it and relaunches", async () => {
    const objects = markerObjects({
      "converting/ws1/u1.json": JSON.stringify({ startedAt: Date.now(), execution: `${JOB}/executions/dead` }),
    });
    const f = fakeFetch((url) => {
      if (url.endsWith(":run")) return { status: 200, body: { name: "op8", metadata: { name: EXEC } } };
      if (url.endsWith("/executions/dead")) return { status: 404, body: {} };
      objects.store["converted/ws1/u1.json"] = JSON.stringify(RESULT);
      return { status: 200, body: { name: EXEC, completionTime: "t", conditions: [{ type: "Completed", status: "True" }] } };
    });
    const conv = createConvertJobPreview(baseArgs({ objects, fetchImpl: f }));
    expect(await conv.preview(KEY)).toEqual(RESULT);
    // exactly one NEW launch (the join of the dead execution + the relaunch — never a third).
    expect(f.calls.filter((c) => c.url.endsWith(":run"))).toHaveLength(1);
  });

  it("a stale marker (older than the TTL) is taken over, not joined", async () => {
    const objects = markerObjects({
      "converting/ws1/u1.json": JSON.stringify({ startedAt: Date.now() - 20 * 60_000, execution: `${JOB}/executions/old` }),
    });
    const f = fakeFetch((url) => {
      if (url.endsWith(":run")) return { status: 200, body: { name: "op9", metadata: { name: EXEC } } };
      objects.store["converted/ws1/u1.json"] = JSON.stringify(RESULT);
      return { status: 200, body: { name: EXEC, completionTime: "t", conditions: [{ type: "Completed", status: "True" }] } };
    });
    const conv = createConvertJobPreview(baseArgs({ objects, fetchImpl: f }));
    expect(await conv.preview(KEY)).toEqual(RESULT);
    expect(f.calls.filter((c) => c.url.endsWith(":run"))).toHaveLength(1);
    // the old execution is never polled — the takeover launches fresh.
    expect(f.calls.some((c) => c.url.endsWith("/executions/old"))).toBe(false);
  });
});

describe("createFetcherServicePort", () => {
  // P1.15 — the live FetchPort: POST {url, accept} to the invoker-gated fetcher service, an OIDC
  // token per hop, raw base64 bytes + metadata back; denies/errors map to FetchError-shaped results.
  it("POSTs {url, accept} with an OIDC bearer and returns decoded bytes + metadata", async () => {
    const calls: { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }[] = [];
    const f = (async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          status: 200,
          finalUrl: "https://pub.example/post",
          contentType: "application/json",
          headers: { etag: '"e1"' },
          bytesBase64: Buffer.from("hello").toString("base64"),
        }),
        text: async () => "",
      };
    }) as unknown as RestFetchLike;
    const port = createFetcherServicePort("https://fetcher.run.app/", f, async () => "idtok");
    const res = await port.get("https://pub.example/post", { accept: ["application/json"] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://fetcher.run.app/fetch");
    expect(calls[0]!.init!.method).toBe("POST");
    expect(calls[0]!.init!.headers).toMatchObject({ authorization: "Bearer idtok" });
    expect(JSON.parse(calls[0]!.init!.body!)).toEqual({
      url: "https://pub.example/post",
      accept: ["application/json"],
    });
    expect(res).toMatchObject({ ok: true, status: 200, finalUrl: "https://pub.example/post" });
    if (res.ok) expect(new TextDecoder().decode(res.bytes)).toBe("hello");
  });

  it("maps a guarded deny to a FetchError-shaped result (denyReason preserved)", async () => {
    const f = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: false, status: 403, denyReason: "robots", reason: "robots disallow" }),
      text: async () => "",
    })) as unknown as RestFetchLike;
    const res = await createFetcherServicePort("https://f", f, async () => "t").get("https://x/");
    expect(res).toMatchObject({ ok: false, status: 403, denyReason: "robots" });
  });

  it("an unreachable service fails closed with a reason (never throws)", async () => {
    const f = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as RestFetchLike;
    const res = await createFetcherServicePort("https://f", f).get("https://x/");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("unreachable");
  });
});

describe("createConvertServicePreview (ONB.1 / ADR-044 — the warm service-first path)", () => {
  const SVC = "https://convert-svc-abc-uc.a.run.app";

  const fallback = () => {
    const calls: { key: string; waitMs?: number }[] = [];
    return {
      calls,
      preview: async (key: string, opts?: { waitMs?: number }) => {
        calls.push({ key, waitMs: opts?.waitMs });
        return RESULT;
      },
    };
  };

  it("read-back-first: a converted object answers without ever calling the service", async () => {
    const objects = fakeObjects({ [`converted/ws1/u1.json`]: JSON.stringify(RESULT) });
    const fetchImpl = fakeFetch(() => ({ status: 500, body: {} }));
    const fb = fallback();
    const c = createConvertServicePreview({
      serviceUrl: SVC, objects, fallback: fb, fetchImpl, tokenFor: async () => "tok",
    });
    expect(await c.preview(KEY)).toEqual(RESULT);
    expect(fetchImpl.calls).toHaveLength(0);
    expect(fb.calls).toHaveLength(0);
  });

  it("POSTs {quarantineKey} with an OIDC bearer minted for the service URL and returns the preview", async () => {
    const objects = fakeObjects();
    const fetchImpl = fakeFetch((url) => {
      expect(url).toBe(`${SVC}/convert`);
      return { status: 200, body: { preview: RESULT, convertedKey: "converted/ws1/u1.json" } };
    });
    let audience = "";
    const c = createConvertServicePreview({
      serviceUrl: SVC, objects, fallback: fallback(), fetchImpl,
      tokenFor: async (aud) => { audience = aud; return "idtok"; },
      signalFor: () => new AbortController().signal,
    });
    expect(await c.preview(KEY, { waitMs: 5_000 })).toEqual(RESULT);
    expect(audience).toBe(SVC);
    const body = JSON.parse(fetchImpl.calls[0]!.body ?? "{}");
    expect(body).toEqual({ quarantineKey: KEY });
  });

  it("a 5xx falls back to the Job path (the resilience leg)", async () => {
    const objects = fakeObjects();
    const fetchImpl = fakeFetch(() => ({ status: 503, body: "deadline" }));
    const fb = fallback();
    const c = createConvertServicePreview({
      serviceUrl: SVC, objects, fallback: fb, fetchImpl, tokenFor: async () => "t",
    });
    expect(await c.preview(KEY)).toEqual(RESULT);
    expect(fb.calls).toEqual([{ key: KEY, waitMs: undefined }]);
  });

  it("a transport error falls back to the Job path", async () => {
    const objects = fakeObjects();
    const f = (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as RestFetchLike;
    const fb = fallback();
    const c = createConvertServicePreview({
      serviceUrl: SVC, objects, fallback: fb, fetchImpl: f, tokenFor: async () => "t",
    });
    expect(await c.preview(KEY)).toEqual(RESULT);
    expect(fb.calls).toHaveLength(1);
  });

  it("a client timeout re-reads converted/ then reports pending — the service write still lands", async () => {
    const objects = fakeObjects(); // no converted object yet — the service is still writing
    const f = (async () => {
      const e = new Error("timed out") as Error & { name: string };
      e.name = "TimeoutError";
      throw e;
    }) as unknown as RestFetchLike;
    const fb = fallback();
    const c = createConvertServicePreview({
      serviceUrl: SVC, objects, fallback: fb, fetchImpl: f, tokenFor: async () => "t",
    });
    expect(await c.preview(KEY)).toBeNull(); // pending — the caller's next poll resolves
    expect(fb.calls).toHaveLength(0); // a timeout is NOT a failure — never double-converts
  });

  it("a client timeout that finds the converted write answers it immediately", async () => {
    const objects = fakeObjects({ [`converted/ws1/u1.json`]: JSON.stringify(RESULT) });
    const f = (async () => {
      const e = new Error("aborted") as Error & { name: string };
      e.name = "AbortError";
      throw e;
    }) as unknown as RestFetchLike;
    // a cache hit short-circuits before the fetch — so make the read miss once then hit:
    // simplest faithful shape: first download 404s (cold), the post-abort re-read finds it.
    let reads = 0;
    const flipping: GcsObjectsLike = {
      file: (_name: string) => ({
        download: async () => {
          reads++;
          if (reads === 1) {
            const e = new Error("No such object") as Error & { code: number };
            e.code = 404;
            throw e;
          }
          return [new TextEncoder().encode(JSON.stringify(RESULT))] as const;
        },
      }),
    };
    const c = createConvertServicePreview({
      serviceUrl: SVC, objects: flipping, fallback: fallback(), fetchImpl: f, tokenFor: async () => "t",
    });
    expect(await c.preview(KEY)).toEqual(RESULT);
    void objects;
  });

  it("a 4xx refuses loud — the Job would fail identically, so no fallback run", async () => {
    const objects = fakeObjects();
    const fetchImpl = fakeFetch(() => ({ status: 422, body: "conversion_failed" }));
    const fb = fallback();
    const c = createConvertServicePreview({
      serviceUrl: SVC, objects, fallback: fb, fetchImpl, tokenFor: async () => "t",
    });
    await expect(c.preview(KEY)).rejects.toThrow("convert-svc refused (422)");
    expect(fb.calls).toHaveLength(0);
  });

  it("a malformed quarantine key throws before any fetch or fallback", async () => {
    const fetchImpl = fakeFetch(() => ({ status: 200, body: {} }));
    const fb = fallback();
    const c = createConvertServicePreview({
      serviceUrl: SVC, objects: fakeObjects(), fallback: fb, fetchImpl, tokenFor: async () => "t",
    });
    await expect(c.preview("not-a-key")).rejects.toThrow("invalid_quarantine_key");
    expect(fetchImpl.calls).toHaveLength(0);
    expect(fb.calls).toHaveLength(0);
  });
});

describe("createImportPreviewTracker (ONB.1 — the presign→preview-ready clock; 0066 import_preview_stamps)", () => {
  // The real migrated schema (PGlite), queried as the api queries it: the user-serving role
  // (`rhema_app_login`, via the tenant-tx runner) — proving the 0066 grants are sufficient.
  let db: OrchestratorTestDb;
  let asUser: SqlClient;
  beforeEach(async () => {
    db = await createOrchestratorTestDb();
    asUser = { query: (sql, params) => db.txRunner.run("ws_ipr", (tx) => tx.query(sql, params)) };
  });
  afterEach(() => db.close());

  it("first-seen wins: two claims return the ORIGINAL stamp", async () => {
    let now = 1_700_000_000_000;
    const t = createImportPreviewTracker(asUser, () => now);
    expect(await t.claim(KEY)).toBe(1_700_000_000_000);
    now += 5_000;
    expect(await t.claim(KEY)).toBe(1_700_000_000_000); // the presign stamp survives the preview call
  });

  it("a stamp older than 15 minutes is replaced (the NX+EX 900 expiry)", async () => {
    let now = 1_700_000_000_000;
    const t = createImportPreviewTracker(asUser, () => now);
    await t.claim(KEY);
    now += IMPORT_PREVIEW_STAMP_TTL_MS - 1;
    expect(await t.claim(KEY)).toBe(1_700_000_000_000); // still inside the window
    now += 1;
    expect(await t.claim(KEY)).toBe(now); // window over → a fresh first-seen
  });

  it("release clears the stamp — the next claim stamps fresh", async () => {
    let now = 1_000;
    const t = createImportPreviewTracker(asUser, () => now);
    await t.claim(KEY);
    await t.release(KEY);
    now = 9_000;
    expect(await t.claim(KEY)).toBe(9_000);
    expect((await db.client.query("select count(*)::int n from import_preview_stamps", [])).rows).toEqual([{ n: 1 }]);
  });

  it("keys are independent", async () => {
    let now = 1_000;
    const t = createImportPreviewTracker(asUser, () => now);
    await t.claim(KEY);
    now = 2_000;
    expect(await t.claim(`${KEY}-other`)).toBe(2_000);
    expect(await t.claim(KEY)).toBe(1_000);
  });

  it("a database failure degrades to null — telemetry never breaks the request", async () => {
    const dead: SqlClient = { query: () => Promise.reject(new Error("connection terminated")) };
    const t = createImportPreviewTracker(dead, () => 42);
    expect(await t.claim(KEY)).toBeNull();
    await expect(t.release(KEY)).resolves.toBeUndefined();
  });
});
