// The live `JobLauncher` binding (D-P0.08-1): launch one two-uid run-task Job per run into the GKE sandbox
// node pool (§12.4 step 4). The pod starts as uid `harness`, needs `CAP_SYS_ADMIN` for the scoped-subagent
// mount/unshare kernel isolation, runs a read-only root FS with writable tmpfs, and pulls the DIGEST-PINNED
// run-task image. The per-run run token + proxy credential are delivered to the harness through a per-run k8s
// Secret mounted 0400 at a harness-only path — NEVER the agent's env (REQ-SPEC-10/11); the agent process is
// launched by the harness with a scrubbed env (@rhema/run-task bootstrap).
//
// The manifest construction is PURE (`buildRunTaskSecretManifest` / `buildRunTaskJobManifest`) and unit-tested;
// the launcher is the thin two-call shell (create Secret, create Job) over injectable k8s API surfaces so the
// wiring is testable with fakes. The live binding loads the default in-cluster/kubeconfig via `@kubernetes/client-node`.

import type { JobLauncher, JobSpec } from "@rhema/orchestrator";
import { nodeReadyCommand } from "./node-ready.js";

/** The two-uid image contract (ledger M11): harness holds the token; the agent runs the SDK with no secrets. */
export const HARNESS_UID = 10001;
/** The harness group. The per-run Secret is group-owned by it (pod `fsGroup`) + mode 0440, so the harness (its
 *  primary gid, after the entrypoint's `setpriv --regid 10001 --clear-groups`) can read the token while the
 *  agent (gid 10002, groups cleared) cannot. Without `fsGroup` the Secret is root:root 0400 → EACCES for uid
 *  10001 (surfaced live P0.15e). */
export const HARNESS_GID = 10001;
export const AGENT_UID = 10002;
export const AGENT_GID = 10002;

/** Harness-only mount for the per-run secret (0400; the agent's setpriv drops the group that can read it). */
export const HARNESS_SECRET_MOUNT = "/var/run/rhema/harness";
export const RUN_TOKEN_FILE = "run-token";
export const PROXY_CREDENTIAL_FILE = "proxy-credential";

/**
 * SEC.3 — the Localhost AppArmor profile the run-task container launches under (infra/k8s/apparmor/
 * rhema-run-task), loaded on every sandbox-pool node by the apparmor-loader DaemonSet. Replaces the
 * DEF.1 Stage-B unconfinement (F-StageB-5): the default profile denied mount(2) outright, so the scoped
 * runner's unshare/tmpfs/binds could not apply; the committed profile allows exactly that sequence.
 */
export const RUN_TASK_APPARMOR_PROFILE = "rhema-run-task";

/** Static, deploy-provided config the launcher binds once (the per-run bits come from `JobSpec`). */
export interface GkeLauncherConfig {
  /** the k8s namespace run-task Jobs live in. */
  readonly namespace: string;
  /** the GKE node-pool label value the sandbox pool carries (`cloud.google.com/gke-nodepool`). */
  readonly sandboxNodePool: string;
  /** the Artifact Registry image repo the digest pins into (`<region>-docker.pkg.dev/<proj>/<repo>/run-task`). */
  readonly imageRepo: string;
  /** the internal run API base URL the harness calls (`API_INTERNAL_URL`). */
  readonly internalApiUrl: string;
  /** the egress-proxy base URL the sandbox's only egress route points at (`ANTHROPIC_BASE_URL`). */
  readonly proxyBaseUrl: string;
  /** the GCS bucket the harness materializes `/work` from (`OBJECTS_BUCKET`). */
  readonly objectsBucket: string;
  /** the writable config dir the harness writes the agent phase spec + hook socket to (`CLAUDE_CONFIG_DIR`;
   *  defaults to the `/config` tmpfs mount). No secret is written here — the agent reads its spec from it. */
  readonly configDir?: string;
  /** the Workload-Identity-bound k8s ServiceAccount name the pod runs as (annotated with the GSA). */
  readonly kubeServiceAccount: string;
  /** clean up a finished Job after this many seconds (defaults to 1 h). */
  readonly ttlSecondsAfterFinished?: number;
  /** hard wall-clock ceiling for a run pod (defaults to 6 h). */
  readonly activeDeadlineSeconds?: number;
  /**
   * Cloud Run → GKE auth (D-P0.15e-3). The always-on worker runs on Cloud Run, which has no in-cluster
   * kubeconfig — so `loadFromDefault()` finds nothing and the launcher cannot create Jobs. When BOTH of these
   * are set the launcher instead builds its KubeConfig from the GKE public endpoint + the cluster CA, and
   * authenticates with a FRESH GCE metadata OAuth token fetched per launch (the worker SA has
   * `roles/container.developer`). Left unset (an in-cluster Deployment or a local kubeconfig) → `loadFromDefault`.
   */
  readonly gkeEndpoint?: string;
  /** the cluster CA certificate, base64-encoded (GKE `masterAuth.clusterCaCertificate`). */
  readonly gkeCaData?: string;
  /**
   * SEC.3 — the container `appArmorProfile` override. Default: `{ type: "Localhost", localhostProfile:
   * "rhema-run-task" }` (RUN_TASK_APPARMOR_PROFILE). The `type` is the k8s enum value forwarded VERBATIM
   * from deploy config (`rhema:runTaskAppArmorType` → worker `RUN_TASK_APPARMOR_TYPE`), so a rollback to
   * the previous profile type is a config flip — never a code revert and never an enum literal here.
   */
  readonly appArmor?: { readonly type: string; readonly localhostProfile?: string };
}

