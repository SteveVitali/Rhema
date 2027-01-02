# Sandbox node pool: on demand from zero (ADR-142)

Every Review runs on one GKE node, in the cluster's only pool. On prod that pool may be empty: GKE adds a
node when a Review needs one and removes it after three hours without a Review.

Four things make this work, and Pulumi owns only the first two:

| Part | Where | What it does alone |
| --- | --- | --- |
| Pool limits, 0 to 1 | `STAGES.prod.runTaskCluster.autoscale` in `infra/config/stages.ts` | The last node still stays up, because system pods run on it |
| A start that waits for its node | The run pod's `wait-for-node` init container (`packages/live-clients/src/node-ready.ts`) | Nothing changes on a node that is already up |
| **Cluster scale to zero** | A GKE cluster setting, turned on with `gcloud`. Needs GKE 1.37.1-gke.3020000 or later | The last node still stays up (see below) |
| **A control plane restart after that** | Changing the autoscaling profile does it | Nothing |

**Scale to zero, on or off, takes effect only when the control plane restarts.** `gcloud` reports success at once and
the setting reads back as changed, but the running autoscaler keeps its old behaviour. The preview rehearsal showed
this both ways (`docs/build/reports/2027-01-02_R8COST.3-rehearsal/`). Google's pages don't mention it.

**Nobody turns on scale to zero before the worker that has `wait-for-node` is live.** Without it, a
Review that reaches a new node too early fails.

Prod's cluster is `rhema-prod-run-task-gke-c13cb80` in `us-central1-a`. The commands below use:

```bash
CLUSTER=rhema-prod-run-task-gke-c13cb80
ZONE=us-central1-a
PROJECT=rhema-507501
POOL=$(gcloud container node-pools list --cluster "$CLUSTER" --location "$ZONE" --project "$PROJECT" --format='value(name)')
```

## Turn it on for prod

The operator's act, in this order. Steps 1 and 2 need a quiet moment: no run `queued`, `provisioning` or
`running`. `docs/ops/worker-vm.md` § Apply a size change on prod, step 1, shows how to check.

**1. Deploy the change.** Build and pin the images as usual (`infra/PROD-BRINGUP.md` §2b). The worker carries
the safe start and the web image the new wording. The run-task image does not change, so `infra/k8s/apply.sh`
is not needed.

`pulumi preview --stack prod` must show the node pool as an **update (`~`)**: `nodeCount` removed,
`autoscaling` added with 0 and 1. **If it shows `+-` or `replace` on the node pool, stop.** The AppArmor loader,
the image pre-warmer and the worker select nodes by the pool's name, and a new pool would have a new one.

Besides the usual image changes, expect: the worker VM's template replaced and its group updated (one new
environment variable), and two new alert policies.

After the `up`, one node is still running and Reviews start as before.

**2. Upgrade to GKE 1.37.** Skip this if the cluster is already on 1.37.1-gke.3020000 or later. Check what is
offered, then upgrade the control plane, then the pool:

```bash
gcloud container get-server-config --location "$ZONE" --project "$PROJECT" --format='yaml(channels)'
VERSION=1.37.3-gke.1303000   # offered on REGULAR on 2027-01-02; take the current one
gcloud container clusters upgrade "$CLUSTER" --master --cluster-version="$VERSION" --location "$ZONE" --project "$PROJECT"
gcloud container clusters upgrade "$CLUSTER" --node-pool="$POOL" --cluster-version="$VERSION" --location "$ZONE" --project "$PROJECT"
```

- While a zonal control plane upgrades, nothing can launch. December's three upgrades took 9 to 10 minutes each.
- The pool upgrade deletes the node and makes a new one. A Review running on it would be lost, and "do not
  evict" does not protect it here.
- A control plane can't go back to an older minor version once the upgrade is final. To keep a way back, add
  `--control-plane-soak-duration=24h` (6 h to 7 days) to the first command. Until the soak ends, or
  `gcloud container clusters complete-control-plane-upgrade "$CLUSTER" --location "$ZONE"` ends it, the control
  plane still behaves as 1.36, so wait for that before the pool and step 3.
- Pulumi pins no GKE version on prod, so a later `up` leaves the upgrade alone.

**3. Turn on scale to zero, then change the profile. Keep this order:** the second command restarts the control plane,
and the restart is what makes the first one work.

```bash
gcloud container clusters update "$CLUSTER" --location "$ZONE" --project "$PROJECT" \
  --enable-cluster-scale-to-zero --cluster-scale-to-zero-delay=3h
gcloud container clusters update "$CLUSTER" --location "$ZONE" --project "$PROJECT" \
  --autoscaling-profile=optimize-utilization
```

The first command takes seconds and disturbs nothing. The second takes about 4½ minutes, and for about 15 seconds of
them the cluster's API answers only on and off. A Review that starts in those seconds could fail to launch, and the
rehearsal had none running at the time, so use a quiet moment. The profile also lets GKE remove an idle node about
9 minutes sooner, which matters little next to a 3-hour delay.

Three hours is the longest delay GKE allows. The same number is written in `packages/orchestrator/src/slo.ts`
(`SCALE_TO_ZERO_DELAY`), which decides which starts count as slow starts from zero. Change both together.

