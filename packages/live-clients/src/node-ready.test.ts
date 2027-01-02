import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { NODE_READY_RETRY_MS, NODE_READY_SCRIPT, NODE_READY_TIMEOUT_MS, NODE_READY_TRY_MS, nodeReadyCommand } from "./node-ready.js";

// R8COST.3 — the script runs for real here (`node -e`, as the init container runs it) against a fake metadata
// server on loopback. What only a cluster can show (AppArmor, the egress policy, real DNS) is the preview's job.

const TOKEN = "ya29.PLANTED-token-must-never-be-logged";
let server: Server | undefined;
afterEach(() => server?.close());

/** Serve each request the next answer; the last one repeats. `null` never answers. */
async function metadata(...answers: Array<{ status: number; body: unknown } | null>) {
  const seen: Array<string | string[] | undefined> = [];
  server = createServer((req, res) => {
    seen.push(req.headers["metadata-flavor"]);
    const answer = answers[Math.min(seen.length, answers.length) - 1];
    if (!answer) return;
    res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`, seen };
}

function run(url: string, hosts: string[], timeoutMs = 10_000, tryMs = 200) {
  return new Promise<{ code: number; out: string; err: string }>((done) => {
    execFile(
      process.execPath,
      ["-e", NODE_READY_SCRIPT, "--", String(timeoutMs), String(tryMs), "20", url, ...hosts],
      (error, out, err) => done({ code: error ? Number(error.code) : 0, out, err }),
    );
  });
}

const ok = { status: 200, body: { access_token: TOKEN, expires_in: 3599 } };

describe("NODE_READY_SCRIPT", () => {
  it("exits 0 at once on a warm node, asks with the metadata header, and never prints the token", async () => {
    const md = await metadata(ok);
    const r = await run(md.url, ["localhost"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^\[node-ready\] ready after \d+ ms\n$/);
    expect(md.seen).toEqual(["Google"]);
    expect(r.out + r.err).not.toContain(TOKEN);
  });

  it("keeps trying through a refusing, a hanging and a token-less metadata server", async () => {
    const md = await metadata({ status: 503, body: {} }, null, { status: 200, body: {} }, ok);
    const r = await run(md.url, ["localhost"]);
    expect(r.code).toBe(0);
    expect(md.seen).toHaveLength(4);
  });

  it("exits 1 at the limit and names what never answered", async () => {
    const md = await metadata({ status: 503, body: {} });
    const r = await run(md.url, ["localhost"], 600);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/\[node-ready\] gave up after \d+ ms waiting for workload identity: status 503/);
  });

  it("does not ask for a token until every host resolves", async () => {
    const md = await metadata(ok);
    const r = await run(md.url, ["localhost", "nope.invalid"], 800);
    expect(r.code).toBe(1);
    expect(r.err).toContain("waiting for dns nope.invalid");
    expect(md.seen).toHaveLength(0);
  });
});

describe("nodeReadyCommand", () => {
  it("runs the image's own node and passes the limits, the token URL and the hosts as arguments", () => {
    expect(nodeReadyCommand(["api.example", "storage.googleapis.com"], "http://md/token")).toEqual([
      "/nodejs/bin/node", "-e", NODE_READY_SCRIPT, "--",
      String(NODE_READY_TIMEOUT_MS), String(NODE_READY_TRY_MS), String(NODE_READY_RETRY_MS),
      "http://md/token", "api.example", "storage.googleapis.com",
    ]);
  });

  it("leaves the 15-minute launch SLO room: the wait is at most a third of it", () => {
    expect(NODE_READY_TIMEOUT_MS).toBeLessThanOrEqual(5 * 60_000);
  });

  it("carries nothing Kubernetes would expand in a command", () => {
    expect(NODE_READY_SCRIPT).not.toContain("$(");
  });
});