/** A k8s name: lowercase alphanumeric + `-`, ≤63 chars, starting/ending alphanumeric (RFC 1123 label). */
export function kubeName(...parts: string[]): string {
  let name = parts
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "");
  if (name.length > 63) name = name.slice(0, 63);
  return name.replace(/-+$/, "");
}

/** The Job name for a run attempt. */
export function runJobName(spec: Pick<JobSpec, "runId" | "attempt">): string {
  return kubeName("run", spec.runId, `a${spec.attempt}`);
}

/** The per-run Secret name for a run attempt. */
export function runSecretName(spec: Pick<JobSpec, "runId" | "attempt">): string {
  return kubeName("run", spec.runId, `a${spec.attempt}`, "secrets");
}

/** A minimal typed k8s Secret manifest (structurally a `V1Secret`; the launcher casts at the API boundary). */
export interface KubeSecretManifest {
  readonly apiVersion: "v1";
  readonly kind: "Secret";
  readonly type: "Opaque";
  readonly metadata: { name: string; namespace: string; labels: Record<string, string> };
  readonly stringData: Record<string, string>;
}

/** A minimal typed k8s Job manifest (structurally a `V1Job`; the launcher casts at the API boundary). */
export interface KubeJobManifest {
  readonly apiVersion: "batch/v1";
  readonly kind: "Job";
  readonly metadata: { name: string; namespace: string; labels: Record<string, string> };
  readonly spec: Record<string, unknown>;
}

/** The stable label set on a run's Job + Secret (for the cleanup cron and observability). */
export function runLabels(spec: JobSpec): Record<string, string> {
  const labels: Record<string, string> = {
    "app.kubernetes.io/name": "run-task",
    "rhema.dev/run-id": kubeName(spec.runId),
    "rhema.dev/workspace-id": kubeName(spec.workspaceId),
    "rhema.dev/attempt": String(spec.attempt),
  };
  if (spec.projectId) labels["rhema.dev/project-id"] = kubeName(spec.projectId);
  return labels;
}

/** Build the per-run harness Secret carrying the run token + proxy credential (0400, harness-only). */
export function buildRunTaskSecretManifest(config: GkeLauncherConfig, spec: JobSpec): KubeSecretManifest {
  const stringData: Record<string, string> = {};
  if (spec.runToken) stringData[RUN_TOKEN_FILE] = spec.runToken;
  if (spec.proxyCredential) stringData[PROXY_CREDENTIAL_FILE] = spec.proxyCredential;
  return {
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: { name: runSecretName(spec), namespace: config.namespace, labels: runLabels(spec) },
    stringData,
  };
}

/**
 * R8COST.3 — tells the cluster autoscaler never to remove the node under a run pod. A Job pod is otherwise
 * evictable, and an evicted Review is a failed Review: the Job is never restarted.
 */
export const SAFE_TO_EVICT_ANNOTATION = "cluster-autoscaler.kubernetes.io/safe-to-evict";

