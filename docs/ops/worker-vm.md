# Worker on a VM — cutover, verification, rollback (ADR-140)

The worker can run on Cloud Run (`workerRuntime: "cloud-run"`) or on a size-1 zonal COS MIG
(`"gce"`); `"both"` runs the two side by side for the cutover soak. The runtime is the stage fact
`STAGES.<kind>.workerRuntime` in `infra/config/stages.ts`. A `pr-<n>` preview may override it with
`rhema:workerRuntime` via `scripts/live/preview-stack.mjs config`; prod refuses the override.

**Prerequisites:** the Pulumi program set up per `infra/pulumi/README.md`, Pulumi Cloud and `gcloud`
credentials for `rhema-507501`, and an operator authorization for the prod `up`s (a deploy, per
`infra/AGENTS.md`). No paid inference is involved.

## Prod cutover — three `up`s, never fewer

1. **`"cloud-run"` → `"both"`.** Edit the prod fact, run `pulumi preview --stack prod`, and expect
   only creates (the MIG, the template, the health check, the firewall rule, the two IAM members,
   and the stack-owned `worker-env-system-database-url` secret with its version and grant), plus one
   in-place update lifting the Cloud Run worker's `deletionProtection`. `up`. `waitForInstances`
   holds the `up` until the VM is healthy; a failure here leaves the Cloud Run worker serving.
   "Healthy" only means the container started: `main.ts` binds its always-200 health port before
   the DB and pg-boss init. So a secret that fails to resolve fails the `up`, but a DB fault does
   not. The *Verify* log lines are the real check.
2. **Soak in `"both"`** for at least one full day. Both workers consume the same pg-boss queues,
   which they tolerate (it is the Cloud Run revision-overlap shape). Check every item under
   *Verify*. Monitoring still reads Cloud Run in `"both"`, so watch the VM's logs by hand.
3. **`"both"` → `"gce"`.** Preview, expecting the Cloud Run worker deleted and the SLO log metrics,
   alert filters, dashboard tiles and the dead-worker policy updated in place, plus the new
   `worker_cron_ticks` metric. `up`.

## Verify (each step, and after every image re-pin)

- `gcloud compute instance-groups managed list-instances <workerGroupName> --zone us-central1-a`:
  one instance, `RUNNING`, health `HEALTHY`.
- Logs: `resource.type="gce_instance" AND logName="projects/rhema-507501/logs/cos_containers" AND
  jsonPayload."cos.googleapis.com/container_name"="rhema-<stack>-worker"` (prod: `rhema-prod-worker`;
  the name is stack-scoped so a preview VM worker never feeds prod's metrics — before 2026-12-04 it
  was the shared `rhema-worker`). Expect the boot lines through
  `[worker] startup: pg-boss started; creating queues`, then the hourly `[worker] billing.period-tick` / `billing.auto-reload`, then `[slo]` sweep lines.
- The startup script's own line, `worker-startup: started sha256:…`, is in the serial console
  (`gcloud compute instances get-serial-port-output`). It never prints a secret value.
- One real Review launches from the VM: a `run.start` job is consumed by it and the GKE Job
  appears in the `runs` namespace.

## Machine size (ADR-141)

`WORKER_VM.machineType` in `infra/config/stages.ts` is one field shared by dev, preview and prod. Only
prod runs the VM worker by default, so in practice it sets prod's size. The value is `e2-micro`, chosen by
soak (`docs/build/reports/2026-12-30_R8COST.2/`). The next size up is `e2-small`, about $6/mo more.
`infra/config/stages.test.ts` pins the value, so change both.

### Apply a size change on prod

The operator's act, from an up-to-date `main` only.

**1. Pick the moment.** No run may be `queued` or `provisioning`: the list below must show no active Job,
and nobody should be starting a Review. Start at about :25, so that the roll misses the :05 and :20 crons.

```bash
git fetch origin && git switch --detach origin/main
pnpm install --frozen-lockfile && pnpm turbo build --filter=@rhema/infra...
(cd infra/pulumi && npm install)
gcloud container clusters get-credentials rhema-prod-run-task-gke-c13cb80 --location us-central1-a --project rhema-507501
kubectl get jobs -n runs
```

`kubectl get jobs` shows only runs that already have a Job. A `queued` or `provisioning` run may not have one yet,
so also check that nobody has just started or resumed a run, by listing recent writes to the api:

```bash
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name:"rhema-prod-api" AND httpRequest.requestMethod=("POST" OR "PUT" OR "PATCH" OR "DELETE")' --project rhema-507501 --freshness 30m --limit 20 --format='value(timestamp,httpRequest.requestMethod,httpRequest.status,httpRequest.requestUrl)'
```

Don't commit that output. An empty list is a good sign, not proof: a gate deadline or the reaper can also queue a
run, with no api call.

**2. Preview, then apply.** Expect exactly two changes: `rhema-prod-worker-tmpl` replaced and
`rhema-prod-worker-mig` updated. The template shows `machineType`, and also `disks`, but only for
`labels` and `resourceManagerTags`, which the provider fills in later. Everything else, the egress proxy
included, is unchanged (204 resources on 2026-12-30). Stop if the preview shows anything more.

The new VM also boots the current Container-Optimized OS image, which the preview does not show. On
2026-12-30 that meant `cos-stable-121-18867-757-6` on prod to `…-757-35`, the image the soak ran on.

