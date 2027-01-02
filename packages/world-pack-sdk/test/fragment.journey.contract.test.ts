import { validateWorldChangeset } from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import { addPond, input } from "../../domain/test/changesets/fixtures.js";
import { exportReviewedWorldPackFragment, type FragmentExportMetadata } from "../src/index.js";

describe("explicit reusable fragment export", () => {
  it("binds review to local changes and preserves published source provenance", () => {
    const validated = validateWorldChangeset(addPond, input);
    expect(validated.status).toBe("applicable");
    if (validated.status !== "applicable") throw new Error("invalid fixture");
    const sourcePack = {
      packId: "fixture",
      version: "1.0.0",
      contentHash: "a".repeat(64),
      engineCompatibility: "*",
      resourceManifestHash: "b".repeat(64),
      assetManifestHash: "c".repeat(64),
      migrationSetHash: "d".repeat(64),
      buildToolVersion: "1",
    };
    const before = structuredClone(sourcePack);
    const metadata: FragmentExportMetadata = {
      dependencies: [sourcePack],
      license: "MIT",
      provenance: {
        sourcePack,
        reviewerRef: "creator-2",
        reviewRef: "review-1",
        reviewedChangesetHash: validated.changesetHash,
      },
      migration: { fromPackVersion: "1.0.0", toPackVersion: "1.1.0", migrationIds: ["add-pond@1"] },
    };
    const result = exportReviewedWorldPackFragment(addPond, input, metadata);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.value).toMatchObject({
      kind: "clockgrove.world-pack.fragment",
      schemaVersion: 1,
      license: "MIT",
      dependencies: [before],
      provenance: { sourcePack: before, reviewerRef: "creator-2", reviewRef: "review-1" },
      migration: { fromPackVersion: "1.0.0", toPackVersion: "1.1.0", migrationIds: ["add-pond@1"] },
      publication: { status: "unpublished", requires: ["review", "signing"] },
      changeset: { changesetId: "cs.add-pond", source: { authorRef: "creator-1" } },
    });
    expect(sourcePack).toEqual(before);
    expect(Object.isFrozen(sourcePack)).toBe(false);
    expect(Object.isFrozen(result.value.provenance.sourcePack)).toBe(true);
    expect(
      exportReviewedWorldPackFragment(addPond, input, {
        ...metadata,
        provenance: { ...metadata.provenance, reviewedChangesetHash: "stale" },
      }),
    ).toEqual({ ok: false, error: "REVIEW_HASH_MISMATCH" });
  });
});
