# R8COST.3 rehearsal: an on-demand sandbox node on a preview (2027-01-02)

**Result.** The sandbox pool empties by itself and comes back on demand, but the cluster setting does nothing until the
control plane restarts, which the plan did not have. The same holds for the undo. **No Review was delivered.** The one
real Review started from zero nodes and then failed in its first phase, because the model provider refused the
preview's key. It cost $0.

**Setup.** Preview stack `pr-460`, app images built from `69b702a3`, in prod's shape: one zone, one `e2-medium` with
40 GB, 0 to 1 nodes, the worker on its `e2-micro` VM, GKE 1.37.3-gke.1303000, and the run image prod runs. Times are
UTC. The test Jobs are the real manifest from `buildRunTaskJobManifest`, with the main command replaced by a network
probe that makes no model call.

**Authority.** Operator, 2027-01-02: "yes, yes, and yes", including one real Review on a test copy for $3 at most
(`GD-SANDBOX-DEMAND.R8`).

## 1. Does the pool empty by itself, and stay empty?

**The setting has no effect until the control plane restarts.**

| Time | Setting | Profile | Control plane restarted since the setting changed? | The idle node |
| --- | --- | --- | --- | --- |
| 09:18 to 09:55 | on | default | **no** | Never considered for removal in 37 minutes, with delays of 0 s and 1 min |
| 09:59 to 11:32 | on | `optimize-utilization` | yes | Removed every time |
| 11:36 to 11:51 | on | default | yes | Considered 72 s after its last Job ended |
| 11:51 to 11:56 | **off** | default | **no** | **Removed anyway**: decided 11:54:39, gone 11:56:33 |
| 12:01 to 12:09 | off | `optimize-utilization` | yes | Came back by itself and stayed |

Changing the profile is what restarted the control plane each time. At 11:48 the setting was also turned off for 100
seconds and on again, and the autoscaler's status did not change.

**A wrong turn, kept for the record.** After the first change GKE's log said the node was 54% used (`cpuRatio: 54`)
with only system pods and DaemonSets on it. That looked like the cause, because the default profile skips nodes that
are more than half used. The third row rules it out.

**How sure is this?** It is one cluster, and each row but the second was seen once. Google's pages don't mention it.

**How long it takes**, with the delay at 1 minute:

| Last Job ended | Profile | Removal decided | VM deleted | From Job end to VM gone |
| --- | --- | --- | --- | --- |
| 10:23:22 | `optimize-utilization` | 10:25:48 | 10:27:41 | 4 min 19 s |
| 10:30:22 | `optimize-utilization` | 10:32:31 | 10:34:25 | 4 min 3 s |
| 10:38:58 | `optimize-utilization` | 10:41:15 | 10:43:08 | 4 min 10 s |
| 10:46:28 | `optimize-utilization` | 10:48:44 | 10:50:37 | 4 min 9 s |
| 10:54:03 | `optimize-utilization` | 10:56:22 | 10:58:16 | 4 min 13 s |
| 11:43:26 | default | 11:54:39 | 11:56:33 | 13 min 7 s |

The first five came with no cluster change between them. The pool emptied eight times in all: the first at
10:03:23, and once more at 11:36 while a profile change was running. The default profile waits 10 minutes before it
removes an idle node, which is the whole difference in the last row.

**System pods do not bring a node back.** The pool stayed at zero for 30 minutes while nine system pods waited, and GKE
logged no scale-up. With scale to zero off they do bring one back: at 09:16:04, before it was turned on, and at
12:01:24, after the undo.

## 2. Five starts from zero

Seconds after the Job was created. Start 1 is the second of two Jobs created together.

| | 1 | 2 (real Review) | 3 | 4 | 5 |
| --- | --- | --- | --- | --- | --- |
| Job created | 10:07:51 | 10:28:31 | 10:35:08 | 10:43:44 | 10:51:13 |
| Node requested | 1 | 1 | 1 | 1 | 2 |
| Node joined the cluster | 85 | 39 | 67 | 48 | 61 |
| Node ready | 114 | 53 | 93 | 67 | 79 |
| Image pull begins | 168 | 71 | 145 | 99 | 109 |
| Image pulled | 200 | 89 | 202 | 126 | 143 |
| `wait-for-node` held the run for | **9.0 s** | **14.7 s** | 0.5 s | 0.3 s | 0.7 s |
| Run container started | **211** | **107** | **207** | **141** | **147** |

- Start 4 had an extra 13-second probe before `wait-for-node`, so its wait was mostly over when it began.
- On the node that was already up (09:39:43), the run container started 3 seconds after its Job and `wait-for-node`
  took 0.7 s.
- **AppArmor refused none of these five.** It did refuse one on a later start (11:42:56, "profile not found"), because the
  image was pulled before the loader had run. The container started on the retry 13 seconds later, and that Job finished.
- GKE added a node on all ten tries of the day.

## 3. Two Jobs at once

Both Jobs of start 1, created a second apart, went to one node. GKE asked for one node. They ran at the same time.

## 4. A Job longer than the delay

The second Job ran for 12 minutes (10:11:22 to 10:23:22) with a 1-minute delay, under the `optimize-utilization`
profile. The node stayed, and removal was decided 2 min 26 s after the Job ended.

## 5. The network in a new node's first seconds

Three Jobs ran the probe as their **first** container, before `wait-for-node`, on three new nodes (starts 1 and 4, and
the node from § 9). The first try began about 0.15 s after the container started, and the probe repeated for 12 seconds.
Every other probe Job repeated it from its run container's first moment.

