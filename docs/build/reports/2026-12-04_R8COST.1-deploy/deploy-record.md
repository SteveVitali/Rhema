# R8COST.1 follow-up deploy — prod @ `5f4ade03` (2026-12-04)

**Authority.** Operator, 2026-12-04: "You have my approval to do 3 as well. Please do 1, 2, and 3
end to end". Item 3 is the prod deploy of the security dependency bumps merged in #446.

**Payload.** Everything shipped between the deployed `9669f2e6` and `5f4ade03`:
- `react-router` 7.18.3 → 7.18.7 in web, for GHSA-2rq8-3rm6-2w8f (SSR route-manifest DoS) and
  GHSA-qhgm-jj2j-75wj (turbo-stream prototype pollution).
- `ws` 8.21.3 → 8.23.1 in collab, for GHSA-37g9-w4hg-h9qr (unbounded pong DoS).
- The stack-scoped VM worker container `rhema-prod-worker` from #447.

Everything else in the range is `infra/`, tests, `scripts/live`, or `docs/`.

**Classification: not protocol-affecting** (`docs/ops/golden-rerun-rule.md`), so the golden re-run
does not fire:
- No path under `packages/protocols`, the run/dispatch path, the harness, or the egress proxy changed.
- `compute-protocols-version.mjs --bare` = `0.4.0+07b1ad37ddaaa6f4`, unchanged from the pinned prod
  value.
- The `ws` copy under `@kubernetes/client-node` (through `isomorphic-ws`) moved too. The worker's
  launcher never calls its WebSocket paths (no `Exec`, `Attach`, `Watch`, or `Log` use in
  `apps/worker`, `packages/orchestrator`, or `packages/live-clients`).

**Pre-state.** `/healthz` on web and api reported `9669f2e6`. Prod preview showed 205 unchanged.

## Scope: a subset build, not all-10

Cloud Build `63d9aa88` succeeded in 7m21s, with
`_SERVICES=api,web,collab,worker` and `_GIT_SHA=5f4ade03…`. The web build's demo-corpus assert
(`[builder 9/9]`) passed.

| Service | Why it was rebuilt |
| --- | --- |
| api | The provenance check reads api's `/healthz`. |
| web | The provenance check, plus the `react-router` fix. |
| collab | The `ws` fix. |
| worker | The MIG rolls anyway for the container-name change, and it carries the bumped transitive `ws`. |

- **egress-proxy kept its pin on purpose.** Prod's proxy is a single instance with a pinned IP, so
  a roll is minutes of fail-closed egress, which would interrupt in-flight Reviews. Its code is
  unchanged.
- **run-task, fetcher, convert, export, and turbo-cache** are unchanged and keep their pins. The
  run-task digest did not change, so the k8s DaemonSet re-apply was not needed.
- **Runbook fix found here.** The comma-separated `_SERVICES` value needs gcloud's alternate
  delimiter:
  `--substitutions "^|^_AR=…|_TAG=prod|_GIT_SHA=…|_SERVICES=api,web,collab,worker"`.
  The documented `,_SERVICES=api,web` append fails ("Bad syntax for dict arg"). Fixed in
  `infra/PROD-BRINGUP.md`.

## Apply

1. **`preview-summary.txt`** listed every expected change, and nothing more:
   - api, web, and collab image updates;
   - the worker instance-template replace, carrying the new image, `worker-container`, and the
     new startup script, plus the MIG update;
   - 5 worker log metrics re-keyed to `rhema-prod-worker`;
   - the Artifact Registry keep-policy re-list of the pinned digests.

   Nothing else changed: no stateful resources, no proxy.
