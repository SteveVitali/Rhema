# Egress-proxy runbook (ADR-138 posture, authored 2026-11-29; ADR-122 history below)

**Current source posture (ADR-138, `GD-COST-TRIM.R7`):** prod runs **one** egress-proxy VM in a
regional MIG on the **direct-ip** frontend — no internal load balancer. The instance template
pins a reserved internal Address (`proxy-ip`, Pulumi output `proxyIpAddress`), so the address
survives autoheal and template rolls. The worker (`ANTHROPIC_BASE_URL`) and the api
(`EGRESS_PROXY_URL`) **self-wire** to it; `rhema:proxyBaseUrl` is deliberately unset in
`Pulumi.prod.yaml`. This is authored source, not a live read: confirm the stack outputs and the
applied `pulumi up` before relying on an address below.

## Current invariants (fail-closed)

- `egressProxyFrontend: "direct-ip"` requires `egressProxyIpPin: true` and
  `egressProxyTargetSize: 1`. `compute.ts` throws at eval time on an unpinned direct-ip shape;
  `stages.test.ts` pins the cross-stage invariant.
- A pinned template rolls by **RECREATE** (`maxSurgeFixed: 0`, `maxUnavailableFixed: 3`, no proactive zone
  redistribution): the
  old VM is deleted, which frees the IP, and its replacement takes the same IP. Expect a
  ~2–4 min egress gap on every template change (image repin, metadata change). Schedule proxy
  image bumps when no runs are in flight.
- **An instance loss is an outage until autoheal** (TCP:8443 check, 10 s interval, 60 s
  initial delay). The 2026-10-24 drill measured ~4 min to a healthy replacement. Runs that
  need the provider during that window fail (fail-closed: they never leak to the internet).
- Never hand-edit the MIG to size 2 on this frontend: a second instance cannot take the pinned IP
  (F-R6INF.1-1).

## Health / diagnosis (current posture)

```bash
# 1. The reserved address and its holder
pulumi stack output proxyIpAddress --stack prod
gcloud compute addresses list --project rhema-507501 --filter="name~rhema-prod-proxy-ip"
# 2. MIG membership / autoheal state
gcloud compute instance-groups managed list-instances <rhema-prod-proxy-mig-…> \
  --region us-central1 --project rhema-507501
# 3. Is the proxy answering? (in-VPC; an unauthenticated POST EXPECTS 403 missing proxy credential)
kubectl run proxy-probe --rm -i --namespace runs --image=curlimages/curl:8.10.1 \
  --restart=Never -- curl -sS --max-time 10 -o /dev/stdout -w "\nSTATUS %{http_code}\n" \
  -X POST http://<proxyIpAddress>:8443/v1/messages -H "content-type: application/json" -d '{}'
```

## Rollback to the ADR-122 ILB posture

`git revert` the ADR-138 proxy change (stage facts back to `ilb` / unpinned / size 2, plus the
`Pulumi.prod.yaml` comment) and `pulumi up`. Non-prod already self-wires to the VIP. On prod, either
leave `rhema:proxyBaseUrl` unset (self-wire to the new VIP) or set it to the new
`proxyVipAddress` output. The old VIP `10.8.16.7` is released by the ADR-138 `up`, so a
re-created VIP gets a new literal. The ADR-122 ordering (frontend first, repoint, then unpin and
grow) avoids a gap, at the cost of three `up`s.

## History: the ADR-122 ILB posture (2026-10-24 → the ADR-138 `up`)

Prod ran a **regional MIG of 2 ephemeral-NIC instances fronted by an internal passthrough
Network Load Balancer**. Consumers dialled the shared VIP. The rest of this section is that
era's runbook, kept for rollback and for the drill evidence.

### Recorded addresses (2026-10-24; prod, `rhema-507501` / `us-central1`)

These names and measurements belong to the recorded drill. Confirm current stack outputs and
resource membership before reusing an operational command; this document is not a new live read.

| thing | value | notes |
| --- | --- | --- |
| **Consumer endpoint (VIP)** | `http://10.8.16.7:8443` | `rhema:proxyBaseUrl` in `Pulumi.prod.yaml`; Pulumi output `proxyVipAddress`. Worker `ANTHROPIC_BASE_URL` + api `EGRESS_PROXY_URL` read it. |
| Forwarding rule | `rhema-prod-proxy-fr-7132756` | INTERNAL, TCP:8443, `allowGlobalAccess:false` |
| Backend service | `rhema-prod-proxy-be-d4327f7` | TCP, `balancingMode:CONNECTION`, `sessionAffinity:NONE`, connection drain 30s |
| Health check | `rhema-prod-proxy-health-51165b8` | TCP:8443, 10s interval / 5s timeout — shared by the LB verdict AND MIG autoheal |
| MIG | `rhema-prod-proxy-mig-34ea26a` | targetSize 2, regional (multi-zone), autoheal |
| Rollback address | `10.8.16.4` (`rhema-prod-proxy-ip-effec9d`) | **retained RESERVED, unused** — the pre-ILB direct path; do NOT delete until the post-soak cleanup update |

