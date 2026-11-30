// ADR-138 (2026-11-29, GD-COST-TRIM.R7 "#3–5 small cleanups") — the per-stack Artifact Registry
// cleanup policy set, as a PURE function so the keep/delete matrix is unit-tested
// (`image-cleanup.test.ts`) instead of inferred from a Pulumi resource literal.
//
// Why it changed: the BL-122 shape (2026-11-16/17) kept EVERY tagged version forever plus the 30
// most recent digests per package. Every deploy tags its images, so the prod repo still grew
// without bound (≈ 38 GB on 2026-11-29: ~430 tagged of ~535 versions, the oldest from 2026-09-17).
// The operator's 2026-11-29 ruling accepts that old rollback images go away as long as at least
// the 10 most recent versions per image survive.
//
// The shape (KEEP always wins over DELETE in Artifact Registry):
//   KEEP   `keep-recent-10`    the 10 most recent versions of every package (rollback depth);
//   KEEP   `keep-pinned`       every digest this stack's own config pins (`rhema:serviceImages`,
//                              `rhema:runTaskImageDigest`, `rhema:proxyImage`) in THIS repo — the
//                              deployed digests are never eligible, however old or untagged (prod's
//                              live api pin was an UNTAGGED version on 2026-11-29);
//   KEEP   `keep-out-of-band`  whole packages whose deployed digest is pinned outside Pulumi
//                              config (the apparmor-loader DaemonSet via `infra/k8s/apply.sh`; the
//                              ops-alert-catcher service) — small, so kept wholesale;
//   DELETE `delete-untagged-14d` untagged versions older than 14 days;
//   DELETE `delete-tagged-30d`   tagged versions older than 30 days.
// A version outside every KEEP is therefore deleted only after 14 (untagged) / 30 (tagged) days.

/** Packages whose deployed digest is pinned outside this stack's Pulumi config. */
export const OUT_OF_BAND_PACKAGES = ["apparmor-loader", "ops-alert-catcher"] as const;

export const KEEP_RECENT_VERSIONS = 10;
export const DELETE_UNTAGGED_AFTER = "1209600s"; // 14 days
export const DELETE_TAGGED_AFTER = "2592000s"; // 30 days

/** The structural subset of `gcp.types.input.artifactregistry.RepositoryCleanupPolicy` used here. */
export interface CleanupPolicy {
  id: string;
  action: "KEEP" | "DELETE";
  condition?: {
    tagState?: "TAGGED" | "UNTAGGED" | "ANY";
    olderThan?: string;
    packageNamePrefixes?: string[];
    versionNamePrefixes?: string[];
  };
  mostRecentVersions?: { keepCount: number };
}

const DIGEST_REF = /^[a-z0-9.-]+-docker\.pkg\.dev\/[^/]+\/([^/]+)\/[^@\s]+@(sha256:[0-9a-f]{64})$/;

/**
 * Artifact Registry caps each cleanup-policy prefix at 64 characters (`invalid prefix longer than
 * 64 characters`, live finding on the first prod apply, 2026-11-30). A full version name is
 * `sha256:` + 64 hex = 71, so the KEEP rule carries the 64-char prefix (`sha256:` + 57 hex):
 * still a unique match in practice, and it never widens beyond the pinned digests' own names.
 */
export const AR_PREFIX_MAX = 64;

/**
 * The `sha256:<hex>` version names among `refs` that live in `repositoryId` (Docker versions in
 * Artifact Registry are named by their manifest digest). Refs in other repos, tag refs and the
 * placeholder image are ignored — they are not versions this repo's policy can delete.
 */
export function pinnedDigests(
  repositoryId: string,
  refs: readonly (string | undefined)[],
): string[] {
  const out = new Set<string>();
  for (const ref of refs) {
    const m = ref ? DIGEST_REF.exec(ref.trim()) : null;
    if (m && m[1] === repositoryId) out.add(m[2]!);
  }
  return [...out].sort();
}

/** The repository's cleanup policy set for the given pinned image refs. */
export function imageCleanupPolicies(
  repositoryId: string,
  pinnedRefs: readonly (string | undefined)[],
): CleanupPolicy[] {
  const pinned = pinnedDigests(repositoryId, pinnedRefs);
  return [
    {
      id: "keep-recent-10",
      action: "KEEP",
      mostRecentVersions: { keepCount: KEEP_RECENT_VERSIONS },
    },
    ...(pinned.length > 0
      ? [
          {
            id: "keep-pinned",
            action: "KEEP" as const,
            condition: { versionNamePrefixes: pinned.map((d) => d.slice(0, AR_PREFIX_MAX)) },
          },
        ]
      : []),
    {
      id: "keep-out-of-band",
      action: "KEEP",
      condition: { packageNamePrefixes: [...OUT_OF_BAND_PACKAGES] },
    },
    {
      id: "delete-untagged-14d",
      action: "DELETE",
      condition: { tagState: "UNTAGGED", olderThan: DELETE_UNTAGGED_AFTER },
    },
    {
      id: "delete-tagged-30d",
      action: "DELETE",
      condition: { tagState: "TAGGED", olderThan: DELETE_TAGGED_AFTER },
    },
  ];
}
