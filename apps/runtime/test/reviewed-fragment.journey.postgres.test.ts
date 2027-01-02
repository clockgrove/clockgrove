// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Explicit reviewed export binds a native world-local edit to its normalized hash,
//   preserves published input and reuses the fragment on another preview.
import { validateWorldChangeset } from "@clockgrove/domain";
import {
  decodeResource,
  encodeResource,
  exportReviewedWorldPackFragment,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { testWorld } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringIntent,
  rainSeed,
} from "./world-owner/authoring.js";
import { expectAppliedCommands, promotionJourney } from "./world-owner/physical-promotion.js";
import { promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

it(
  "exports world-local authoring only through explicit hash-bound review and reuses its fragment on another preview",
  promotionJourney(
    "fixture/reference",
    "reviewed-fragment",
    async ({ owner, db, initial, live, state, rows }) => {
      const { author, scope, common, catalog, head, cut } = initial;
      const published = await testWorld("fixture/reference");
      const originalSource = structuredClone(published.source);
      const original = await state(live);
      const installations = () =>
        rows(
          "SELECT pack_id,pack_version,content_hash FROM clockgrove_birth.pack_installations WHERE tenant_id=$1 AND world_id=$2",
          [scope.tenantId, scope.worldId],
        );
      const installed = await installations();
      const changeset = authoringIntent(
        common,
        "local-rain-fragment",
        ["world.author.resources"],
        [rainSeed(2500)],
      );
      const input = {
        ...catalog,
        world: original,
        routedPartitionId: head.partitionId,
        heads: common.base.heads,
      };
      const validated = validateWorldChangeset(changeset, input);
      expect(validated.status).toBe("applicable");
      if (validated.status !== "applicable") throw new Error("expected applicable local authoring");
      const promotion = promotionCase(
        db,
        authoringBranches(db),
        promotionCreator(author),
        scope,
        changeset,
        catalog,
        "review-local-fragment",
      );
      expectAppliedCommands(await promotion.apply(author), "world.environment.seed");
      expect((await state(scope.timelineId)).weather.rainIntensity).toBe(2500);
      expect(await state(live)).toEqual(original);
      expect(await installations()).toEqual(installed);
      expect(published.source).toEqual(originalSource);
      const metadata = {
        dependencies: [published.artifact],
        license: "MIT",
        provenance: {
          sourcePack: published.artifact,
          reviewerRef: author.principalId,
          reviewRef: "",
          reviewedChangesetHash: validated.changesetHash,
        },
        migration: {
          fromPackVersion: published.artifact.version,
          toPackVersion: "2.0.0",
          migrationIds: ["local-rain@1"],
        },
      };
      expect(exportReviewedWorldPackFragment(changeset, input, metadata)).toEqual({
        ok: false,
        error: "MISSING_EXPORT_METADATA",
      });
      const reviewed = await promotion.review();
      expect(reviewed.status).toBe("needs_confirmation");
      if (!("operationsHash" in reviewed)) throw new Error("expected reviewed operations");
      expect(reviewed.originalHash).toBe(validated.changesetHash);
      expect(reviewed.commands).toMatchObject([
        { type: "world.environment.seed", payload: { opId: "rain", value: 2500 } },
      ]);
      const reviewedMetadata = {
        ...metadata,
        provenance: { ...metadata.provenance, reviewRef: reviewed.operationsHash },
      };
      expect(
        exportReviewedWorldPackFragment(changeset, input, {
          ...reviewedMetadata,
          provenance: { ...reviewedMetadata.provenance, reviewedChangesetHash: "stale-review" },
        }),
      ).toEqual({ ok: false, error: "REVIEW_HASH_MISMATCH" });
      const exported = exportReviewedWorldPackFragment(changeset, input, reviewedMetadata);
      expect(exported.ok).toBe(true);
      if (!exported.ok) throw new Error(exported.error);
      expect(exported.value).toMatchObject({
        kind: "clockgrove.world-pack.fragment",
        schemaVersion: 1,
        changesetHash: validated.changesetHash,
        changeset: { changesetId: "local-rain-fragment", operations: [rainSeed(2500)] },
        dependencies: [published.artifact],
        license: "MIT",
        provenance: reviewedMetadata.provenance,
        migration: metadata.migration,
        publication: { status: "unpublished", requires: ["review", "signing"] },
      });
      expect(Object.isFrozen(exported.value)).toBe(true);
      const decoded = decodeResource(encodeResource(exported.value), "reviewed-fragment.json") as {
        changeset: unknown;
      };
      const second = await authoringFixture(owner, "fragment-consumer");
      expectAppliedCommands(
        await applyBranchChangeset(
          db,
          authoringBranches(db),
          second.author,
          second.scope,
          decoded.changeset,
          second.catalog,
        ),
        "world.environment.seed",
      );
      expect((await state(second.scope.timelineId)).weather.rainIntensity).toBe(2500);
      expect(await state(live)).toEqual(original);
      expect(await installations()).toEqual(installed);
      expect(published.source).toEqual(originalSource);
      expect(cut.manifest.pack).toEqual({
        packId: published.artifact.packId,
        packVersion: published.artifact.version,
        contentHash: published.artifact.contentHash,
      });
    },
    { runtime: false },
  ),
);
