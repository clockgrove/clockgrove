import {
  compareRecordedPreviewDecisionStep,
  decodeCanonicalNode,
  verifyPreviewControlCut,
  type WorldCommandResult,
} from "@clockgrove/application";
import { decodeOpaqueId, decodeRecordedWhy } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { fixtureForkAuthor, forkFixtureWorld } from "./world-owner/fork.js";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/preview-control.journey.postgres.test.ts";
it("compares two authorized forks at the same recorded cut and actor decision window", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(FILE, "fixture/reference");
  await withNativeWorldOwner(
    async (owner) => {
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe','runtime:world-inspect'])), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation"]}' WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
      );
      const author = fixtureForkAuthor(owner, "compare-preview");
      const preview = await forkFixtureWorld(owner, "compare-preview", author);
      const control = await forkFixtureWorld(owner, "compare-control");
      const scope = {
        tenantId: preview.manifest.tenantId,
        worldId: preview.manifest.worldId,
        spaceId: decodeOpaqueId(owner.scope.spaceId, "SpaceId"),
      };
      expect(control.manifestHash).not.toBe(preview.manifestHash);
      verifyPreviewControlCut(scope, preview, control);
      const actor = decodeOpaqueId("fixture.keeper", "ObjectId");
      const through = BigInt(preview.manifest.forkSimulationTime) + 21_600_000n;
      const run = async (fork: typeof preview, key: string) => {
        const { branchTimelineId: timelineId } = fork;
        const cmd = advanceCommand(owner.world, key, through, null, {
          maxInputs: 1024,
          maxEvents: 4096,
        });
        const accepted = await owner.submit(
          { ...cmd, target: { ...cmd.target, timelineId } },
          { timelineId },
        );
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        const advance = decodeCanonicalNode(canonicalResponse(accepted.body)) as WorldCommandResult;
        expect(advance.value).toMatchObject({
          status: "committed",
          complete: true,
          simulationTime: through.toString(),
        });
        const observed = await owner.request("/v1/runtime/why", {
          version: 1,
          ...owner.scope,
          timelineId,
          commandId: advance.commandId,
        });
        expect(observed.status, JSON.stringify(observed.body)).toBe(200);
        const why = decodeRecordedWhy(observed.body);
        expect(why.traces.drafts.some((draft) => draft.objectId === actor)).toBe(true);
        return { fork, advance, why, ceiling: author.privacyCeiling };
      };
      const unchanged = await run(control, "no-change-control");
      const comparison = await run(preview, "no-change-preview");
      expect(
        compareRecordedPreviewDecisionStep(scope, actor, through, unchanged, comparison),
      ).toEqual({ label: "consequence", status: "unchanged" });
      expect(
        compareRecordedPreviewDecisionStep(scope, actor, through + 1n, unchanged, comparison),
      ).toEqual({ label: "consequence", status: "unavailable" });
      expect(() => verifyPreviewControlCut(scope, preview, preview)).toThrow(
        "branch_base_mismatch",
      );
      const changed = await owner.submit({
        ...advanceCommand(owner.world, "move-parent-after-both-cuts", 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 7000 },
      });
      expect(changed.status).toBe(200);
      const later = await forkFixtureWorld(owner, "compare-after-live-change");
      expect(() => verifyPreviewControlCut(scope, preview, later)).toThrow("branch_base_mismatch");
    },
    { modelRoutes: false },
  );
}, 180_000);
