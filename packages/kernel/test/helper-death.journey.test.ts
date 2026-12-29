// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: Losing a bearer or caller frees the survivor within the same advance.
import type { ObjectId } from "@clockgrove/contracts";
import { characterHolder, createWorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { routineTracesOf } from "./environment.scenario.js";
import { FOUNDERS_SPEC, lifeChain, lifeWorld } from "./lifecycle.scenario.js";

it.each(["bearer", "caller"])(
  "resumes the survivor's decisions when a %s dies within an advance",
  async (role) => {
    const initial = await lifeWorld({
      ...FOUNDERS_SPEC,
      actors: [
        ["a-resident", 5000],
        ["b-resident", null],
      ],
      founderBornAt: { "a-resident": -1500 },
      lifecycle: { ...FOUNDERS_SPEC.lifecycle, conceptionChance: 0 },
    });
    const respondent = "b-resident" as ObjectId;
    const callerId = "a-resident" as ObjectId;
    const state =
      role === "caller"
        ? createWorldState({
            ...initial.state,
            entities: initial.state.entities.map((actor) =>
              actor.objectId === respondent
                ? { ...actor, answeredCall: { callerId, revision: initial.state.revision } }
                : actor,
            ),
          })
        : createWorldState({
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
    const start = {
      ...initial,
      state,
      template:
        role === "caller"
          ? { ...initial.template, attending: new Set([respondent]) }
          : initial.template,
    };
    const death = lifeChain(start, "until-death", 10500n);
    expect(death.world.state.lifts).toBeUndefined();
    const beforeDeath = routineTracesOf(death);
    expect(
      role === "caller"
        ? beforeDeath.filter((trace) => trace.objectId === respondent)
        : beforeDeath,
    ).toEqual([]);
    const split = lifeChain({ ...death.world, template: initial.template }, "after-death", 11000n);
    const whole = lifeChain(start, "through-death", 11000n);
    expect(routineTracesOf(split)).toMatchObject([
      { objectId: "b-resident", simulationTime: 11000n },
    ]);
    // Ending an advance journals extra integration events, changing its input revision.
    const decisions = (run: typeof whole) =>
      routineTracesOf(run).map(({ inputRevision: _revision, ...decision }) => decision);
    expect(decisions(whole)).toEqual([...decisions(death), ...decisions(split)]);
  },
);
