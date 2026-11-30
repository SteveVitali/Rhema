// ADR-138 — the Artifact Registry cleanup matrix (`image-cleanup.ts`). The deployed digests must
// never be eligible for deletion: every digest the stack's own config pins is KEPT by version name,
// independently of tags, age or the most-recent window.

import { describe, it, expect } from "vitest";
import {
  imageCleanupPolicies,
  pinnedDigests,
  KEEP_RECENT_VERSIONS,
  OUT_OF_BAND_PACKAGES,
} from "./image-cleanup";

const D = (c: string) => `sha256:${c.repeat(64)}`;
const ref = (repo: string, pkg: string, digest: string) =>
  `us-central1-docker.pkg.dev/rhema-507501/${repo}/${pkg}@${digest}`;

describe("pinnedDigests — the deployed versions this repo's policy must keep", () => {
  it("extracts sha256 version names for refs in THIS repo only", () => {
    expect(
      pinnedDigests("rhema-prod", [
        ref("rhema-prod", "api", D("a")),
        ref("rhema-prod", "egress-proxy", D("b")),
        ref("rhema-dev", "api", D("c")), // another repo's version — not ours to keep or delete
        "us-docker.pkg.dev/cloudrun/container/hello", // the placeholder
        "us-central1-docker.pkg.dev/rhema-507501/rhema-prod/api:prod", // a tag ref, not a digest
        undefined,
        "",
      ]),
    ).toEqual([D("a"), D("b")]);
  });

  it("dedupes (the same digest pinned twice is one KEEP prefix)", () => {
    expect(
      pinnedDigests("rhema-prod", [
        ref("rhema-prod", "api", D("a")),
        ref("rhema-prod", "api", D("a")),
      ]),
    ).toEqual([D("a")]);
  });

  it("rejects a truncated digest (a short prefix could over-match other versions)", () => {
    expect(pinnedDigests("rhema-prod", [ref("rhema-prod", "api", "sha256:abc")])).toEqual([]);
  });
});

describe("imageCleanupPolicies — keep window + pins + out-of-band, then age-gated deletes", () => {
  const pins = [ref("rhema-prod", "api", D("a")), ref("rhema-prod", "run-task", D("e"))];
  const policies = imageCleanupPolicies("rhema-prod", pins);
  const byId = Object.fromEntries(policies.map((p) => [p.id, p]));

  it("keeps the 10 most recent versions of every package (operator: N ≥ 10)", () => {
    expect(KEEP_RECENT_VERSIONS).toBeGreaterThanOrEqual(10);
    expect(byId["keep-recent-10"]).toEqual({
      id: "keep-recent-10",
      action: "KEEP",
      mostRecentVersions: { keepCount: 10 },
    });
  });

  it("keeps every pinned digest by full version name", () => {
    expect(byId["keep-pinned"]?.action).toBe("KEEP");
    expect(byId["keep-pinned"]?.condition?.versionNamePrefixes).toEqual([
      D("a").slice(0, 64),
      D("e").slice(0, 64),
    ]);
    // No tag/age qualifier — a pinned digest is kept unconditionally.
    expect(byId["keep-pinned"]?.condition?.tagState).toBeUndefined();
    expect(byId["keep-pinned"]?.condition?.olderThan).toBeUndefined();
  });

  it("keeps the out-of-band-pinned packages wholesale (apparmor-loader DaemonSet, ops-alert-catcher)", () => {
    expect(byId["keep-out-of-band"]?.action).toBe("KEEP");
    expect(byId["keep-out-of-band"]?.condition?.packageNamePrefixes).toEqual([
      ...OUT_OF_BAND_PACKAGES,
    ]);
    expect(OUT_OF_BAND_PACKAGES).toContain("apparmor-loader");
  });

  it("deletes untagged after 14 d and tagged after 30 d — never without an age floor", () => {
    expect(byId["delete-untagged-14d"]?.condition).toEqual({
      tagState: "UNTAGGED",
      olderThan: "1209600s",
    });
    expect(byId["delete-tagged-30d"]?.condition).toEqual({
      tagState: "TAGGED",
      olderThan: "2592000s",
    });
    for (const p of policies.filter((x) => x.action === "DELETE")) {
      expect(p.condition?.olderThan, p.id).toMatch(/^\d+s$/);
      expect(p.condition?.versionNamePrefixes, p.id).toBeUndefined();
    }
  });

  it("omits the pin rule when the stack pins nothing in this repo (a clean preview)", () => {
    const bare = imageCleanupPolicies("rhema-pr-1", ["us-docker.pkg.dev/cloudrun/container/hello"]);
    expect(bare.map((p) => p.id)).toEqual([
      "keep-recent-10",
      "keep-out-of-band",
      "delete-untagged-14d",
      "delete-tagged-30d",
    ]);
  });

  it("policy ids are unique (the API requires it)", () => {
    expect(new Set(policies.map((p) => p.id)).size).toBe(policies.length);
  });
});

describe("imageCleanupPolicies — the 64-char Artifact Registry prefix cap", () => {
  it("never emits a versionNamePrefixes entry longer than 64 chars", () => {
    const refs = ["a", "b", "c"].map((c) => ref("rhema-prod", "api", D(c)));
    for (const p of imageCleanupPolicies("rhema-prod", refs)) {
      for (const pre of p.condition?.versionNamePrefixes ?? []) {
        expect(pre.length).toBeLessThanOrEqual(64);
        expect(pre.startsWith("sha256:")).toBe(true);
      }
    }
  });
});