2. **`up-1-api-startup-flake.txt`.**
   - Web, collab, the metrics, and the worker MIG all succeeded. The MIG surged the new VM
     `rhema-prod-worker-lw8t` to HEALTHY before removing the old one.
   - The api revision `00119-zqj` failed to start: its boot-time Secret Manager call returned
     `Connection failed with status CANCELLED` after about 74 s. There is no Secret Manager audit
     error, so the call never landed.
   - Cloud Run kept 100% of traffic on the healthy `00118`, so there was no api outage.
   - This is the same transient fault as the R6 precedent ("api rev 00112-tcb … transient
     Secret-Manager accessVersion CANCELLED — forced revision healthy").
3. **`up-2-api-retry-noop.txt`.** Pulumi cannot retry an unchanged template; Cloud Run re-reports
   `00119`'s failure.
4. **The forced fresh revision.** `gcloud run services update … --update-labels r8cost-roll=2`
   created `00120-tzn` from the same image. It became ready and served 100% at `5f4ade03`.
5. **`up-3-converge.txt`.** A targeted refresh of the api, then `up`, which removed the label and
   the gcloud client stamp and gave `00121-lbn`. The post-apply preview showed **205 unchanged**.

## Verification

| Check | Result |
| --- | --- |
| `check-deploy-provenance --expect 5f4ade03` | **PASS** on both `rhema.tools` and `api.rhema.tools` (`provenance.txt`) |
| Worker VM, new template | `rhema-prod-worker-lw8t` RUNNING/HEALTHY. Under `rhema-prod-worker`: keys loaded → `pg-boss started` → consumers registered → SLO sweep (8 ok / 0 breach / 0 error). Zero lines under the old `rhema-worker` name since the roll. |
| collab WebSocket (`ws` 8.23.1) | `GET /collab` with an HTTP/1.1 upgrade returns **101 Switching Protocols**. Over HTTP/2 the upgrade is not carried, and collab's HTTP router answers 404. Both results are expected. |
| Error scan, api/web/collab after 22:12Z | Only the transient `00119` startup lines |
| CDN invalidation `/bff/p/demo~*` | Dry-run and the act both committed (`cdn-invalidate-dryrun.txt`, `cdn-invalidate.txt`). The act completed on `rhema-prod-urlmap-6f2b86e`. |
| Free journeys suite on prod (`journeys.yml` dispatch, `paid=false`, `expect-sha=5f4ade03`) | Run 47437465878: provenance match, spend $0. **Every free leg PASS except `N8 [EDIT.1]`** (`locator.click: Timeout 30000ms`). Passing legs include `U5.write` (editor + collab), `U6.chat`, `U7.import`, the demo/SPA legs, and the T/X/P1 sets. N8 re-run alone (run 47440279106): **PASS**, provenance match, $0. It is a click-timeout flake, not a regression (N8 also passed in the 06:22Z scheduled run). |
| `deployments` row | `prod:5f4ade038689a7d4d605c295bd8d986b1a8ab69f`, `protocols_version=0.4.0+07b1ad37ddaaa6f4`, `rate_table_version=2026-12-04`, all 10 digests. Written over the IAP tunnel through `rhema-prod-proxy-8t08`. The system DSN was read in-process from Secret Manager and passed only through the child's environment, never printed or put in argv. |

## Rollback recipe

Re-pin the four services to their `9669f2e6`-era digests in `rhema:serviceImages`, then `pulumi up`.
Set `rhema:gitSha` back to `9669f2e6da2273b08daba711687cdaa047e02756`.

```
api    sha256:11248698ff2b58170b15421b368dad234b33b4fd4213dc1ac701884a5783a921
web    sha256:24c44c8fa7b90cf25139c80f33341b91d54a7c0ea80973d9cb4f56bd8dd3c06e
collab sha256:b847e3eab384d2a60c32eefa2a3ab89ea13d80af2f2706bad23a8599d68d2e23
worker sha256:92d9ed3297fad3f3101ebd71982eb07978c4ead1f43feca2c6b06eebcb2e01e9
```

- The worker's container-name change is code (#447). Rolling it back means reverting #447 (or
  re-pinning only the image), then `up`. The MIG surges first.
- The Artifact Registry `keep-recent-10` policy retains these digests.
