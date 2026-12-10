import {
  type AuthoringWorkflowSnapshot,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/application";
import { expect, it } from "vitest";
import { authoringPhysicalState, enablePreviewInspection } from "./world-owner/authoring.js";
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
      await enablePreviewInspection(owner);
      const run = "workflow-pond";
      let now = 100n;
      const call = async (route: string, more: object = {}) => {
        const result = await owner.request(`/authoring/${route}`, {
          ...owner.scope,
          applicationRunId: run,
          now: String(now++),
          ...more,
        });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return decodeCanonicalNode(result.body as never) as AuthoringWorkflowSnapshot;
      };
      const state = await authoringPhysicalState(owner, owner.scope, owner.scope.timelineId);
      const partitionId = await owner.sql(
        `SELECT partition_id FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}' AND space_id='${owner.scope.spaceId}'`,
      );
      const changeset = {
        ...fundedPondEdit(),
        source: { kind: "hand-authored", authorRef: "principal-runtime" },
        base: {
          timelineId: owner.scope.timelineId,
          heads: [{ partitionId, revision: state.revision }],
        },
        assumptions: [],
        questions: [],
        expectedEffects: [],
        risks: [],
        compiler: { name: "hand", version: "1" },
      };
      expect((await call("register", { changeset: encodeCanonicalNode(changeset) })).state).toBe(
        "requested",
      );
      for (const expected of [
        "compiling",
        "validating",
        "preview_creating",
        "preview_applying",
        "preview_ready",
        "review_wait",
      ])
        expect((await call("step")).state).toBe(expected);
      const event = async (type: "review" | "confirmation", payload?: object) => {
        const id = `${run}-${type}`;
        return call("event", {
          eventId: id,
          event: { type, decisionId: id, ...(type === "review" ? { accepted: true } : {}) },
          payload,
          decision: {
            version: 1,
            authorityDecisionId: id,
            ...owner.scope,
            commandId: id,
            actionId: id,
            outcome: "allow",
            attribution: { effectiveActorId: "principal-runtime", causalRootActionId: id },
            inputs: { principalId: "principal-runtime", grants: ["runtime:world-author"] },
          },
        });
      };
      await event("review");
      expect((await call("step")).state).toBe("rebasing");
      expect((await call("step")).state).toBe("promotion_wait");
      const plan = (await call("prepare")) as unknown as { operationsHash: string };
      expect(plan.operationsHash).toMatch(/^sha256:/u);
      await event("confirmation", {
        answers: [],
        confirmation: { decision: "confirm", operationsHash: plan.operationsHash },
      });
      expect((await call("step")).state).toBe("promoting");
      const completed = await call("step");
      expect(completed.state).toBe("completed");
      expect(completed.evidence.promotionReceipts).toHaveLength(4);
      expect(await call("step")).toEqual(completed);
      const live = await authoringPhysicalState(owner, owner.scope, owner.scope.timelineId);
      expect(live.entities.find((e) => e.objectId === "pond-1")).toMatchObject({
        spaceId: "pond-area",
        resource: { kind: "water", quantity: 500 },
      });
      expect(live.assetBindings).toEqual([
        { bindingId: "binding.pond", assetId: "asset.pond-still", subjectId: "pond-1" },
      ]);
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.timelines WHERE kind='branch' AND state='archived'`,
        ),
      ).toBe("1");
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.command_receipts WHERE status='committed' AND command_id LIKE 'trusted:promotion:%'`,
        ),
      ).toBe("4");
    },
    { modelRoutes: false },
  );
}, 30_000);
