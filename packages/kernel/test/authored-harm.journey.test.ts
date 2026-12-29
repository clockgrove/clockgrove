// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: An author seal refuses direct and referee harm before any effect.
import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  decideVisitorReferee,
  decideVisitorUse,
  emptyVisitorSenses,
  visitorRefereeChoices,
} from "../src/index.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

it("refuses sealed harm from an authored use and a referee", async () => {
  const spaceId = "zone" as SpaceId;
  const visitor = { personaId: "ada" as WorldPersonaId, spaceId, senses: emptyVisitorSenses };
  const pair = { toolId: "hammer" as ObjectId, targetId: "desk" as ObjectId };
  const label = (id: string) => ({ id, name: id, description: id });
  const policy = {
    entrySpaceId: spaceId,
    spaces: [{ ...label(spaceId), exits: [] }],
    entities: [
      { ...label("hammer"), toolUses: ["strike"] },
      { ...label("desk"), targetUses: ["strike"], visitorUses: ["strike"] },
    ],
    facts: [{ subject: "desk", fact: "condition", value: "whole", status: "sealed" }],
  } as const;
  for (const mass of [100, 3000]) {
    const physics = {
      movable: true,
      mass,
      material: "oak",
      shape: "box",
      breakable: true,
    } as const;
    const {
      partition: { state },
    } = await spatialFixture([
      mover("hammer", [0n, 0n], { physics }),
      mover("desk", [0n, 0n], { physics }),
    ]);
    const current = { state, possessions: [] };
    const before = structuredClone(state);
    const reason = "That condition is final.";
    expect(decideVisitorUse(policy, current, visitor, { ...pair, use: "strike" })).toEqual({
      ok: false,
      code: "state-condition",
      reason,
    });
    expect(visitorRefereeChoices(policy, current, visitor, pair)).toMatchObject({ offers: [] });
    const proposal = mass === 100 ? { kind: "mark", grade: 1 } : { kind: "destroy" };
    expect(
      decideVisitorReferee(policy, current, visitor, pair, "event" as EventId, proposal),
    ).toEqual({ changed: false, code: "state-condition", reason, state: before });
    expect(state).toEqual(before);
  }
});
