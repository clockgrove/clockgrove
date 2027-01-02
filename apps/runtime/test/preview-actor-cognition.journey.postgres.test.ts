// test-tier: 2
// test-seconds: 15
// test-claim: Paired physical decisions expose only the selected actor's actual private evidence at
//   the two named receipts, with explicit unavailable and withheld results.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { expect, it } from "vitest";
import { withClient } from "./world-fixture.js";
import { enablePreviewInspection, submitAuthoringBranchCommand } from "./world-owner/authoring.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import { fundedPondFixture } from "./world-owner/funded-pond.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/preview-actor-cognition.journey.postgres.test.ts";
it("compares only the memories and beliefs actually used by the same actor on two funded siblings", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-donor-cognition");
  await withNativeWorldOwner(
    async (owner) => {
      await enablePreviewInspection(owner);
      const { cut, scope, changeset, applyPond } = await fundedPondFixture(owner);
      const control = await forkFixtureWorld(owner, "unchanged-memory-control");
      await withClient(owner.fixture.environment, applyPond);
      const pair = {
        version: 1,
        ...owner.scope,
        changesetId: changeset.changesetId,
        previewTimelineId: cut.branchTimelineId,
        controlTimelineId: control.branchTimelineId,
        through: String(BigInt(cut.manifest.forkSimulationTime) + 21_600_000n),
      };
      const advance = await owner.request("/v1/runtime/previews/fast-forward", {
        ...pair,
        runId: "observed-cognition",
        maxInputs: 1024,
        maxEvents: 4096,
      });
      expect(advance, JSON.stringify(advance)).toMatchObject({
        status: 200,
        body: { stop: "horizon" },
      });
      const arms = advance.body as {
        control: { commandId: string };
        preview: { commandId: string };
      };
      const compare = (actorId: string) =>
        owner.request("/v1/runtime/previews/compare", {
          ...pair,
          section: "actor-cognition",
          actorId,
          controlCommandId: arms.control.commandId,
          previewCommandId: arms.preview.commandId,
        });
      const change = (kind: string) => ({
        status: "changed",
        simulationTime: cut.manifest.forkSimulationTime,
        ordinal: 0,
        control: [
          {
            ref: `scripted:local-water-${kind}`,
            targetObjectId: "fixture.household-water",
            value: 1000,
            effectiveAt: cut.manifest.forkSimulationTime,
          },
        ],
        preview: [],
      });
      const observed = await compare("fixture.keeper");
      expect(observed, JSON.stringify(observed)).toEqual({
        status: 200,
        body: {
          label: "consequence",
          section: "actor-cognition",
          source: "recorded-decision-reads",
          status: "changed",
          actorId: "fixture.keeper",
          through: pair.through,
          beliefs: change("belief"),
          memories: change("memory"),
        },
      });
      expect(await compare("fixture.dependent")).toMatchObject({
        status: 200,
        body: {
          status: "unchanged",
          beliefs: { status: "unchanged" },
          memories: { status: "unchanged" },
        },
      });
      expect(await compare("missing-actor")).toEqual({
        status: 200,
        body: { label: "consequence", status: "unavailable" },
      });
      const later = await submitAuthoringBranchCommand(
        owner,
        scope,
        "after-cognition-comparison",
        "world.weather.set",
        { schemaVersion: 2, rainIntensity: 6100 },
      );
      expect(later.status, JSON.stringify(later)).toBe(200);
      expect(await compare("fixture.keeper")).toEqual(observed);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-runtime' AND timeline_id='${owner.scope.timelineId}'`,
      );
      expect(await compare("fixture.keeper")).toEqual({
        status: 200,
        body: { label: "consequence", status: "withheld" },
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
