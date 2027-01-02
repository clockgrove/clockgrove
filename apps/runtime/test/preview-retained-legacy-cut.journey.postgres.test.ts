// test-tier: 2
// test-seconds: 18
// test-claim: Independent sibling forks can have equal physical manifests and distinct visibility
//   cuts. The original comparison succeeds and a retained experiment is refused.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { expect, it } from "vitest";
import { authoringFixture, enablePreviewInspection } from "./world-owner/authoring.js";
import { originalRainComparison } from "./world-owner/experimental-rain.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-retained-legacy-cut.journey.postgres.test.ts";
it("compares independent physical siblings and refuses to collapse their distinct historical visibility", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+experimental-rain");
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const preview = await authoringFixture(owner, "legacy-rain");
      const control = await forkFixtureWorld(owner, "legacy-unchanged");
      const { common, requested, rule } = await originalRainComparison(
        owner,
        preview,
        control.branchTimelineId,
      );
      const snapshotCount = await owner.withSqlClient(
        async (db) =>
          (
            await db.query(
              "SELECT count(DISTINCT barrier_snapshot::text)::int AS count FROM clockgrove.fork_manifests WHERE branch_timeline_id=ANY($1::text[])",
              [[common.previewTimelineId, common.controlTimelineId]],
            )
          ).rows[0],
      );
      expect(snapshotCount).toEqual({ count: 2 });
      const count = () => owner.sql("SELECT count(*) FROM clockgrove.fork_manifests");
      const prior = await count();
      expect(
        await owner.request("/v1/runtime/previews/experiments", {
          ...common,
          originalRunId: requested.runId,
          ruleId: rule.id,
          ruleVersion: 3,
          base: "retained",
        }),
      ).toEqual({ status: 409, body: { error: "branch_base_mismatch" } });
      expect(await count()).toBe(prior);
    },
    { modelRoutes: false },
  );
}, 180_000);