```bash
(cd infra/pulumi && pulumi preview --stack prod)
(cd infra/pulumi && pulumi up --stack prod)
```

**What happens.** The `up` takes 3–4 min. The new VM starts and becomes healthy before the old one is told
to stop. On the preview both workers ran together for between 10 s and 1 min, which is safe: they share the
same queues. Runs in progress continue, because they live in GKE Jobs and talk to the api and the proxy,
not to the worker. The old worker does not drain. A job it holds when it stops is retried after 15 min, and
a run caught between `provisioning` and its pod starting is failed by the sweep after 15 min, with its charges
refunded and its credit hold released (R6FIX.60). That is why step 1 matters.

**3. Check.**

| When | Check | Good |
| --- | --- | --- |
| 5 min | § Verify, and the instance's `machineType` | `HEALTHY`, the new size, `pg-boss started` in the log |
| the next :05 and :20 | Both hourly cron lines (command below) | One `billing.period-tick` and one `billing.auto-reload` |
| 1 h and 24 h | `MemAvailable` and container restarts (command below) | About 450–500 MiB on `e2-micro`; 0 restarts |
| the first Review | `[worker] building GKE launcher`, then a Job in `runs` | No `launch attempt` line. No Review has been launched from this VM yet (`D-R8COST.1-1`) |

```bash
gcloud logging read 'logName="projects/rhema-507501/logs/cos_containers" AND jsonPayload."cos.googleapis.com/container_name"="rhema-prod-worker" AND jsonPayload.message:"[worker] billing."' --project rhema-507501 --freshness 2h --format='value(timestamp,jsonPayload.message)'
```

Prod has no SSH route to the worker, so the memory check needs a temporary firewall rule. Delete it after:

```bash
NET=$(gcloud compute networks list --project rhema-507501 --filter='name~^rhema-prod-net' --format='value(name)')
VM=$(gcloud compute instances list --project rhema-507501 --filter='name~^rhema-prod-worker' --format='value(name)')
gcloud compute firewall-rules create rhema-prod-worker-iap-ssh-temp --project rhema-507501 --network "$NET" --direction INGRESS --source-ranges 35.235.240.0/20 --allow tcp:22 --target-tags rhema-worker
gcloud compute ssh "$VM" --project rhema-507501 --zone us-central1-a --tunnel-through-iap --command 'grep MemAvailable /proc/meminfo; sudo docker inspect -f "restarts={{.RestartCount}} oom={{.State.OOMKilled}}" rhema-prod-worker'
gcloud compute firewall-rules delete rhema-prod-worker-iap-ssh-temp --project rhema-507501
```

**4. Go back up a size** if any of these happens: a cron line is more than 15 min late, a launch attempt
fails, `MemAvailable` is under 240 MiB (25 %), or the container has restarted. If the `up` itself fails, the
old VM keeps serving. The old template is deleted by the roll, so going back is another `up` (3–4 min), then
a PR with the same edit:

```bash
sed -i '' 's/machineType: "e2-micro"/machineType: "e2-small"/' infra/config/stages.ts   # or "e2-custom-2-2048", the old size
(cd infra/pulumi && pulumi preview --stack prod && pulumi up --stack prod)
```

If the worker is stalled right now, replace the VM first. That leaves about 2 min with no worker:

```bash
MIG=$(gcloud compute instance-groups managed list --project rhema-507501 --filter='name~^rhema-prod-worker' --format='value(name)')
gcloud compute instance-groups managed recreate-instances "$MIG" --project rhema-507501 --zone us-central1-a --instances "$VM"
```

### Reading the worker's memory

- `instance/memory/balloon/ram_used` is total minus *free*, so it counts file cache and sits near 90 % on a
  healthy `e2-micro`. Only the guest's `MemAvailable` shows the real margin.
- **Running out does not look like a crash.** In the soak a starved `e2-micro` stalled: database timeouts and
  dead SSH, no OOM kill, and a health check that still passed, so autoheal did nothing. No alert watches
  memory. The first page would be the missing cron lines, after 2 h (`D-R8COST.2-2`).
- **Without an SSH route, watch disk reads.** A VM short of memory keeps dropping program pages and reading them
  back from disk. Treat more than 1,000 MiB/min of reads for 3 minutes in a row
  (`compute.googleapis.com/instance/disk/read_bytes_count` for the worker VM) as the warning sign, and go back up a
  size (step 4). The threshold is reported from a single starvation event in the soak: a healthy VM read a median
  of 64 MiB/min with peaks of about 520, and the starved one read 1,335 to 2,828 for 7 minutes.

## Rollback

Set the fact back one step (`"gce"` → `"both"` or `"cloud-run"`) and `up`. The Cloud Run worker is
recreated from the same `serviceImages.worker` pin. A bad *image* on the VM rolls back the same way
it does on Cloud Run: re-pin `rhema:serviceImages` and `up`. The MIG surges the new VM before it
stops the old one.

## Facts the code relies on

- The container's logs reach Cloud Logging only because the template sets
  `google-logging-enabled=true`. The proxy VM does not set it, so its container logs are not in
  Cloud Logging.
- Instance metadata is readable with `compute.instances.get`, so it carries no credential values.
  `renderWorkerEnvFile` refuses `DATABASE_URL`, `SYSTEM_DATABASE_URL` and `OPS_ALERT_WEBHOOK_URL`.
- The worker reaches the GKE control plane through its public endpoint over Cloud NAT, the same path
  the Cloud Run worker's VPC egress uses.
