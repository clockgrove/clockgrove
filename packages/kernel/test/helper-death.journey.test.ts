// test-tier: 0
// test-seconds: 0.1
// test-claim: Losing a bearer frees the survivor within the same advance.

import type { ObjectId } from "@clockgrove/contracts";
import { characterHolder, createWorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { routineTracesOf } from "./environment.scenario.js";
import { FOUNDERS_SPEC, lifeChain, lifeWorld } from "./lifecycle.scenario.js";

it("resumes the survivor's decisions when a bearer dies within an advance", async () => {
  const initial = await lifeWorld({
    ...FOUNDERS_SPEC,
    actors: [
      ["a-resident", 5000],
      ["b-resident", null],
    ],
    founderBornAt: { "a-resident": -1500 },
    lifecycle: { ...FOUNDERS_SPEC.lifecycle, conceptionChance: 0 },
  });
  const state = createWorldState({
    ...initial.state,
    lifts: [
      {
        objectId: "shelter-5000" as ObjectId,
        people: 2,
        bearers: ["a-resident", "b-resident"].map((id) => characterHolder(id as ObjectId)),
        asked: [],
        up: true,
      },
    ],
  });
  const start = { ...initial, state };
  const death = lifeChain(start, "until-death", 10500n);
  expect(death.world.state.lifts).toBeUndefined();
  expect(routineTracesOf(death)).toEqual([]);
  const split = lifeChain(death.world, "after-death", 11000n);
  const whole = lifeChain(start, "through-death", 11000n);
  expect(routineTracesOf(split)).toMatchObject([
    { objectId: "b-resident", simulationTime: 11000n },
  ]);
  // Ending an advance journals extra integration events, changing its input revision.
  const decisions = (run: typeof whole) =>
    routineTracesOf(run).map(({ inputRevision: _revision, ...decision }) => decision);
  expect(decisions(whole)).toEqual(decisions(split));
});
