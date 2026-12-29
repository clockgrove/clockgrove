// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.5
// test-claim: An omitted policy action stays out of a learned habit's retirement count, and the fresh answer is kept.
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { LearnedCognition } from "@clockgrove/domain";
import { scoreUtility } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  DEFAULT_UTILITY,
  food,
  utilityWorld,
  WITH,
} from "../../../packages/kernel/test/decisions.scenario.js";
import { comparePolicyShadow } from "../src/policy-shadow.js";

it("keeps an omitted policy action out of retirement while retaining the fresh answer", async () => {
  const world = await utilityWorld(
    WITH({
      items: [food("bin", [8000, 0])],
      utility: { ...DEFAULT_UTILITY, perceptionRange: 1500n },
    }),
  );
  const actor = world.state.entities.find((entity) => entity.objectId === "t-weather")!;
  const targetObjectId = decodeOpaqueId("bin", "ObjectId");
  const evaluationId = "policy-evaluation:fixture";
  const learned: LearnedCognition = {
    schemaVersion: 1,
    source: "learned",
    entries: [
      {
        ref: "learned:episode:bin-visit",
        kind: "memory",
        actorId: actor.objectId,
        targetObjectId,
        value: 2500,
        effectiveAt: world.state.simulationTime,
      },
    ],
  };
  const compare = (cognition?: LearnedCognition) => {
    const { trace } = scoreUtility(
      world.state,
      actor,
      world.state.simulationTime,
      world.template.pack.pack.policy,
      evaluationId,
      cognition,
    );
    return comparePolicyShadow(evaluationId, { kind: "seek-food", targetObjectId }, trace, {
      pick: async ({ options }) => ({
        status: "completed",
        model: "fixture",
        confidence: 1,
        label: Object.hasOwn(options, "seek-food:bin") ? "seek-food:bin" : "stay:",
        latencyMs: 1,
        costMicrousd: 1,
      }),
    });
  };
  const omitted = await compare();
  expect(Object.keys(omitted.options)).toEqual(["stay:"]);
  expect(omitted).toMatchObject({
    comparison: "failed",
    failureReason: "policy-action-not-offered",
    outcome: { status: "completed", label: "stay:", costMicrousd: 1 },
  });
  const supplied = await compare(learned);
  expect(Object.keys(supplied.options)).toEqual(["seek-food:bin", "stay:"]);
  expect(supplied.comparison).toBe("agreeing");
});
