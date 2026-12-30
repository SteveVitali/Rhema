# R6FIX.62 — ws 8.23.1 → 8.23.2

Harness: claude-code (claude-opus-5-6)
Base: `main` @ `e1e0b084bf34636a8fa40123bc07d68c4a8317b6`; carried by PR #458 (`stevenvitali/deploy-e1e0b084-pins`)

## Change

`apps/collab/package.json` moves from `^8.23.0` to `^8.23.2`, and pnpm resolved the lockfile. Of its 1,091 package
entries only `ws` changes version. pnpm also merged a duplicate `@vitest/mocker` 3.2.7 instance (same version, test
tooling only). `@kubernetes/client-node`, `isomorphic-ws` and `happy-dom` share the same single ws 8.23.2.

8.23.2 is the first fixed release. pnpm would have picked 8.23.4; the smaller step was kept.

## Exposure, checked against the code

| Advisory | Applies to collab as configured? | Why |
|---|---|---|
| GHSA-rx28-c24h-x234, memory (fix `31df89f3`) | **Yes** | `server.ts` creates `new WebSocketServer({ noServer: true })`, so ws defaults apply: `maxPayload` 100 MiB, `maxFragments` 16,384. Those limits count message bytes, not the memory held for them. |
| GHSA-w7p6-25gg-jppr, TypeError (fix `3f52e49b`) | **No** | It needs the ws parser to be waiting on earlier work when more data arrives. In 8.23.1 that takes `perMessageDeflate` on, or `allowSynchronousEvents: false`. Collab sets neither, and the defaults are the safe values. |

Local loopback tests of both versions, on Node 24 and 26:

- **Memory:** the same small workload held 62.5 MiB on 8.23.1 and 0.4 MiB on 8.23.2, with collab's options.
- **TypeError:** 8.23.1 crashed with compression on, and also with `allowSynchronousEvents: false`. With collab's options
  it did not crash in 300 connections. 8.23.2 did not crash in any of the three setups.
- **Node version:** the collab image runs Node 22. Its stream code was read and has the same logic; the tests were not
  run on it.

## Which images contain ws

Read from the lockfile's production dependencies, not from built images:

| Image | How ws gets in | Accepts WebSocket connections with it? |
|---|---|---|
| collab | direct dependency | Yes |
| api, worker | `@kubernetes/client-node`, and `happy-dom` through better-auth's vitest peer | No. The launcher uses only the batch and core REST clients |
| run-task | `happy-dom`, the same way | No |

The other six images do not contain it.

**A second copy, not fixed here.** `@hocuspocus/server` depends on `crossws` 0.4.12, which bundles its own ws code
without these fixes. Only Hocuspocus's `Server` class uses it, and collab uses the `Hocuspocus` class with our own ws
server instead. The advisory gate cannot see bundled copies, so check this again before ever switching to `Server`.

## Checks

- `check:dep-audit` green, no new high advisories; licence policy OK.
- `apps/collab` tests 24/24; no test edited.
- Append-only, ledger state and gitleaks on the staged diff.
- Full build, suites and images are left to CI. Nothing deployed.

## Not done

This takes effect on prod only when the images are rebuilt and deployed, collab first (`D-R6FIX.62-1`). The current
collab image was built at `5f4ade03`, and the 2026-12-30 releases did not rebuild it.

Closed: 2026-12-30
