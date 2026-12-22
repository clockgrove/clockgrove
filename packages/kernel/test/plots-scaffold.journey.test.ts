import type { ObjectId } from "@clockgrove/contracts";
import {
  createWorldState,
  decodeWorldScenario,
  deriveEnvironmentState,
  describePlotRefusal,
  initialPlots,
  reduceWorldEvent,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { baseSpec, ecologySample, plantEntry, quantityOf } from "./ecology.scenario.js";
import { advanceInput, type EnvironmentWorld, runChain } from "./environment.scenario.js";
import { scenarioInput, stateHash } from "./weather-needs.scenario.js";

async function plotWorld(): Promise<EnvironmentWorld> {
  const sample = ecologySample(
    baseSpec({
      actors: [
        ["owner", null],
        ["neighbour", null],
      ],
      phases: [["day", 0, "bright"]],
      plants: [
        {
          objectId: "hazel",
          bands: ["bright"],
          stages: [
            ["growing", 0],
            ["ripe", 1000],
            ["rotten", 2000],
          ],
          protection: null,
          initialWetness: 10000,
          yieldQuantity: 1,
        },
      ],
    }),
  );
  const stages = sample.pack.policy.ecology.plants[0].stages;
  stages[1].yield = { quantity: 4 };
  delete stages[2].yield;
  stages[2].spoils = true;
  sample.pack.policy.plots = {
    schemaVersion: 1,
    wetnessPerWaterUnit: 100,
    entries: [{ id: "plot-1", name: "Hazel Row", plantId: "hazel", ownerActorId: "owner" }],
  };
  const decoded = decodeWorldScenario(sample, await stateHash(sample));
  const holder = (objectId: string, kind: "food" | "water", quantity: number, owner: string) => ({
    objectId: objectId as ObjectId,
    archetypeId: "reference.bowl@1",
    spaceId: decoded.initialState.entities[0]!.spaceId,
    pose: decoded.initialState.entities[0]!.pose,
    resource: { kind, quantity },
    containment: { kind: "object" as const, capacity: 1, containerId: owner as ObjectId },
  });
  const initialState = createWorldState({
    ...decoded.initialState,
    environment: deriveEnvironmentState(decoded.pack.policy.environment!, 0n as never),
    plots: initialPlots(decoded.pack.policy.plots!),
    entities: [
      ...decoded.initialState.entities.map((entity) =>
        entity.needs === undefined
          ? entity
          : { ...entity, containment: { kind: "persona-inventory" as const, capacity: 2 } },
      ),
      holder("neighbour-can", "water", 5, "neighbour"),
      holder("neighbour-basket", "food", 0, "neighbour"),
      holder("owner-basket", "food", 0, "owner"),
    ],
  });
  const template = await scenarioInput(undefined, 0, 32, {}, 32, {
    pack: decoded.pack,
    initialState,
  });
  return { template, state: template.partition.state, schedules: template.schedules };
}

function run(world: EnvironmentWorld, type: string, payload: object, actor: string, id: string) {
  const base = advanceInput(world, `${id}:base`, world.state.simulationTime);
  const attribution = { ...base.attribution, effectiveActorId: actor };
  const { authorityDecisionId: _authority, ...intent } = attribution;
  const input = containmentInput(
    { ...base, attribution },
    type,
    { schemaVersion: 1, ...payload },
    id,
  );
  if (input.input.kind !== "command") throw new Error("command required");
  return executeWorldKernel(
    {
      ...input,
      input: { ...input.input, command: { ...input.input.command, attribution: intent } },
    },
    { mode: "test" },
  );
}
function ok(result: ReturnType<typeof run>, world: EnvironmentWorld) {
  if (!result.ok)
    throw new Error(`${result.error.code} ${result.error.path} ${result.error.check}`);
  return {
    world: { ...world, state: result.result.state, schedules: result.result.schedules },
    events: result.result.events,
  };
}

it("tends an owned plot: grants, watering, harvest gates and a spoiling stage", async () => {
  const start = await plotWorld();
  const ripe = runChain(start, "ripen", 1000n);
  expect(quantityOf(ripe.world.state, "hazel")).toBe(4);
  let world = ripe.world;
  const water = {
    plotId: "plot-1",
    actorId: "neighbour",
    fromObjectId: "neighbour-can",
    quantity: 3,
  };
  const refusedWater = run(world, "plot.water", water, "neighbour", "water-1");
  expect(refusedWater).toMatchObject({
    ok: false,
    error: { path: "uses.water", check: "plot.permission@1" },
  });
  const grant = {
    plotId: "plot-1",
    actorId: "owner",
    granteeActorId: "neighbour",
    uses: ["water"],
  };
  expect(
    run(world, "plot.grant", { ...grant, actorId: "neighbour" }, "neighbour", "g-0"),
  ).toMatchObject({ ok: false, error: { path: "payload.actorId", check: "plot.owner@1" } });
  const granted = ok(run(world, "plot.grant", grant, "owner", "g-1"), world);
  expect(granted.events.map((event) => [event.type, event.payload])).toEqual([
    ["plot.granted", grant],
  ]);
  expect(granted.world.state.plots).toEqual([
    { plotId: "plot-1", grants: [{ actorId: "neighbour", uses: ["water"] }] },
  ]);
  world = runChain(granted.world, "wait", 1500n).world;
  const wetBefore = plantEntry(world.state, "hazel").wetness;
  const watered = ok(run(world, "plot.water", water, "neighbour", "water-2"), world);
  expect(watered.events.at(-1)!.type).toBe("plot.watered");
  const settled =
    watered.events.length === 2
      ? (watered.events[0]!.payload as { wetness: number }).wetness
      : wetBefore;
  expect(watered.events.at(-1)!.payload).toMatchObject({
    plantId: "hazel",
    quantity: 3,
    wetness: settled + 300,
  });
  world = watered.world;
  expect(quantityOf(world.state, "neighbour-can")).toBe(2);
  expect(plantEntry(world.state, "hazel").wetness).toBe(settled + 300);

  const harvest = {
    plotId: "plot-1",
    actorId: "neighbour",
    toObjectId: "neighbour-basket",
    quantity: 1,
  };
  const refusedHarvest = run(world, "plot.harvest", harvest, "neighbour", "h-1");
  expect(refusedHarvest).toMatchObject({
    ok: false,
    error: { path: "uses.harvest", check: "plot.permission@1" },
  });
  if (refusedHarvest.ok) throw new Error("expected refusal");
  expect(describePlotRefusal(world.template.pack.pack.policy, harvest, refusedHarvest.error)).toBe(
    "Plot Hazel Row belongs to owner, who has not allowed you to harvest it.",
  );
  const transfer = {
    fromObjectId: "hazel",
    toObjectId: "neighbour-basket",
    kind: "food",
    quantity: 1,
  };
  expect(run(world, "resource.transfer", transfer, "neighbour", "t-1")).toMatchObject({
    ok: false,
    error: { path: "uses.harvest", check: "plot.permission@1" },
  });
  const harvested = ok(
    run(
      world,
      "plot.harvest",
      { ...harvest, actorId: "owner", toObjectId: "owner-basket", quantity: 2 },
      "owner",
      "h-2",
    ),
    world,
  );
  expect(harvested.events.map((event) => [event.type, event.payload])).toEqual([
    [
      "resource.transferred",
      { fromObjectId: "hazel", toObjectId: "owner-basket", kind: "food", quantity: 2 },
    ],
  ]);
  world = harvested.world;

  const rotten = runChain(world, "rot", 2500n);
  const stage = rotten.events.find((event) => event.type === "growth.stage-changed");
  expect(stage?.payload).toEqual({
    objectId: "hazel",
    stageIndex: 2,
    stageName: "rotten",
    spoiled: { quantity: 2 },
  });
  expect(quantityOf(rotten.world.state, "hazel")).toBe(0);
  expect(quantityOf(rotten.world.state, "owner-basket")).toBe(2);
  expect(rotten.events.reduce(reduceWorldEvent, world.state)).toEqual(rotten.world.state);
});