/** The init container that waits for a new node's DNS and Workload Identity (node-ready.ts). */
export const NODE_READY_CONTAINER = "wait-for-node";

/** Build the two-uid run-task Job manifest for a run attempt. */
export function buildRunTaskJobManifest(config: GkeLauncherConfig, spec: JobSpec): KubeJobManifest {
  const name = runJobName(spec);
  const secretName = runSecretName(spec);
  // The deploy config `rhema:runTaskImageDigest` carries the full `repo@sha256:…` ref (the runbook's
  // pinning shape), while tests/specs pass the bare digest — accept both (an already-qualified ref is
  // used verbatim; double-qualifying produces an InvalidImageName pod, PRB.16 live finding).
  const image = spec.imageDigest.includes("@")
    ? spec.imageDigest
    : `${config.imageRepo}@${spec.imageDigest}`;
  const labels = runLabels(spec);
  const env: Array<{ name: string; value: string }> = [
    { name: "RUN_ID", value: spec.runId },
    { name: "RUN_ATTEMPT", value: String(spec.attempt) },
    { name: "WORKSPACE_ID", value: spec.workspaceId },
    { name: "API_INTERNAL_URL", value: config.internalApiUrl },
    { name: "ANTHROPIC_BASE_URL", value: config.proxyBaseUrl },
    // the harness materializes /work read-only from this GCS bucket (server-generated hydration manifest).
    { name: "OBJECTS_BUCKET", value: config.objectsBucket },
    // the harness writes the agent's phase spec + hook socket here (a writable tmpfs; NO secret — the agent
    // reads its spec from this dir). The harness fetches the RUN_SPEC token-authed (D-P0.15c-6), not from a file.
    { name: "CLAUDE_CONFIG_DIR", value: config.configDir ?? "/config" },
    // the harness reads the token + credential from the mounted files, NOT from env (REQ-SPEC-10).
    { name: "RUN_TOKEN_FILE", value: `${HARNESS_SECRET_MOUNT}/${RUN_TOKEN_FILE}` },
    { name: "PROXY_CREDENTIAL_FILE", value: `${HARNESS_SECRET_MOUNT}/${PROXY_CREDENTIAL_FILE}` },
  ];
  if (spec.projectId) env.push({ name: "PROJECT_ID", value: spec.projectId });

  // SEC.3 — Localhost confinement, not the DEF.1 unconfinement: `rhema-run-task` allows exactly the scoped
  // runner's sequence (propagation-private on /, the /work tmpfs overmount, the stash→scoped ro binds) and
  // denies every other mount — F-StageB-5's runtime-default denial is preserved for out-of-scope ops. The
  // profile is loaded on every sandbox node by the apparmor-loader DaemonSet; `type`/`localhostProfile` come
  // from deploy config so a rollback is a config flip, never a code revert. Both containers run under it.
  const appArmorProfile = config.appArmor
    ? {
        type: config.appArmor.type,
        ...(config.appArmor.localhostProfile
          ? { localhostProfile: config.appArmor.localhostProfile }
          : {}),
      }
    : { type: "Localhost", localhostProfile: RUN_TASK_APPARMOR_PROFILE };

  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name, namespace: config.namespace, labels },
    spec: {
      // The orchestrator (pg-boss retry + the reaper) owns retries; a launched pod runs its attempt once.
      backoffLimit: 0,
      ttlSecondsAfterFinished: config.ttlSecondsAfterFinished ?? 3600,
      activeDeadlineSeconds: config.activeDeadlineSeconds ?? 6 * 3600,
      template: {
        metadata: { labels, annotations: { [SAFE_TO_EVICT_ANNOTATION]: "false" } },
        spec: {
          restartPolicy: "Never",
          serviceAccountName: config.kubeServiceAccount,
          // group-own the mounted volumes by the harness group so the harness (primary gid 10001) can read the
          // per-run Secret (mode 0440); the agent (gid 10002, --clear-groups) cannot. Without this the Secret is
          // root:root 0400 and uid 10001 gets EACCES on the run token (surfaced live P0.15e).
          securityContext: { fsGroup: HARNESS_GID },
          // pin the pod to the isolated sandbox node pool (no Cloud NAT / no default route — REQ-ARCH-2).
          nodeSelector: { "cloud.google.com/gke-nodepool": config.sandboxNodePool },
          // R8COST.3 — the pool can be empty, so this pod may be first onto a new node: hold the harness back
          // until the node's DNS and Workload Identity answer. Same image (nothing else to pull), the harness
          // uid, the same AppArmor profile, no capabilities and no mounts, so it never sees the run's secrets.
          initContainers: [
            {
              name: NODE_READY_CONTAINER,
              image,
              imagePullPolicy: "IfNotPresent",
              command: nodeReadyCommand(
                [new URL(config.internalApiUrl).hostname, "storage.googleapis.com"],
                GCE_METADATA_TOKEN_URL,
              ),
              securityContext: {
                runAsNonRoot: true,
                runAsUser: HARNESS_UID,
                runAsGroup: HARNESS_GID,
                readOnlyRootFilesystem: true,
                allowPrivilegeEscalation: false,
                capabilities: { drop: ["ALL"] },
                appArmorProfile,
              },
            },
          ],
          containers: [
            {
              name: "run-task",
              image,
              // SLO.1 (§13.5 run-start lever) — pin IfNotPresent EXPLICITLY: the image is digest-
              // pinned, so a cached layer on the warm pool node is bytewise-identical and a re-pull
              // can only waste start latency (the pull is the dominant cold-start stage on a fresh
              // digest). The digest — never a mutable tag — is what pins correctness, so skipping
              // the re-pull loses nothing; k8s's tag-oriented default heuristic is irrelevant.
              imagePullPolicy: "IfNotPresent",
              env,
              // The distroless image (SEC.3) starts as ROOT under dumb-init ONLY so its pure-argv
              // entrypoint can drop root → harness (uid 10001) → agent (uid 10002) via setpriv, then
              // unshare/mount the scoped-subagent namespaces. Root is dropped immediately and does
              // nothing else (Dockerfile). Least-privilege here: drop ALL, then add back exactly the
              // caps the privilege-drop + mount isolation need.
              securityContext: {
                readOnlyRootFilesystem: true,
                appArmorProfile,
                capabilities: {
                  // SETUID/SETGID: the harness→agent uid drop (setpriv). SYS_ADMIN: unshare/mount the input-
                  // scoped subagent namespaces (§12.6). SYS_CHROOT: the scoped-runner chroot.
                  add: ["SETUID", "SETGID", "SYS_ADMIN", "SYS_CHROOT"],
                  drop: ["ALL"],
                },
                // SEC.3 (ADR-076): allowPrivilegeEscalation stays TRUE — explicitly, not load-bearing:
                // k8s makes the flag a NO-OP whenever the container holds CAP_SYS_ADMIN (the scoped
                // mount boundary needs it, so `false` is not an option anyway), and the ambient-cap
                // launch does not rely on exec-escalation — the privsep self-test's nnp leg proves the
                // ambient set survives execve under no_new_privs. The model's process still carries
                // --no-new-privs from its own setpriv drop, so the model sees nnp=1 regardless.
                allowPrivilegeEscalation: true,
              },
              volumeMounts: [
                { name: "harness-secrets", mountPath: HARNESS_SECRET_MOUNT, readOnly: true },
                { name: "work", mountPath: "/work" },
                { name: "config", mountPath: "/config" },
                { name: "tmp", mountPath: "/tmp" },
              ],
            },
          ],
          volumes: [
            // 0400, harness-only: the per-run token + credential. The agent uid drops the harness group (setpriv
            // --clear-groups) so it cannot read this even though the file exists in the pod.
            { name: "harness-secrets", secret: { secretName, defaultMode: 0o440 } },
            { name: "work", emptyDir: { medium: "Memory" } },
            { name: "config", emptyDir: { medium: "Memory" } },
            { name: "tmp", emptyDir: { medium: "Memory" } },
          ],
        },
      },
    },
  };
}

