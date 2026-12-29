// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.2
// test-claim: Plant surface damage heals by growth while finite food yield is conserved across
//   retry, catch-up and journal replay
import type { ObjectId } from "@clockgrove/contracts";
import {
  createWorldState,
  initialSurfaceState,
  reduceWorldEvent,
  type SurfacePolicy,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { baseSpec, ecologyWorld, quantityOf } from "./ecology.scenario.js";
import { advanceInput, runChain, runLive } from "./environment.scenario.js";
import { scenarioInput } from "./weather-needs.scenario.js";

it("pins plant damage and growth recovery while finite food yield survives retry, catch-up and journal replay", async () => {
  const base = await ecologyWorld(
    baseSpec({
      phases: [["day", 0, "bright"]],
      segments: [[10000, 10000, "mild"]],
      plants: [
        {
          objectId: "cedar",
          bands: ["bright"],
          stages: [
            ["seedling", 0],
            ["mature", 2000],
          ],
          protection: null,
          yieldQuantity: 5,
          initialWetness: 10000,
        },
      ],
    }),
  );
  const policy: SurfacePolicy = {
    schemaVersion: 1,
    budgets: { zones: 1, marksPerZone: 0 },
    channels: [
      {
        id: "damage",
        max: 100,
        carried: false,
        bands: [
          { name: "healthy", min: 0, max: 0 },
          { name: "damaged", min: 1, max: 100 },
        ],
        recovery: { driver: "growth", amount: 10, periodMs: 1000n, lightBands: ["bright"] },
      },
    ],
    zones: [
      {
        id: "bark",
        host: { kind: "object", objectId: "cedar" as ObjectId },
        channels: [{ channel: "damage", initial: 0 }],
        markCapacity: 0,
      },
    ],
    interactions: [
      {
        id: "bruise",
        effects: [{ channel: "damage", kind: "add", amount: 30 }],
        leavesMark: false,
      },
    ],
  };
  const state = createWorldState({
    ...base.state,
    surfaces: initialSurfaceState(policy, base.state.simulationTime),
  });
  const attribution = { ...base.template.attribution, effectiveActorId: "forager" };
  const { authorityDecisionId: _authority, ...intent } = attribution;
  const template = {
    ...(await scenarioInput(undefined, 0, 32, {}, 32, {
      pack: {
        ...base.template.pack.pack,
        policy: { ...base.template.pack.pack.policy, surfaces: policy },
      },
      initialState: state,
    })),
    attribution,
  };
  const world = { ...base, template, state };
  const input = containmentInput(
    advanceInput(world, "bruise-base", 0n),
    "surface.interact",
    {
      schemaVersion: 1,
      actorId: "forager",
      zoneId: "bark",
      interactionId: "bruise",
      intensity: 10000,
      point: { u: 0, v: 0 },
    },
    "bruise",
  );
  if (input.input.kind !== "command") throw new Error("command required");
  const damageInput = {
    ...input,
    input: { ...input.input, command: { ...input.input.command, attribution: intent } },
  };
  const result = executeWorldKernel(damageInput, { mode: "test" });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const damaged = {
    calls: [{ outcome: result }],
    events: result.result.events,
    world: {
      ...world,
      template: { ...template, attribution: base.template.attribution },
      state: result.result.state,
      schedules: result.result.schedules,
    },
  };
  expect(executeWorldKernel(damageInput, { mode: "test" })).toEqual(damaged.calls[0]!.outcome);
  const aggregate = runChain(damaged.world, "recover", 3000n);
  const bounded = runChain(damaged.world, "recover", 3000n, 1, 8);
  const live = runLive(damaged.world, "recover-live", 3000n, 250n);
  const golden = (events: typeof aggregate.events) =>
    events
      .filter(
        (event) =>
          event.type === "surface.interacted" ||
          event.type === "surface.band-crossed" ||
          event.type === "growth.stage-changed",
      )
      .map((event) => ({ type: event.type, at: event.simulationTime, payload: event.payload }));
  expect(golden(bounded.events)).toEqual(golden(aggregate.events));
  expect(golden(live.events)).toEqual(golden(aggregate.events));
  expect(damaged.world.state.surfaces!.zones[0]!.channels[0]!.value).toBe(30);
  expect(aggregate.world.state.surfaces!.zones[0]!.channels[0]!.value).toBe(0);
  expect(golden(aggregate.events).map((event) => [event.type, event.at])).toEqual([
    ["growth.stage-changed", 2000n],
    ["surface.band-crossed", 3000n],
  ]);
  expect(aggregate.world.state.ecology!.plants[0]!.stage).toBe(1);
  expect(quantityOf(aggregate.world.state, "cedar")).toBe(5);
  for (const run of [aggregate, bounded, live]) {
    expect(quantityOf(run.world.state, "cedar")).toBe(5);
    expect([...damaged.events, ...run.events].reduce(reduceWorldEvent, world.state)).toEqual(
      run.world.state,
    );
  }
  expect(runChain(aggregate.world, "retry", 3000n).events).toEqual([]);
  expect(quantityOf(runChain(aggregate.world, "later", 5000n).world.state, "cedar")).toBe(5);
});
