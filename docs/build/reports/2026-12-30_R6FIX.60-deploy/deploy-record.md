# R6FIX.60 deploy — prod @ `c99d5576` (2026-12-30)

**Authority.** Operator, 2026-12-30T09:48:05Z: "no more paid quality tests, you can deploy without them though.
approve all else". The coordinating session did the deploy; this record was written from its evidence files and
report. Facts marked † come from the report only and have no file here.

**Payload.** Everything on `main` between the deployed `5f4ade03` and `c99d557637dbabf12526575f93bd5ed755c6b708`
that ships in an image:

- **#455 (R6FIX.60), worker and api:** a run that dies in `provisioning` is refunded, its hold is released and its
  failure notice is sent. The api carries the shared `failRun` refactor.
- **#454, web:** the browser bundle is built with Vite 8.3.8.

No migrations. `protocols_version` is unchanged at `0.4.0+07b1ad37ddaaa6f4`. The worker VM size (#453) was applied
separately about an hour earlier; see the end of this record.

**Classification.** Treated as protocol-affecting. Golden re-run skipped on the operator's ruling of
2026-12-30T09:48:05Z ("no more paid quality tests, you can deploy without them though"). **No golden validation is
claimed for this deploy.**

## Build

Cloud Build `f95d6b15-c111-4bb1-805a-aa675e4cd1b9`†, 7m13s†, `_SERVICES=api,web,worker`.

| Service | Digest now live |
| --- | --- |
| api | `sha256:e6804aadb0a8e35757af3cf38d12ed28605c586ee298f21fee3a0a989da89787` |
| web | `sha256:41cd825a7e39161d9cf04188f17d8b8d79863ae3c3d279e3c219d285fd351eaf` |
| worker | `sha256:f81e93b97d7591b51622496ec2725449130ff1f35a5d1c6abded69cfe594d575` |

The other seven images keep their pins. The egress proxy was left alone on purpose: it is a single instance, and
rolling it would cut egress for runs in progress.

## Apply

2026-12-30T11:23:41Z to 11:27:47Z†: 5 changes, 201 unchanged (`preview-summary.txt`, `up-summary.txt`). The changes
were the web and api services, the worker template (replaced), the worker instance group, and the image repository's
keep list. The api started first time, without the Secret Manager `CANCELLED` fault seen on 2026-12-04†.

## Verification

| Check | Result |
| --- | --- |
| Availability during the apply | 116 of 116 `/healthz` probes returned 200 (`availability.txt`). Web first served `c99d5576` at 11:24:27Z, the api at 11:24:44Z. |
| `check-deploy-provenance` | PASS on `rhema.tools` and `api.rhema.tools` (`provenance.txt`) |
| Post-apply preview | 206 unchanged (`post-apply-preview.txt`) |
| Revisions | api `00122-rfv`†, web `00078-qkl`† |
| Worker VM | `rhema-prod-worker-lfj3`†, `e2-micro`, HEALTHY†; its serial line shows `f81e93b9`† |
| Error scan, api and web | None† |
| CDN | `cdn-invalidate-demo.mjs --path '/bff/p/demo~*'` completed at about 11:28Z on `rhema-prod-urlmap-6f2b86e`, host `rhema.tools`† |
| Free journeys suite (`paid=false`) | Run 52740540907, 11:28:33Z to 11:45:56Z: **57 legs PASS, 0 failed**, 21 skipped, all of them paid steps (`journeys.txt`). Provenance match, $0 spent†. |
| First real work on the new worker | During that run, one `account.export` was ready and emailed at 11:35:19Z, and `outbox.drain` ran without errors† |

## Still open

- **The fix itself has not been seen working on prod.** Nothing above makes a run fail before it starts.
  `D-R6FIX.60-1` stays open until one does.
- **The `deployments` row is not written** (`D-R6FIX.60-3`). It needs the production system database credentials.
- **Runs hit by the two bugs before this deploy are not repaired.**

## Rollback

Restore these pins in `rhema:serviceImages`, set `rhema:gitSha` to `5f4ade038689a7d4d605c295bd8d986b1a8ab69f`, then
`pulumi preview` and `pulumi up` from an up-to-date `main`. Do not check out the old commit: that would also undo the
worker VM size. No data needs undoing, but both billing bugs come back.

```
api    sha256:841f6309a70cbd0204bae1a6927b75c190d4af24ecf54bf9d3ce3c56a19a46a3
web    sha256:fdfda4b41023678ab0e5a8f5f1774699b1c8d46ec0e977128624d00d465d53c5
worker sha256:d8fe7ab1e4c8ff0b3c771b135c72831194cfd440cf50fb46c4b3682258468b7a
```

## Earlier the same day: the worker VM size (#453, R8COST.2)

Applied on its own, 10:24:39Z to 10:28:33Z†: 2 changes, 204 unchanged
(`../2026-12-30_R8COST.2/prod-apply.txt`). `rhema-prod-worker-lw8t` was replaced by `rhema-prod-worker-ztc2`, an
`e2-micro`. Google listed the old VM as `e2-highcpu-2`, its name for the same 2 vCPU and 2 GiB.

- Both hourly jobs ran on `ztc2`: 11:05:29Z† and 11:20:19Z†. The :20 job is the one the preview soak never saw.
- One container start and no errors†. `MemAvailable` was not read on prod: it has no SSH route to the worker.
- This release replaced the VM again (`lfj3`), so the 24-hour check runs from 11:27Z.