/** The minimal k8s BatchV1 surface the launcher uses (`@kubernetes/client-node` `BatchV1Api` satisfies it). */
export interface KubeBatchApi {
  createNamespacedJob(args: { namespace: string; body: unknown }): Promise<{ metadata?: { name?: string; uid?: string } }>;
}
/** The minimal k8s CoreV1 surface the launcher uses (`CoreV1Api` satisfies it). */
export interface KubeCoreApi {
  createNamespacedSecret(args: { namespace: string; body: unknown }): Promise<unknown>;
}

/**
 * `JobLauncher` over the k8s API. `launch` creates the per-run harness Secret, then the Job that mounts it, and
 * returns the created Job's id (name). Idempotency + fencing live upstream (the orchestrator rotates the attempt
 * and revokes the prior credential); a launch is one attempt.
 */
export class GkeJobLauncher implements JobLauncher {
  constructor(
    private readonly config: GkeLauncherConfig,
    private readonly batch: KubeBatchApi,
    private readonly core: KubeCoreApi,
  ) {}

  async launch(spec: JobSpec): Promise<{ jobId: string }> {
    const secret = buildRunTaskSecretManifest(this.config, spec);
    const job = buildRunTaskJobManifest(this.config, spec);
    await this.core.createNamespacedSecret({ namespace: this.config.namespace, body: secret });
    const created = await this.batch.createNamespacedJob({ namespace: this.config.namespace, body: job });
    return { jobId: created.metadata?.name ?? job.metadata.name };
  }
}

