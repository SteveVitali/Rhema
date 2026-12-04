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
