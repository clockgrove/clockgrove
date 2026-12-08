import {
  authoringCommandType,
  decodeAttributionEnvelope,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import { type CompiledAuthoringCommand, fixedPoint, reduceWorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  type AuthoringKernelInput,
  createDeterministicIdSource,
  executeWorldKernel,
} from "../src/index.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";

it("replays attributed space and rain operations in order under branch authoring authority", async () => {
  const template = await scenarioInput(scenarios.weather);
  if (template.input.kind !== "command") throw new Error("expected a command");
  const attribution = decodeAttributionEnvelope({
    ...template.attribution,
    principalId: "creator",
    worldMembershipId: "creator-membership",
  });
  const { authorityDecisionId, ...intent } = attribution;
  const region = {
    regionId: "pond",
    version: 1,
    frameId: decodeOpaqueId("zone-ground", "SpatialFrameId"),
    frameVersion: 1,
    shape: { kind: "circle", center: [fixedPoint(5n), fixedPoint(5n)], radius: fixedPoint(2n) },
  } as const;
  const ops: CompiledAuthoringCommand["payload"][] = [
    {
      schemaVersion: 1,
      opId: "make",
      target: "space",
      action: "create",
      id: "pond",
      symbol: null,
      region,
    },
    {
      schemaVersion: 1,
      opId: "resize",
      target: "space",
      action: "update",
      id: { id: "pond" },
      region: { ...region, shape: { ...region.shape, radius: fixedPoint(3n) } },
    },
    {
      schemaVersion: 1,
      opId: "rain",
      action: "seed",
      kind: "environment",
      field: "weather.rainIntensity",
      value: 6400,
    },
    { schemaVersion: 1, opId: "remove", target: "space", action: "remove", id: { id: "pond" } },
  ];
  let state = template.partition.state;
  for (const payload of ops) {
    const commandId = decodeOpaqueId(payload.opId, "CommandId");
    const step: AuthoringKernelInput = {
      ...template,
      attribution,
      partition: { ...template.partition, revision: state.revision, state },
      input: {
        kind: "command",
        command: {
          ...template.input.command,
          commandId,
          expected: { partitionRevision: state.revision },
          type: authoringCommandType(payload),
          attribution: intent,
          payload,
        },
      },
      ids: createDeterministicIdSource({ commandId, eventIndex: 0, randomStream: "routine" }),
    };
    expect(executeWorldKernel(step).ok).toBe(false);
    const accepted = executeWorldKernel({ ...step, branchAuthoringAuthorized: true });
    if (!accepted.ok) throw new Error(JSON.stringify(accepted.error));
    expect(accepted.result.events.at(-1)).toMatchObject({
      type: payload.action === "seed" ? "weather.changed" : "space.authored",
      attribution: {
        authorityDecisionId,
        principalId: "creator",
        worldMembershipId: "creator-membership",
      },
    });
    expect(accepted.result.events.reduce(reduceWorldEvent, state)).toEqual(accepted.result.state);
    state = accepted.result.state;
    if ("region" in payload)
      expect(state.spatialRegions?.find((r) => r.regionId === "pond")).toEqual(payload.region);
  }
  expect(state.spatialRegions?.find((r) => r.regionId === "pond")).toBeUndefined();
  expect(state.weather.rainIntensity).toBe(6400);
});
