# R6FIX.61 deploy — prod @ `e1e0b084` (2026-12-30)

**Authority.** Operator, 2026-12-30T21:16:53Z: "approve all four. continue", where one of the four was merging #456
and putting it live without paid tests (`GD-NO-PAID-TESTS.R8`). The coordinating session did the deploy; this record
was written from its evidence files and report. Facts marked † come from the report only and have no file here.

**Payload.** `main` between the deployed `c99d5576` and `e1e0b084bf34636a8fa40123bc07d68c4a8317b6`. One source file
that ships in an image changed: `packages/ledger/src/parked.ts` (#456, R6FIX.61). The parked-run sweep re-reads each
run under a row lock, so a run whose gate was just approved keeps its credit hold, and a run parked again at a new
gate is not cancelled.

**Why three images.** Only the worker runs the sweep. The commit is baked into each image, so
`check-deploy-provenance` passes only if the api and web are rebuilt too. The api also bundles `@rhema/ledger`. The
web has no code change.

No migrations. `protocols_version` is unchanged at `0.4.0+07b1ad37ddaaa6f4`.

**Classification.** Not protocol-affecting by the rule's own list, for the reason in `runs/R6FIX.61.md`. Either way,
the golden re-run was skipped on the operator's ruling of 2026-12-30T09:48:05Z ("no more paid quality tests, you can
deploy without them though"). **No golden validation is claimed for this deploy.**

## Build

Cloud Build `171c354f-a656-44db-aecc-8c9a120462ec`†, 6m39s†, `_SERVICES=api,web,worker`.

| Service | Digest now live |
| --- | --- |
| api | `sha256:af9f315a7b4c9f1aa7a203793f5fb6160ffd1a80a1abd978425ce602c562965a` |
| web | `sha256:912fcae91e9edd3c60761da371618c1e5e050d60e5e1a6cc2df184a2afcca880` |
| worker | `sha256:c910ca1eab6f77c3a553ddc973ab8ed8c123f736521a3d7a91b2079428d8872f` |

The other seven images keep their pins.

## Apply

2026-12-30T22:21:22Z to 22:24:51Z: 5 changes, 201 unchanged (`preview-summary.txt`, `up-summary.txt`). The changes
were the web and api services, the worker template (replaced), the worker instance group, and the image repository's
keep list. It started after the 22:20Z auto-reload job, with no jobs in the run-task cluster†.

## Verification

| Check | Result |
| --- | --- |
| Availability during the apply | 96 of 96 `/healthz` probes returned 200 (`availability.txt`). Web first served `e1e0b084` at 22:22:07Z, the api at 22:22:26Z. |
| `check-deploy-provenance` | PASS on `rhema.tools` and `api.rhema.tools` (`provenance.txt`) |
| Post-apply preview | 206 unchanged (`post-apply-preview.txt`) |
| Revisions | api `00123-ksg`†, web `00079-kdw`† |
| Worker VM | `rhema-prod-worker-pg98`†, id `6773920713177316629`†, `e2-micro`† |
| Error scan, api and web | None† |
| CDN | `cdn-invalidate-demo.mjs --path '/bff/p/demo~*'` completed at 22:25:30Z on `rhema-prod-urlmap-6f2b86e`, host `rhema.tools`, after a matching dry run (`cdn.txt`) |
| Free journeys suite (`paid=false`) | Run 52852678071, 22:25:27Z to 22:43:12Z: **57 legs PASS, 0 failed**, 21 skipped, all of them paid steps; provenance match, $0 spent (`journeys.txt`) |

## Still open

- **The fix itself has not been seen working on prod.** Nothing above makes a gate approval land during a sweep.
- **Runs hit by the bug before this deploy are not repaired.**
- **The `deployments` row is not written** (`D-R6FIX.61-1`), like the one for `c99d5576` (`D-R6FIX.60-3`).
- **The worker VM's 24-hour check restarts,** because this release replaced the VM. Due about 2026-12-31T22:25Z
  (`D-R8COST.2-1`).

- **The ws update is not in this release.** R6FIX.62, in the same PR as this record, moves the source from ws 8.23.1 to
  8.23.2. It reaches prod only with a later image build and deploy, which must include collab (`D-R6FIX.62-1`).

## Rollback

Restore these pins in `rhema:serviceImages`, set `rhema:gitSha` to `c99d557637dbabf12526575f93bd5ed755c6b708`, then
`pulumi preview` and `pulumi up` from an up-to-date `main`. No data needs undoing, but the sweep bug comes back.

```
api    sha256:e6804aadb0a8e35757af3cf38d12ed28605c586ee298f21fee3a0a989da89787
web    sha256:41cd825a7e39161d9cf04188f17d8b8d79863ae3c3d279e3c219d285fd351eaf
worker sha256:f81e93b97d7591b51622496ec2725449130ff1f35a5d1c6abded69cfe594d575
```
