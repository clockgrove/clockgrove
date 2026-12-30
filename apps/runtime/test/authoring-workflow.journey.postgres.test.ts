// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Native authoring workflow promotes a hand-authored pond exactly once through
//   PostgreSQL fork, apply, compare and promotion owners.
import { expect, it } from "vitest";
import { authoringPhysicalState } from "./world-owner/authoring.js";
import { nativeAuthoringFixture } from "./world-owner/authoring-workflow.js";
import { fundedPondEdit } from "./world-owner/funded-pond.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/authoring-workflow.journey.postgres.test.ts";
it("promotes the hand-authored pond through native authoring owners and exact live receipts", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+pond-stock");
  await withNativeWorldOwner(
    async (owner) => {
      const f = await nativeAuthoringFixture(owner, "workflow-pond", false, fundedPondEdit());
      expect((await f.call("run")).state).toBe("review_wait");
      expect((await f.decide("review")).state).toBe("promotion_wait");
      const plan = (await f.call("prepare")) as unknown as { operationsHash: string };
      expect(plan.operationsHash).toMatch(/^sha256:/u);
      const confirmation = {
        answers: [],
        confirmation: { decision: "confirm", operationsHash: plan.operationsHash },
      };
      const completed = await f.decide("confirmation", confirmation);
      expect(await f.decide("confirmation", confirmation)).toEqual(completed);
      expect(completed.state).toBe("completed");
      expect(completed.evidence.promotionReceipts).toHaveLength(4);
      expect(await f.call("run")).toEqual(completed);
      const live = await authoringPhysicalState(owner, f.scope, f.scope.timelineId);
      expect(live.entities.find((e) => e.objectId === "pond-1")).toMatchObject({
        spaceId: "pond-area",
        resource: { kind: "water", quantity: 500 },
      });
      expect(live.assetBindings).toEqual([
        { bindingId: "binding.pond", assetId: "asset.pond-still", subjectId: "pond-1" },
      ]);
      expect(
        live.entities.find((e) => e.objectId === "fixture.household-water")?.resource?.quantity,
      ).toBe(
        f.original.entities.find((e) => e.objectId === "fixture.household-water")!.resource!
          .quantity - 500,
      );
      expect(
        await f.truth(
          "SELECT count(*) FROM clockgrove.timelines WHERE kind='branch' AND state='archived'",
        ),
      ).toBe("1");
      expect(
        await f.truth(
          "SELECT count(*) FROM clockgrove.command_receipts WHERE status='committed' AND command_id LIKE 'trusted:promotion:%'",
        ),
      ).toBe("4");
      expect(
        await f.truth(
          `SELECT count(*) FROM clockgrove.promotions p JOIN clockgrove.authoring_workflow_transitions t ON p.promotion_id=t.step_id WHERE t.run_id='$RUN' AND t.event->>'type'='promoted'`,
        ),
      ).toBe("1");
    },
    { modelRoutes: false },
  );
}, 30_000);