// --------------------------------------------------------- Cloud Run → GKE auth (metadata token, D-P0.15e-3)

/** The `KubeConfig.loadFromOptions` shape naming one cluster/user/context (built from the GKE endpoint + CA). */
export interface KubeConfigOptions {
  readonly clusters: Array<{ name: string; server: string; caData: string }>;
  readonly users: Array<{ name: string; token: string }>;
  readonly contexts: Array<{ name: string; cluster: string; user: string }>;
  readonly currentContext: string;
}

/** GCE/Cloud Run metadata token endpoint (the worker SA's OAuth access token; header `Metadata-Flavor: Google`). */
export const GCE_METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

/**
 * Build the `loadFromOptions` config for the GKE cluster: the endpoint (https-prefixed if bare), the base64 CA,
 * and the bearer token. PURE — unit-tested without the k8s client. The token is short-lived, so the launcher
 * rebuilds this per launch with a fresh metadata token (below).
 */
export function buildGkeKubeConfigOptions(input: { endpoint: string; caData: string; token: string }): KubeConfigOptions {
  const server = /^https?:\/\//.test(input.endpoint) ? input.endpoint : `https://${input.endpoint}`;
  const name = "rhema-gke";
  return {
    clusters: [{ name, server, caData: input.caData }],
    users: [{ name, token: input.token }],
    contexts: [{ name, cluster: name, user: name }],
    currentContext: name,
  };
}

/** The minimal `fetch` the metadata-token call needs (global `fetch` satisfies it; injected for tests). */
export type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Fetch a fresh OAuth access token for the runtime service account from the GCE/Cloud Run metadata server.
 * Called per launch so an expired token never breaks a long-lived worker. `fetchImpl` is injected for tests.
 */
