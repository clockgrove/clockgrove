import { decodeAttributionEnvelope, type SpaceId } from "@clockgrove/contracts";
import { createWorldState, parseSpatialRegion, reduceWorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel } from "../src/world.js";
import { containmentInput } from "./containment.scenario.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";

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
  const settle = (value: object, space = "zone", actor = "visitor") => {
    const attribution = decodeAttributionEnvelope({
      ...base.attribution,
      principalId: "visitor",
      effectiveActorId: actor,
    });
    const { authorityDecisionId: _decision, ...intent } = attribution;
    const input = containmentInput(
      {
        ...base,
        partition: { ...base.partition, state },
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
  };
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
