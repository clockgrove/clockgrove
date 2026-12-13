import {
  createWorldState,
  DomainValidationError,
  fixedPoint,
  reduceWorldEvent,
  replayWorldEvents,
  validateWorldState,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { simulationTimeMs } from "../src/time.js";
import { createWorldSchedules, dispatchWorldDecision, executeWorldKernel } from "../src/world.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";

it("rejects invalid external state at construction, replay, scheduling and both kernel stimuli", async () => {
  const input = await scenarioInput(scenarios.weather);
  const initial = input.partition.state;
  const weather = executeWorldKernel(input);
  if (!weather.ok) throw new Error(weather.error.code);
  const event = weather.result.events[0]!;
  const scheduled = dispatchWorldDecision(input.schedules[0]!);
  const invalid = { ...initial, weather: { rainIntensity: 10001 } };
  const deserialised = JSON.parse(
    JSON.stringify(invalid, (_key, value) =>
      typeof value === "bigint" ? { bigint: String(value) } : value,
    ),
    (_key, value) => (value?.bigint === undefined ? value : BigInt(value.bigint)),
  ) as WorldState;
  for (const state of [invalid, deserialised, Object.freeze(invalid)]) {
    expect(() => validateWorldState(state)).toThrow(DomainValidationError);
    expect(() => createWorldState(state)).toThrow(DomainValidationError);
    expect(() => reduceWorldEvent(state, event)).toThrow(DomainValidationError);
    expect(() => replayWorldEvents(state, [])).toThrow(DomainValidationError);
    expect(() => createWorldSchedules(state, input.pack.pack, input.ids)).toThrow(
      DomainValidationError,
    );
    const partition = { ...input.partition, state };
    for (const stimulus of [input.input, { kind: "scheduled" as const, scheduled }]) {
      expect(executeWorldKernel({ ...input, partition, input: stimulus })).toEqual({
        ok: false,
        error: { code: "invalid-input", path: "partition.state" },
      });
    }
  }
});

it("shares owned unchanged state while checking changed values and detaching caller payloads", async () => {
  const input = await scenarioInput(scenarios.weather);
  const initial = input.partition.state;
  const weather = executeWorldKernel(input);
  if (!weather.ok) throw new Error(weather.error.code);
  const template = weather.result.events[0]!;
  const time = { ...template, type: "time.advanced", schemaVersion: 1, payload: {} } as WorldEvent;
  const advanced = reduceWorldEvent(initial, time);
  expect(advanced.revision).toBe(initial.revision + 1n);
  expect(advanced.entities).toBe(initial.entities);
  expect(advanced.spatialFrames).toBe(initial.spatialFrames);
  const actor = initial.entities.find((entity) => entity.needs !== undefined)!;
  const at = simulationTimeMs(initial.simulationTime + 10n);
  const payload = { objectId: actor.objectId, ...actor.needs!, hunger: 4321, integratedAt: at };
  const changed = {
    ...template,
    simulationTime: at,
    type: "needs.changed",
    schemaVersion: 1,
    payload,
  } as WorldEvent;
  const next = reduceWorldEvent(advanced, changed);
  payload.hunger = 1;
  expect(next.entities.find((entity) => entity.objectId === actor.objectId)!.needs!.hunger).toBe(
    4321,
  );
  expect(Object.isFrozen(next.entities)).toBe(true);
  expect(
    Object.isFrozen(next.entities.find((entity) => entity.objectId === actor.objectId)!.needs),
  ).toBe(true);
  expect(() =>
    reduceWorldEvent(next, {
      ...changed,
      payload: { ...payload, hungerRemainder: -1n },
    } as WorldEvent),
  ).toThrow(DomainValidationError);
  const asset = {
    ...template,
    simulationTime: next.simulationTime,
    type: "asset.bound",
    schemaVersion: 1,
    payload: { bindingId: "invalid-asset", subjectId: actor.objectId, assetId: "" },
  } as WorldEvent;
  expect(() => reduceWorldEvent(next, asset)).toThrow(DomainValidationError);
  const future = { ...next, simulationTime: initial.simulationTime } as WorldState;
  expect(() => createWorldState(future)).toThrow(DomainValidationError);
  const duplicate = { ...next, entities: [next.entities[0]!, next.entities[0]!] };
  expect(() => createWorldState(duplicate)).toThrow(DomainValidationError);
  expect(() => createWorldState({ ...next, spatialFrames: [] })).toThrow(DomainValidationError);
  const malformed = {
    ...next,
    entities: next.entities.map((entity, index) =>
      index === 0 ? { ...entity, archetypeId: "" } : entity,
    ),
  };
  expect(() => createWorldState(malformed)).toThrow(DomainValidationError);
  const frame = next.spatialFrames[0]!;
  const region = {
    regionId: "parent",
    version: 1,
    frameId: frame.frameId,
    frameVersion: frame.version,
    shape: {
      kind: "circle" as const,
      center: [fixedPoint(0n), fixedPoint(0n)] as const,
      radius: fixedPoint(10n),
    },
  };
  const scoped = createWorldState({
    ...next,
    spatialRegions: [
      region,
      {
        ...region,
        regionId: "child",
        parent: {
          regionId: "parent",
          version: 1,
          worldId: next.worldId,
          timelineId: next.timelineId,
        },
      },
    ],
  });
  expect(() => createWorldState({ ...scoped, worldId: "another-world" } as WorldState)).toThrow(
    expect.objectContaining({ code: "cross-world" }),
  );
  expect(
    createWorldState({ ...next, simulationTime: simulationTimeMs(next.simulationTime + 10n) })
      .entities,
  ).toBe(next.entities);
  expect(createWorldState(next).entities).toBe(next.entities);
  validateWorldState(next);
});