export async function fetchGceMetadataAccessToken(fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<string> {
  const res = await fetchImpl(GCE_METADATA_TOKEN_URL, { headers: { "Metadata-Flavor": "Google" } });
  if (!res.ok) throw new Error(`k8s-launcher: GCE metadata token fetch failed ${res.status}`);
  const body = (await res.json()) as { access_token?: string };
  if (!body.access_token) throw new Error("k8s-launcher: GCE metadata token response had no access_token");
  return body.access_token;
}

/** GCE/Cloud Run metadata OIDC identity endpoint (the runtime SA's ID token; `audience` = the target service). */
export const GCE_METADATA_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";

/**
 * Mint an OIDC ID token for the runtime service account with `audience` = the target service's root URL —
 * the credential an invoker-gated Cloud Run service expects (`Authorization: Bearer`). Called per hop:
 * the metadata server is link-local, and the token is short-lived, so no refresh machinery is needed.
 * The identity endpoint returns the JWT as a plain-text body (unlike the JSON token endpoint).
 */
export type TextFetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export async function fetchGceMetadataIdToken(
  audience: string,
  fetchImpl: TextFetchLike = fetch as unknown as TextFetchLike,
): Promise<string> {
  const url = `${GCE_METADATA_IDENTITY_URL}?audience=${encodeURIComponent(audience)}&format=full`;
  const res = await fetchImpl(url, { headers: { "Metadata-Flavor": "Google" } });
  if (!res.ok) throw new Error(`k8s-launcher: GCE metadata identity fetch failed ${res.status}`);
  const idToken = (await res.text()).trim();
  if (!idToken) throw new Error("k8s-launcher: GCE metadata identity response had no token");
  return idToken;
}

/** GCE/Cloud Run metadata instance-id endpoint (the serving instance's stable id). */
export const GCE_METADATA_INSTANCE_ID_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/id";

/**
 * SEC.2 (Stage-B evidence) — the serving Cloud Run instance's metadata id, so a write-free live leg
 * can record WHICH instances served a request (`x-rhema-instance`). Resolves `undefined` off-GCP —
 * the caller's fallback (a boot UUID) still discriminates instances for the same purpose.
 */
export async function fetchGceMetadataInstanceId(
  fetchImpl: TextFetchLike = fetch as unknown as TextFetchLike,
): Promise<string | undefined> {
  try {
    const res = await fetchImpl(GCE_METADATA_INSTANCE_ID_URL, { headers: { "Metadata-Flavor": "Google" } });
    if (!res.ok) return undefined;
    const id = (await res.text()).trim();
    return /^[0-9]+$/.test(id) ? `cr-${id}` : undefined;
  } catch {
    return undefined; // no metadata server (local dev) — never fail boot over provenance
  }
}

/** The minimal `@kubernetes/client-node` surface the metadata launcher uses (the real module satisfies it). */
export interface KubeClientModule {
  KubeConfig: new () => {
    loadFromOptions(opts: KubeConfigOptions): void;
    makeApiClient(api: unknown): unknown;
  };
  BatchV1Api: unknown;
  CoreV1Api: unknown;
}

/**
 * A `JobLauncher` for the Cloud Run worker (D-P0.15e-3): per launch it fetches a FRESH metadata OAuth token,
 * builds a KubeConfig from the GKE endpoint + CA, and delegates to `GkeJobLauncher`. Rebuilding per launch (a
 * launch is once per run) sidesteps token expiry with no refresh machinery. The k8s module + the token fetcher
 * are injected so this is unit-testable with fakes.
 */
export class MetadataTokenGkeJobLauncher implements JobLauncher {
  constructor(
    private readonly config: GkeLauncherConfig & { gkeEndpoint: string; gkeCaData: string },
    private readonly k8s: KubeClientModule,
    private readonly fetchToken: () => Promise<string> = () => fetchGceMetadataAccessToken(),
  ) {}

  async launch(spec: JobSpec): Promise<{ jobId: string }> {
    const token = await this.fetchToken();
    const kc = new this.k8s.KubeConfig();
    kc.loadFromOptions(buildGkeKubeConfigOptions({ endpoint: this.config.gkeEndpoint, caData: this.config.gkeCaData, token }));
    const batch = kc.makeApiClient(this.k8s.BatchV1Api) as KubeBatchApi;
    const core = kc.makeApiClient(this.k8s.CoreV1Api) as KubeCoreApi;
    return new GkeJobLauncher(this.config, batch, core).launch(spec);
  }
}

/**
 * Construct a live `JobLauncher`. On Cloud Run (both `gkeEndpoint` + `gkeCaData` set — the worker's topology,
 * D-P0.15e-3) it uses `MetadataTokenGkeJobLauncher` (endpoint + CA + a per-launch metadata token). Otherwise
 * (an in-cluster Deployment or a local kubeconfig) it loads the ambient kubeconfig via `loadFromDefault`.
 * Dynamically imports `@kubernetes/client-node` so this package's pure tests never load the heavy client.
 */
export async function createGkeJobLauncher(config: GkeLauncherConfig): Promise<JobLauncher> {
  const k8s = await import("@kubernetes/client-node");
  if (config.gkeEndpoint && config.gkeCaData) {
    return new MetadataTokenGkeJobLauncher(
      { ...config, gkeEndpoint: config.gkeEndpoint, gkeCaData: config.gkeCaData },
      k8s as unknown as KubeClientModule,
    );
  }
  const kc = new k8s.KubeConfig();
  kc.loadFromDefault();
  const batch = kc.makeApiClient(k8s.BatchV1Api) as unknown as KubeBatchApi;
  const core = kc.makeApiClient(k8s.CoreV1Api) as unknown as KubeCoreApi;
  return new GkeJobLauncher(config, batch, core);
}
