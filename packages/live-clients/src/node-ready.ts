// R8COST.3 (ADR-142) — the run pod's wait for its node. The sandbox pool may be empty, so a run pod can be the
// first thing on a brand-new node, and cluster DNS and the Workload Identity metadata server may come up after
// the run image does. The harness makes its first calls once and the Job is never restarted (`backoffLimit: 0`),
// so the pod waits HERE, in an init container, until both answer. On a warm node every check passes first time.
//
// The init container runs the same digest-pinned run-task image, which is distroless: the script is plain
// CommonJS for `/nodejs/bin/node -e` and uses nothing but Node built-ins.

/** How long the pod waits for its node before it gives up. Well inside the 15-minute launch SLO, which settles
 *  the run (refund, hold release, failed notice) when this wait fails. */
export const NODE_READY_TIMEOUT_MS = 5 * 60_000;

/** One metadata request's own limit, so a request the node drops is retried instead of hanging. */
export const NODE_READY_TRY_MS = 5_000;

/** The pause between tries. */
export const NODE_READY_RETRY_MS = 1_000;

/**
 * argv: `<timeoutMs> <tryMs> <retryMs> <tokenUrl> <host>…`. Exits 0 once every host resolves and the metadata
 * server has issued the pod's access token; exits 1 at the limit, naming what never answered. The token is only
 * tested for presence: it is never printed or kept. Hosts go through `dns.lookup`, the resolver `fetch` uses.
 */
export const NODE_READY_SCRIPT = `
const { lookup } = require("node:dns/promises");
const [timeoutMs, tryMs, retryMs, tokenUrl, ...hosts] = process.argv.slice(1);
const started = Date.now();
const checks = hosts.map((host) => ["dns " + host, () => lookup(host)]);
checks.push(["workload identity", async () => {
  const res = await fetch(tokenUrl, {
    headers: { "Metadata-Flavor": "Google" },
    signal: AbortSignal.timeout(Number(tryMs)),
  });
  if (!res.ok) throw new Error("status " + res.status);
  if (!(await res.json()).access_token) throw new Error("no token in the response");
}]);
let waitingFor = checks[0][0];
let lastError = "no answer yet";
setTimeout(() => {
  console.error("[node-ready] gave up after " + (Date.now() - started) + " ms waiting for " + waitingFor + ": " + lastError);
  process.exit(1);
}, Number(timeoutMs));
(async () => {
  for (const [name, check] of checks) {
    waitingFor = name;
    lastError = "no answer yet";
    for (;;) {
      try {
        await check();
        break;
      } catch (err) {
        lastError = String((err && err.cause && err.cause.code) || (err && (err.code || err.message)) || err);
        await new Promise((done) => setTimeout(done, Number(retryMs)));
      }
    }
  }
  console.log("[node-ready] ready after " + (Date.now() - started) + " ms");
  process.exit(0);
})();
`;

/** The init container's command for the hosts the harness calls first. */
export function nodeReadyCommand(hosts: readonly string[], tokenUrl: string): string[] {
  return [
    "/nodejs/bin/node",
    "-e",
    NODE_READY_SCRIPT,
    "--",
    String(NODE_READY_TIMEOUT_MS),
    String(NODE_READY_TRY_MS),
    String(NODE_READY_RETRY_MS),
    tokenUrl,
    ...hosts,
  ];
}