| | Result |
| --- | --- |
| Public internet: four addresses by number, one site by name | **Never reached, in any of more than 50 rounds** |
| The egress proxy | Answered from the first round |
| DNS, and so Google sign-in, Cloud Storage and the api | Not working for at least the first 10 seconds on all three nodes. All fine once `wait-for-node` had passed |

**Is it the rules, or only the missing route?** Both hold. The sandbox network has no route to the internet, so the
public tries would fail without any rules. To test the rules alone, a control Job ran on the same new node, in a
namespace without them, alongside the sandbox Job's run container. It reached two internal test addresses in all 10
rounds. The sandbox Job reached neither in any of its 9 rounds, from 0.1 s after its first container started.

## 6. The real Review

- Run sheet: quick, base tier, 80 words, cap 834 credits. Read back from the serving revision before the start:
  `MAX_USD_PER_RUN=3`.
- Clicked 10:28:28, Job created 10:28:31, run process up 10:30:18, run `running` 10:30:21: **1 min 53 s**.
- Failed 10:30:22 with `research_preflight_failed`. All four checks at the start of the first phase got HTTP 401 from
  the model provider. That is the preview's key, not the sandbox: the checks went out through the proxy and the
  provider answered them.
- **Cost: $0.** No usage was recorded and the 834 held credits were released.
- It was not tried again. The approval was for one. The preview's key was destroyed at 10:33:07.
- **Not shown:** a Review that runs its phases and delivers on a node that came from zero.

**What a user sees while there is no machine.** By default, only "Running" under the title and "A review run is
reading the frozen draft — editing is locked until it finishes" (`default-page-while-waiting.png`, taken during the real
wait). The line "Getting a machine ready. This can take up to 5 minutes. Nothing has been charged yet." was in the page,
but in the Timeline tab of the right-hand panel, which starts closed. `waiting-line-simulated.png` shows that tab on the
deployed build. **It is simulated**: the run had already failed, so its state was changed in the browser.

**The worker's memory**, from the VM's own metrics: 485 to 610 MiB of 967 in use, about 500 when idle and about
600 after the launches. It was higher (904 MiB) only in the first minute after the VM booted. Nothing was swapped in.

## 7. The "no machine" alert

**Unproven.** No real autoscaler error could be caused, so the filter never had one to match.

| Try | What GKE did |
| --- | --- |
| A pod that asks for 16 CPUs | Decided it would not help to add a node (`no.scale.up.mig.skipped`). That is not an error, and the alert is right to ignore it |
| The preview's own node account disabled, pool resized to 0 | Made the node anyway |

What is known: the filter's log, cluster and result fields match real entries (18 scaling results, all without an
error). The project's last 30 days hold no `scale.up.error.*` entry either. The names come from Google's documentation.

## 8. The check that both settings are on

```
$ gcloud container clusters describe <cluster> --location us-central1-a --project <project> \
    --format='yaml(autoscaling.autoscalingProfile,autoscaling.scaleToZeroConfig)'
autoscaling:
  autoscalingProfile: OPTIMIZE_UTILIZATION
  scaleToZeroConfig:
    delay: 10800s
    enabled: true
```

That is prod's 3-hour delay, set for a moment to read it. A one-minute delay prints `60s`. With scale to zero off, the
last line reads `enabled: false`. The output shows what was asked for, not what the autoscaler is doing (§ 1).

A Pulumi refresh and a preview with both settings on, and no node, showed 225 resources unchanged.

## 9. Undo

| Step | Time |
| --- | --- |
| Setting off, from an empty pool | 1 s |
| Resize to one node | Node ready 86 s after the undo began (11:29:06 to 11:30:32) |
| Setting off, then the profile changed | 4 min 28 s (11:57:24 to 12:01:52). The waiting system pods asked for a node at 12:01:24 and it joined by 12:02:13 |

- **Turning the setting off is not enough.** See the fourth row in § 1. It needs the restart.
- After the restart the node stayed for 7 minutes with nothing to run, under the profile that removes an idle node after
  about 4. It was then removed by hand for § 7, and the system pods brought another back within a minute.
- The restart here was a change to `optimize-utilization`. The runbook's undo changes it back to `balanced`. That change
  took 4 min 37 s when it was made at 11:32:42.
- **The cluster's API during a profile change**, asked once a second: failures on and off for 15 s (11:36:23 to 11:36:38)
  the first time and 17 s (12:00:58 to 12:01:15) the second. No Job was running during a change, so what a running
  Review would notice is untested.

## Cost and teardown

- **Cloud: about $2**, an estimate from list prices (about $0.55 an hour, most of it the database, from 09:03 until the
  billed parts were gone by about 12:30, and 6 minutes of Cloud Build). The bill was not out yet. **Model use: $0.**
- **Teardown.** `destroy` began at 12:15:23 and finished at 13:26:03 on the sixth try. Google holds a subnet for an
  hour or so after the Cloud Run services on it are gone, and only things that cost cents a month were left during that wait.
  The stack was then removed.
- **Nothing is left.** The orphan sweep reported `CLEAN`. A second listing by the name `pr-460` found nothing in 38 kinds
  of resource, among them clusters, VMs, disks, databases, buckets, secrets, service accounts, custom roles, IAM
  bindings, alert policies, images and networks. Three more kinds could not be listed because their APIs are off
  in the project (Cloud Scheduler, Cloud Tasks, KMS), so nothing can exist there.
- The project's IAM bindings and its enabled APIs match the lists taken before the start. The shared CI sweep role was
  imported into this stack's state only, taken out before `destroy`, and still exists.