### Invariants (fail-closed)

- **`egressProxyTargetSize > 1` is legal only with the ILB frontend AND no `networkIP`
  pin** — `compute.ts` throws at eval time otherwise (`egressProxyFrontend:"ilb"` +
  `egressProxyIpPin:false`). Never hand-edit the MIG to size 2 without those facts.
- The VIP, never a NIC, is the stable endpoint. Instance IPs are ephemeral and change
  on every recreate (drill: `.9` → `.10`).
- Egress is fail-closed: if ALL proxy backends die, run pods lose provider egress
  (runs error; they never leak to the internet — the sandbox has no other route).
- Internal passthrough NLBs reject `portName` on the backend service and require
  `balancingMode:"CONNECTION"` — don't "fix" those fields back.

### Health / diagnosis

```bash
# 1. Are the backends healthy behind the VIP?
gcloud compute backend-services get-health rhema-prod-proxy-be-d4327f7 \
  --region us-central1 --project rhema-507501
#    → want: healthState HEALTHY per instance. (The `port: 80` field is a display
#      artifact of get-health for internal passthrough NLBs — the probe is TCP:8443.)

# 2. MIG membership / autoheal state
gcloud compute instance-groups managed list-instances rhema-prod-proxy-mig-34ea26a \
  --region us-central1 --project rhema-507501

# 3. Is the VIP answering? (in-VPC; unauthenticated EXPECTS 403 missing proxy credential —
#    an unexpected response needs proxy/auth/routing diagnosis)
kubectl run ilb-probe --rm -i --namespace runs --image=curlimages/curl:8.10.1 \
  --restart=Never -- curl -sS --max-time 10 -o /dev/stdout -w "\nSTATUS %{http_code}\n" \
  -X POST http://10.8.16.7:8443/v1/messages -H "content-type: application/json" -d '{}'
```

### Failure modes

- **One backend UNHEALTHY / instance lost**: nothing to do — traffic shifts to the
  survivor (measured ≤13s worst window in the 2026-10-24 drill; typically sub-health-
  interval) and autoheal re-creates (~4min to 2×HEALTHY). If autoheal doesn't trigger,
  check `gcloud compute operations` for stockout/quota and the health check above.
- **All backends down** (e.g., bad image rollout): run pods get connection errors on
  provider calls. Restore the reviewed known-good template/image through the deployment path.
  A rolling restart alone keeps the current template and is not an image rollback. If the
  whole ILB shape is implicated, see Rollback.
- **VIP not answering but backends HEALTHY**: check the forwarding rule still binds
  `proxyVipAddress` + `proxy-be`, and that the request came from same-region
  (`allowGlobalAccess:false`).

### Rollback

- **Consumer repoint only** (any time, incl. post-up-C): set
  `rhema:proxyBaseUrl: http://10.8.16.4:8443` in `Pulumi.prod.yaml` + `pulumi up` —
  BUT this only works while an instance actually holds `10.8.16.4`. Post-up-C NICs are
  ephemeral, so the reserved Address is the address *space* rollback, not a live path:
  to make it live again you must also restore `egressProxyIpPin:true` (template pin)
  so an instance binds it. Prefer the full code revert below.
- **Full revert** (post-C): `git revert` the R6INF.2 changes (stage facts +
  `proxyBaseUrl`) + `pulumi up` — restores pin+size-1 in one update. The `proxy-ip`
  reservation was never deleted, so the literal `10.8.16.4` stays valid.

### Soak / cleanup owed

`proxy-ip` (`10.8.16.4`) is retained RESERVED purely for the rollback window. After the
posture soaks (operator decides — suggest ≥1 week of green + one maintenance window),
a cleanup `up` may delete the Address and the `egressProxyIpPin` fact. Until then it must not
be deleted out-of-band — Pulumi owns it. Recheck current billing separately when deciding
the cleanup window.

### Drill procedure (repeat of the 2026-10-24 receipt)

`docs/build/reports/2026-10-24_proxy-ilb-drill/DRILL.md` — mint a bounded credential
exactly like `apps/api/src/claim-prepass.ts` (is_test workspace, cap, TTL, meterOnly),
run a 2s-cadence in-VPC probe against the VIP with an unallowlisted model (post-auth
`egress.denied` = green at $0 provider cost), `gcloud compute instances delete` one
backend, observe probe continuity + autoheal to 2×HEALTHY, revoke the credential.
