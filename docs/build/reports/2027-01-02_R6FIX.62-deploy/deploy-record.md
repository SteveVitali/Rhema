# R6FIX.62 deploy — prod collab @ `ea0ef4e5` (2027-01-02)

**Authority.** Operator, 2027-01-02T00:05:49Z: "approve all", answering a list of two. The first was the `ws` security
fix: merge #458, release the live-editing service (collab) with `ws` 8.23.4 on free tests only, and merge the record of
that release once its checks pass. The coordinating session did the deploy and wrote this record. Facts marked † have
no file here.

**Payload.** collab only, built from `main` at `ea0ef4e53c079c81d079da86ff64cc06b5301a32` (#458, R6FIX.62): `ws` 8.23.1
→ 8.23.4. The rebuild also moved the base image from Node 22.23.5 to 22.24.0, because the Dockerfile pins
`node:22-bookworm-slim` by tag.

**What stays at `e1e0b084`.** api, web and worker were not rebuilt, so `/healthz` still reports `e1e0b084` and
`rhema:gitSha` keeps that value. Check provenance against `e1e0b084`; against `ea0ef4e5` it fails, as it should.

No migrations. `protocols_version` is unchanged at `0.4.0+07b1ad37ddaaa6f4`.

**Classification.** Not protocol-affecting: one library in the editing service changed, and no model call goes through
it. No golden re-run was done, and **no golden validation is claimed** (`GD-NO-PAID-TESTS.R8`).

## Build

Cloud Build `d73e691e-ab79-4818-a46f-6d1e2ace7afc`†, 2m33s†, `_SERVICES=collab`. `main`'s own CI on `ea0ef4e5` was green
before the apply (run 53222213268, 7 of 7)†.

| Service | Digest now live |
| --- | --- |
| collab | `sha256:1b0c9cb5c671536382ca970761295c46728285dc134e0765ad95c541ba9a9cb2` |

The other nine images keep their pins. The image's layers hold one `ws` package, 8.23.4 (`image-ws.txt`). That scan
looks for `node_modules/ws`, so it does not see the copy bundled inside `crossws`, which collab does not use.

## Apply

2027-01-02T01:02:49Z to 01:03:53Z: 2 changes, 204 unchanged (`preview-summary.txt`, `up-summary.txt`): the collab
service and the image repository's keep list. Nobody was editing: the only collab requests since 2027-01-01T06:37Z were
this session's own two test calls†.

## Verification

| Check | Result |
| --- | --- |
| Availability during the apply | 22 of 22 probes normal: web and api `/healthz` 200, and collab's blocks route 401 without sign-in (`availability.txt`) |
| Revision | `rhema-prod-collab-0796455-00050-xvq`†, 100% of traffic, on the digest above |
| WebSocket connection | opens, answers a ping and closes cleanly, before and after (`ws-probe.txt`) |
| `check-deploy-provenance --expect e1e0b084…` | PASS on `rhema.tools` and `api.rhema.tools` (`provenance.txt`) |
| Post-apply preview | 206 unchanged (`post-apply-preview.txt`) |
| collab log | No errors up to 01:04:30Z†. The warnings are the probes' own 401s. |
| Free journeys suite (`paid=false`) | Run 53226993042, 2027-01-02T01:04:49Z to 01:22:34Z: **57 legs PASS, 0 failed**, 21 skipped, all of them paid steps; provenance match, $0 spent (`journeys.txt`). 27 live-editing connections on the new revision, no errors or warnings in the collab log† |

## Still open

- **api, worker and run-task images still contain `ws` 8.23.1.** They pick up 8.23.4 at their next normal build
  (`D-R6FIX.62-1`). The api and worker do not open WebSocket connections with it (`runs/R6FIX.62.md`).
- **The flaws were not attacked on prod.** The fix was shown in local tests on 8.23.4; here only the version is proven.
- **The `deployments` row is not written** (`D-R6FIX.62-2`), like the ones for `c99d5576` and `e1e0b084`.

## Rollback

Put the old digest back in `rhema:serviceImages`, then `pulumi preview` and `pulumi up` from an up-to-date `main`. No
data needs undoing, but the `ws` flaws come back.

```
collab sha256:b473684ddb087a88f873766e666d272a32c2dd9f17328ffedd0b6033e649cb96
```
