// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0
// test-claim: Only movable objects settle inside their frame and replay to the same pose
import { decodeAttributionEnvelope, type SpaceId } from "@clockgrove/contracts";
import { createWorldState, parseSpatialRegion, reduceWorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel, type WorldKernelInput } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { runChain } from "./environment.scenario.js";
import {
  GROUND,
  runSpatialStep,
  spatialFixture,
  startPayload,
  toPose,
} from "./spatial.scenario.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";

function settleObject(base: WorldKernelInput, value: object, space = "zone", actor = "visitor") {
  const attribution = decodeAttributionEnvelope({
    ...base.attribution,
    principalId: "visitor",
    effectiveActorId: actor,
  });
  const { authorityDecisionId: _decision, ...intent } = attribution;
  const input = containmentInput(
    {
      ...base,
      attribution,
      authorizedSpaceId: space as SpaceId,
    },
    "object.move_within_space",
    { schemaVersion: 1, ...value },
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

it("only movable objects settle inside their frame and replay to the same pose", async () => {
  const sample = scenarios.weather;
  const physics = {
    movable: true,
    mass: 320,
    material: "granite",
    shape: "sphere",
    breakable: false,
  };
  const base = await scenarioInput({
    ...sample,
    initialState: {
      ...sample.initialState,
      entities: sample.initialState.entities.map((entity) =>
        entity.objectId === "subject"
          ? entity
          : { ...entity, physics: { ...physics, movable: entity.objectId === "den-mouth" } },
      ),
    },
  });
  const frame = { frameId: "zone-ground", frameVersion: 1 };
  const state = createWorldState({
    ...base.partition.state,
    spatialRegions: [
      parseSpatialRegion({
        ...frame,
        regionId: "yard",
        version: 1,
        shape: { kind: "rectangle", min: [-10n, -10n], max: [10n, 10n] },
      }),
    ],
  });
  const pose = { ...frame, coordinates: ["-10", "4"] };
  const move = { objectId: "den-mouth", pose };
  const settle = (value: object, space?: string, actor?: string) =>
    settleObject({ ...base, partition: { ...base.partition, state } }, value, space, actor);
  const result = settle(move);
  if (!result.ok) throw new Error(`${result.error.path} ${result.error.check}`);
  const { events, state: after } = result.result;
  expect(events).toMatchObject([
    {
      type: "object.settled",
      payload: move,
      attribution: { principalId: "visitor", effectiveActorId: "visitor" },
    },
  ]);
  expect(after.entities.find((entity) => entity.objectId === "den-mouth")).toMatchObject({
    spaceId: "zone",
    pose: { ...frame, coordinates: [-10n, 4n] },
    physics,
  });
  expect(events.reduce(reduceWorldEvent, state)).toEqual(after);
  const refused = (path: string) => ({
    ok: false,
    error: { code: "precondition-failed", check: "physics.settlement@1", path },
  });
  for (const invalid of [
    { ...pose, frameId: "other" },
    { ...pose, frameVersion: 2 },
    { ...frame, coordinates: ["0", "0", "1"] },
    { ...frame, coordinates: ["-11", "4"] },
  ]) {
    expect(settle({ ...move, pose: invalid })).toMatchObject(refused("payload.pose"));
  }
  for (const objectId of ["subject", "porch-step"])
    expect(settle({ ...move, objectId })).toMatchObject(refused("payload.objectId"));
  expect(settle(move, "elsewhere")).toMatchObject(refused("payload.objectId"));
  expect(settle(move, "zone", "subject")).toMatchObject(refused("attribution.effectiveActorId"));
  const event = events[0]!;
  if (event.type !== "object.settled") throw new Error("expected settlement");
  expect(() =>
    reduceWorldEvent(state, {
      ...event,
      payload: { ...event.payload, pose: { ...frame, coordinates: ["-11", "4"] } },
    }),
  ).toThrow("event.payload.pose");
});

it("keeps the original garden dwell until settlement takes the object outside", async () => {
  const base = await spatialFixture();
  const state = createWorldState({
    ...base.partition.state,
    spatialRegions: base.partition.state.spatialRegions!.map((region) =>
      region.regionId === "garden"
        ? parseSpatialRegion({ ...region, dwell: { durationMs: 60000n } })
        : region,
    ),
  });
  const { current } = await runSpatialStep(
    { ...base, partition: { ...base.partition, state } },
    [],
    "garden",
    "movement.start",
    startPayload("mover", toPose(8000n, 6000n)),
    "success",
  );
  const arrived = current.partition.state;
  const physical = createWorldState({
    ...arrived,
    entities: arrived.entities.map((entity) => ({
      ...entity,
      physics: { movable: true, mass: 320, material: "granite", shape: "sphere", breakable: false },
    })),
  });
  const settle = (coordinates: string[]) =>
    settleObject(
      { ...current, partition: { ...current.partition, state: physical } },
      { objectId: "mover", pose: { frameId: GROUND, frameVersion: 1, coordinates } },
    );
  const stay = settle(["8000", "6000"]);
  const leave = settle(["4000", "0"]);
  if (!stay.ok || !leave.ok) throw new Error("expected settlement");
  expect(stay.result.schedules).toMatchObject([
    { dueAt: 64167n, payload: { regionId: "garden", enteredAt: 4167n } },
  ]);
  expect(stay.result.schedules).toEqual(current.schedules);
  expect(stay.result.state.entities[0]?.movement?.emitted).toContainEqual(
    expect.objectContaining({ kind: "entered", regionId: "garden", time: 4167n }),
  );
  expect(leave.result.schedules).toEqual([]);
  expect(leave.result.state.entities[0]?.settledDwells).toBeUndefined();
  const shifted = settle(["8100", "6100"]);
  if (!shifted.ok) throw new Error("expected settlement inside garden");
  const { state: settled, schedules, events } = shifted.result;
  expect(settled.entities[0]?.movement).toBeUndefined();
  expect(events.reduce(reduceWorldEvent, physical)).toEqual(settled);
  const due = runChain({ template: current, state: settled, schedules }, "due", 64167n);
  expect(due.events.filter((event) => event.type === "movement.region-remained")).toMatchObject([
    {
      simulationTime: 64167n,
      payload: { objectId: "mover", regionId: "garden", enteredAt: 4167n },
    },
  ]);
  expect(due.world.state.entities[0]?.settledDwells).toBeUndefined();
});
