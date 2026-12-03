// JOURNEY.1 (REQ-SPEC-29; ADR-020) — adopt the hand-created journey-mailbox resources (2026-09-30)
// into IaC:
//   • rhema-journeys@…iam.gserviceaccount.com — the Gmail DWD service account the journey mailbox
//     client signs JWTs through (it holds NO key; the caller's identity signs via IAM Credentials).
//   • gmail.googleapis.com — the readonly API the DWD token reads.
//   • roles/iam.serviceAccountTokenCreator for the CI Workload-Identity principal — so the nightly
//     journey workflow (github-pool WIF, repo-attribute principalSet) can mint the signJwt token.
// `import:` adopts the pre-existing resources without replacement; the IAMMember grants are
// member-level (never authoritative over the role — the operator's own binding is untouched).

import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";

export interface JourneysArgs {
  /** the concrete GCP project id (`rhema-507501`) — `import:` ids need plain strings, not Outputs. */
  readonly project: string;
  /** the GitHub repo the CI WIF principalSet is scoped to (`<org>/<repo>`). */
  readonly ciRepository: string;
}

export function createJourneys(args: JourneysArgs): void {
  const journeysSa = new gcp.serviceaccount.Account(
    "rhema-journeys-sa",
    {
      accountId: "rhema-journeys",
      displayName: "Rhema journeys — test@rhema.tools mailbox reader (JOURNEY.1)",
      description:
        "Keyless Gmail-DWD reader for the browser-journey harness: signJwt only; no exported key ever.",
    },
    {
      import: `projects/${args.project}/serviceAccounts/rhema-journeys@${args.project}.iam.gserviceaccount.com`,
      // OPS.1 (live finding — the dev destroy tried to delete the SHARED mailbox SA): every
      // journeys resource is adopted operator infrastructure, not stack-owned — DWD binds to the
      // SA's numeric unique_id, so a delete+recreate silently breaks the prod/CI mailbox. Retain
      // all four on any stack teardown.
      retainOnDelete: true,
    },
  );

  // The CI principal: github-pool's repo-attribute principalSet resolves the project NUMBER lazily.
  const proj = gcp.organizations.getProjectOutput({ projectId: args.project });
  // gmail.googleapis.com was enabled by hand 2026-09-30. Service create on an already-enabled API is
  // an idempotent no-op (services.enable returns success), so the first `up` adopts it into state
  // without an import id; disableOnDestroy protects teardown either way.
  new gcp.projects.Service(
    "journey-gmail-api",
    { service: "gmail.googleapis.com", disableOnDestroy: false },
    { retainOnDelete: true },
  );
  new gcp.serviceaccount.IAMMember(
    "ci-journeys-token-creator",
    {
      serviceAccountId: journeysSa.name,
      role: "roles/iam.serviceAccountTokenCreator",
      member: pulumi.interpolate`principalSet://iam.googleapis.com/projects/${proj.number}/locations/global/workloadIdentityPools/github-pool/attribute.repository/${args.ciRepository}`,
    },
    { retainOnDelete: true },
  );

  // R6DEP.4 — the env-gap legs' DB read pool. `secrets.JOURNEY_DATABASE_URL` binds a prod DSN
  // whose host is the VPC-PRIVATE Cloud SQL IP (10.46.0.3) — unreachable from a GitHub-hosted
  // runner, and cloud-sql-proxy can't carry it (it dials the instance IP directly — private-IP
  // instances are unreachable off-VPC, verified on dispatch 41007476023). The workflow instead
  // runs `gcloud compute start-iap-tunnel` + `ssh -L 15433:10.46.0.3:5432 journeys-ci@<proxy>`
  // under the federated WIF credentials, which needs `iap.tunnelResourceAccessor` (IAP TCP) and
  // `compute.instances.list/get` (rolling MIG name discovery). The `journeys-ci` account is a
  // metadata ssh-keys entry on the proxy template — no OS Login, no key install at runtime.
  new gcp.projects.IAMMember(
    "ci-journeys-iap-tunnel",
    {
      project: args.project,
      role: "roles/iap.tunnelResourceAccessor",
      member: pulumi.interpolate`principalSet://iam.googleapis.com/projects/${proj.number}/locations/global/workloadIdentityPools/github-pool/attribute.repository/${args.ciRepository}`,
    },
    { retainOnDelete: true },
  );
  new gcp.projects.IAMMember(
    "ci-journeys-compute-viewer",
    {
      project: args.project,
      role: "roles/compute.viewer",
      member: pulumi.interpolate`principalSet://iam.googleapis.com/projects/${proj.number}/locations/global/workloadIdentityPools/github-pool/attribute.repository/${args.ciRepository}`,
    },
    { retainOnDelete: true },
  );

  // Preview-cost hygiene (2026-11-17 finding — the merged pr-385 preview sat ~$400+/mo of
  // GKE/AlloyDB/LB/NAT until teardown ran late): the nightly preview-orphan-sweep workflow lists
  // every resource class a leaked `pr-<n>` stack leaves behind, so the CI principal needs a
  // read binding per class (compute.viewer above already covers instances/networks/addresses/
  // forwarding rules/routers). Read-only list grants — no object/secret read, no mutation.
  const sweepViewerRoles = [
    "roles/container.viewer", // GKE clusters list
    "roles/cloudsql.viewer", // Cloud SQL instances list
    "roles/alloydb.viewer", // AlloyDB clusters list
    "roles/redis.viewer", // Memorystore instances list
    "roles/run.viewer", // Cloud Run services + jobs list
    "roles/artifactregistry.reader", // repositories list
  ];
  for (const role of sweepViewerRoles) {
    new gcp.projects.IAMMember(
      `ci-preview-sweep-${role.replace(/^roles\//, "").replace(/\./g, "-")}`,
      {
        project: args.project,
        role,
        member: pulumi.interpolate`principalSet://iam.googleapis.com/projects/${proj.number}/locations/global/workloadIdentityPools/github-pool/attribute.repository/${args.ciRepository}`,
      },
      { retainOnDelete: true },
    );
  }

  // 313_R6FIX.42 — `storage.buckets.list` rides no predefined viewer role (2026-11-23: the
  // nightly sweep's gcs-bucket arm 403'd — the object-viewer grant gives object reads, not the
  // project-level list; the admin role carries it and is far too broad), so the grant is a
  // one-permission custom role.
  const sweepBucketsList = new gcp.projects.IAMCustomRole("ci-preview-sweep-buckets-list", {
    project: args.project,
    roleId: "ciPreviewSweepBucketsList",
    title: "CI preview-sweep — bucket list",
    description:
      "Least-privilege grant for the nightly preview-orphan-sweep gcs-bucket arm " +
      "(scripts/live/preview-orphan-sweep.mjs): project-level bucket names only — no object access.",
    permissions: ["storage.buckets.list"],
  }, {
    // R8COST.1 (live finding, pr-446 2026-12-03): the role is PROJECT-global — every preview `up`
    // adopts it into that stack's state, so without this a preview `destroy` deletes the role the
    // prod/CI binding below names (the nightly sweep's bucket-list arm then 403s until prod's next
    // `up` undeletes it). Retained like every other journeys resource.
    retainOnDelete: true,
  });
  new gcp.projects.IAMMember(
    "ci-preview-sweep-buckets-list",
    {
      project: args.project,
      role: sweepBucketsList.name,
      member: pulumi.interpolate`principalSet://iam.googleapis.com/projects/${proj.number}/locations/global/workloadIdentityPools/github-pool/attribute.repository/${args.ciRepository}`,
    },
    { retainOnDelete: true },
  );

  // The operator who drives local Stage-B legs with `gcloud auth application-default` needs the same
  // grant (the hand binding exists already — declared here so state and reality agree; the member
  // string matches the stored form exactly so adoption does not drift).
  new gcp.serviceaccount.IAMMember(
    "operator-journeys-token-creator",
    {
      serviceAccountId: journeysSa.name,
      role: "roles/iam.serviceAccountTokenCreator",
      member: "user:14SteveVitali@gmail.com",
    },
    { retainOnDelete: true },
  );
}