**4. Check it.**

| When | Check | Good |
| --- | --- | --- |
| At once | Both settings (§ Is it still on?) | `OPTIMIZE_UTILIZATION`, `delay: 10800s`, `enabled: true` |
| 3 hours and 10 minutes after the last Review | `kubectl get nodes` | `No resources found` |
| The next morning | Still empty, and no scale-up in the autoscaler's log | The system pods wait and do not bring a node back |
| The first Review | Time from Start to running; the log line `[node-ready] ready after N ms` from its `wait-for-node` container | Under 5 minutes, and the Review finishes |

## Is it still on?

Pulumi manages neither setting, so it can't report one missing. Check both after every GKE upgrade, after every
`up` that changes the cluster itself, and when the monthly bill for the node goes back to about $28:

```bash
gcloud container clusters describe "$CLUSTER" --location "$ZONE" --project "$PROJECT" \
  --format='yaml(autoscaling.autoscalingProfile,autoscaling.scaleToZeroConfig)'
```

With both on, and the 3-hour delay, it prints:

```
autoscaling:
  autoscalingProfile: OPTIMIZE_UTILIZATION
  scaleToZeroConfig:
    delay: 10800s
    enabled: true
```

With scale to zero off, the last line reads `enabled: false`. If it is off, do step 3 again. If the profile already
reads `OPTIMIZE_UTILIZATION`, set it to `balanced` first, because only a change restarts the control plane.

**This check can't tell whether the autoscaler has picked the setting up.** Only an empty pool can, or the
autoscaler's own status: `CandidatesPresent` once the node has been idle for a minute or two.

```bash
kubectl get configmap -n kube-system cluster-autoscaler-status -o jsonpath='{.data.status}' | grep -A4 scaleDown
```

**Both are on and the node still stays?** Ask the autoscaler why. Its log gives a reason for a node it wanted to
remove but could not:

```bash
gcloud logging read "resource.type=\"k8s_cluster\" AND resource.labels.cluster_name=\"$CLUSTER\" AND logName:\"cluster-autoscaler-visibility\" AND jsonPayload.noDecisionStatus.noScaleDown:*" \
  --project "$PROJECT" --freshness 1h --limit 5 --format='json(timestamp,jsonPayload)'
```

- **No entry:** the autoscaler is not considering the node at all. The likeliest cause is that the control plane has
  not restarted since the setting was turned on. Change the profile to `balanced` and back.
- **`no.scale.down.node.pod.kube.system.unmovable`:** normal while a Review runs or the delay has not passed.

## A Review did not start

Two alerts lead here:

- **"sandbox pool cannot get a machine"**: GKE tried to add the node and failed. A Review is probably waiting
  right now, and it has until 15 minutes after its launch began.
- **"run failed to start"**: a Review waited 15 minutes and the worker failed it. The user has been refunded and
  told. Nothing more is owed to them.

A slow start that succeeds raises neither.

**1. Find out why.** Look at the pod, then the autoscaler:

```bash
gcloud container clusters get-credentials "$CLUSTER" --location "$ZONE" --project "$PROJECT"
kubectl get nodes; kubectl get jobs,pods -n runs; kubectl get events -n runs --sort-by=.lastTimestamp | tail -20
gcloud logging read "resource.type=\"k8s_cluster\" AND resource.labels.cluster_name=\"$CLUSTER\" AND logName:\"cluster-autoscaler-visibility\"" \
  --project "$PROJECT" --freshness 1h --limit 20 --format='json(timestamp,jsonPayload)'
```

| What you see | Meaning | Do |
| --- | --- | --- |
| No node, `scale.up.error.out.of.resources` | The zone has no `e2-medium` free | GKE keeps trying. If it lasts, see *Get a node by hand* |
| No node, `scale.up.error.quota.exceeded` | A project quota is full | Find what is using it. GKE may wait up to 30 minutes between tries |
| No node, no scale-up in the log | GKE does not think the pod fits, or autoscaling is off | `kubectl describe pod`, then `gcloud container node-pools describe "$POOL" …` |
| A node, pod in `Init:0/1` | `wait-for-node` is waiting for DNS or Google sign-in | Its log names which one. It gives up after 5 minutes |
| A node, pod refused for AppArmor | The loader has not run on this node yet | It retries every 12 to 15 seconds. If it goes on, check `kubectl -n kube-system get ds apparmor-loader` |
| No Job at all | The worker could not launch it | The "run launch failing" alert and `docs/ops/worker-vm.md` |

**2. Get a node by hand** if GKE won't:

```bash
gcloud container clusters resize "$CLUSTER" --node-pool="$POOL" --num-nodes=1 --location "$ZONE" --project "$PROJECT"
```

**3. Remove what a failed Review left.** Its Job can stay `Pending` for up to six hours and keeps asking GKE
for a node. If the pod does start, the api refuses it, because a failed run's credentials are revoked. Delete
only Jobs whose run is already `failed`:

```bash
kubectl delete job -n runs <job-name>
```

## Undo

**No deploy, about 5 minutes.** Turn the setting off, then put the profile back. Keep this order, for the same reason
as in step 3:

```bash
gcloud container clusters update "$CLUSTER" --location "$ZONE" --project "$PROJECT" --no-enable-cluster-scale-to-zero
gcloud container clusters update "$CLUSTER" --location "$ZONE" --project "$PROJECT" --autoscaling-profile=balanced
```

After the restart the waiting system pods bring a node back by themselves, and it stays.

**A node right now** (about 1½ minutes), before or instead of that:

```bash
gcloud container clusters resize "$CLUSTER" --node-pool="$POOL" --num-nodes=1 --location "$ZONE" --project "$PROJECT"
```

On its own this lasts only until the node has been idle for the delay. **Turning the setting off without the restart
does not change that**: in the rehearsal GKE still removed the idle node with the setting reading `enabled: false`.

**Lasting.** Remove `autoscale` from `STAGES.prod.runTaskCluster`, update its test, preview and `up`. The pool
again shows `~`, never `+-`. That also turns off the separate reading of slow starts. The safe start and the "do
not evict" mark can stay: they cost nothing on a node that is already up.

GKE 1.37 itself does not need undoing.

## Rehearse on a preview

A plain preview has a two-zone cluster with bigger nodes that never empties. Two preview-only keys give it
prod's shape. Prod and dev refuse both.

| Key | Value | Effect |
| --- | --- | --- |
| `rhema:runTaskPoolShape` | `prod` | One zone, one `e2-medium`, 40 GB, 0 to 1 nodes, read from the prod stage fact |
| `rhema:gkeVersion` | a full version such as `1.37.3-gke.1303000` | Creates the control plane and the pool on that version |

**Set both before the first `up`.** The zone is fixed when a cluster is created, so adding
`runTaskPoolShape` later replaces the cluster.

From the repository root, with `N` the PR number and the images pinned as in `infra/pulumi/README.md` § Preview
preparation:

```bash
preview() { node scripts/live/preview-stack.mjs "$@"; }
preview config "pr-$N" rhema:workerRuntime gce                    # prod's worker, on its VM
preview config "pr-$N" rhema:runTaskPoolShape prod
preview config "pr-$N" rhema:gkeVersion 1.37.3-gke.1303000
preview preview "pr-$N" && preview up "pr-$N"

CLUSTER=$(preview output "pr-$N" gkeCluster)
gcloud container clusters get-credentials "$CLUSTER" --location us-central1-a --project rhema-507501
POOL=$(gcloud container node-pools list --cluster "$CLUSTER" --location us-central1-a --project rhema-507501 --format='value(name)')
PROJECT=rhema-507501 STACK="pr-$N" RUN_TASK_NODEPOOL="$POOL" \
  RUN_TASK_IMAGE="<the pinned run-task image>" APPARMOR_LOADER_IMAGE="<the loader image prod runs>" ./infra/k8s/apply.sh

gcloud container clusters update "$CLUSTER" --location us-central1-a --project rhema-507501 \
  --enable-cluster-scale-to-zero --cluster-scale-to-zero-delay=1m
gcloud container clusters update "$CLUSTER" --location us-central1-a --project rhema-507501 \
  --autoscaling-profile=optimize-utilization
```

Run `apply.sh` while the first node is still up, because it waits for the AppArmor loader to roll out. With a
one-minute delay the pool is empty about 4 minutes after a Job ends, which saves hours of waiting. The weekly
slow-start reading assumes three hours, so ignore it on a preview.

**2027-01-02 on `pr-460`** (`docs/build/reports/2027-01-02_R8COST.3-rehearsal/rehearsal.md`):

| To show | Result |
| --- | --- |
| The pool empties with only system pods and DaemonSets left, and stays empty | Yes, once the control plane had restarted. Empty for 30 minutes with nine system pods waiting |
| Five starts from zero, each under 5 minutes | Yes: 1 min 47 s to 3 min 31 s from Job to run container |
| Two Jobs started together share the one node | Yes |
| A Job that runs longer than the delay keeps its node | Yes: 12 minutes with a 1-minute delay |
| On a new node the egress rules hold from the first second | Yes |
| The undo brings a node back and keeps it | Yes, in about 5 minutes, but only with the restart |
| One real Review finishes | **No.** It started, then the model provider refused the preview's key. Cost $0. Owed in D-R8COST.3-1 |

Before the next real Review on a preview, make sure the preview's key works.

Teardown is `destroy`, the orphan sweep, then `rm`, as for every preview.

## Not verified yet

- **A real Review from an empty pool to delivery** (D-R8COST.3-1).
- **The "sandbox pool cannot get a machine" alert.** Its filter has never met a real error. The
  rehearsal tried twice to cause one and GKE gave none.
- Whether a GKE upgrade keeps the two settings. A Pulumi refresh and preview left both alone and planned no change.
- How a pool upgrade behaves with a maximum of one node, or with none.
- Whether scale to zero can be turned on during a control-plane soak. This runbook assumes not.
- Whether a running autoscaler picks the setting up by itself after longer than the 37 minutes the rehearsal waited.
  The restart finding comes from one cluster.
- What a Review that is already running notices when the control plane restarts.
