// test-tier: 0
// test-seconds: 1
// test-claim: The village library limits finished copies per maker until the exact renewal, including after replay.

import type { SimTimeMs } from "@clockgrove/contracts";
import {
  applyWorldCommonsFact,
  type CommonsFact,
  recipeAllowance,
  type WorldState,
} from "@clockgrove/domain";
import { parseVisitorPolicy, VISITOR_POLICY_TYPE } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { decideCommons } from "../src/visitor/families/commons.js";
import { spatialFixture } from "./spatial.scenario.js";

it("counts copies once per maker while paper and ink stay spent across renewals", async () => {
  const policy = parseVisitorPolicy({
    type: VISITOR_POLICY_TYPE,
    schemaVersion: 1,
    entrySpaceId: "library",
    spaces: [{ id: "library", name: "Village library", description: "A writing desk.", exits: [] }],
    entities: [],
    commons: {
      materials: [
        { id: "paper", name: "paper", quantity: 30 },
        { id: "ink", name: "ink", quantity: 10 },
      ],
      recipes: [
        {
          id: "copy",
          name: "a copy",
          description: "A handwritten copy.",
          inputs: [
            { material: "paper", quantity: 2 },
            { material: "ink", quantity: 1 },
          ],
          limit: { units: 3, durationMs: 86400000 },
        },
      ],
    },
  });
  const recipe = policy.commons!.recipes[0]!;
  const initial = (await spatialFixture([])).partition.state;
  let state: WorldState = initial;
  const at = (simulationTime: bigint) => ({
    ...state,
    simulationTime: simulationTime as SimTimeMs,
  });
  const facts: CommonsFact[] = [];
  const make = (simulationTime: bigint, personaId = "ada") =>
    decideCommons(
      policy,
      state.commons,
      { personaId, roles: ["world-member"], spaceId: "library", world: at(simulationTime) },
      { kind: "make", recipeId: "copy" },
    );
  for (const time of [600000n, 1200000n, 1800000n]) {
    const result = make(time);
    if (!result.ok) throw new Error(result.reason);
    state = applyWorldCommonsFact(at(time), result.fact);
    facts.push(result.fact);
  }
  expect(state.commons?.consumed).toEqual([
    { material: "ink", quantity: 3 },
    { material: "paper", quantity: 6 },
  ]);
  const replayed = facts.reduce(
    (world, fact, i) =>
      applyWorldCommonsFact(
        { ...world, simulationTime: BigInt((i + 1) * 600000) as SimTimeMs },
        fact,
      ),
    initial,
  );
  expect(replayed).toEqual(state);
  state = replayed;
  expect(recipeAllowance(recipe, at(86399999n), "ada")).toEqual({
    remaining: 0,
    renewsAt: "86400000",
  });
  expect(make(86399999n)).toEqual({
    ok: false,
    code: "recipe-limit",
    reason: "You have made your share of a copy. It renews at simulation time 86400000 ms.",
  });
  expect(make(86399999n, "bo")).toMatchObject({ ok: true, fact: { objectId: "made-4" } });
  expect(recipeAllowance(recipe, at(86400000n), "ada")).toEqual({
    remaining: 3,
    renewsAt: "172800000",
  });
  expect(make(86400000n)).toMatchObject({
    ok: true,
    fact: { objectId: "made-4", renewsAt: "172800000" },
    commons: {
      consumed: [
        { material: "ink", quantity: 4 },
        { material: "paper", quantity: 8 },
      ],
    },
  });
});
