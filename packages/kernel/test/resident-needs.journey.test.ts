// test-tier: 0
// test-seconds: 1
// test-claim: A ship without day or weather supports distinct crew needs and a trading robot with none.
import type { CommandId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  createDeterministicIdSource,
  executeWorldKernel,
  type WorldKernelInput,
} from "../src/index.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";

it("lets a robot answer a trade while the crew sleep and recharge at their own rates", async () => {
  const { weather: _, ...state } = scenarios.weather.initialState;
  const { pose, spaceId } = state.entities[0]!;
  const crew = ["engineer", "pilot", "robot"].map((objectId, index) => ({
    objectId,
    spaceId,
    pose,
    containment: { kind: "object", capacity: 10 },
    archetypeId: objectId + "@1",
    actor: {
      integratedAt: "0",
      meters:
        index === 2
          ? []
          : [
              {
                name: index ? "charge" : "sleep",
                value: 0,
                remainder: "0",
                perInterval: index ? 200 : 100,
                urgent: 50,
                harm: 75,
                ...(!index && { relief: "rest", reliefPerUnit: 80 }),
              },
            ],
    },
    ...(index === 1 ? {} : { resource: { kind: index ? "water" : "food", quantity: 2 } }),
  }));
  const policy = {
    schemaVersion: 1,
    version: "ship",
    decisionIntervalMs: "1000",
    trading: { schemaVersion: 1 },
    wellbeing: {
      schemaVersion: 1,
      healthLossPerInterval: 200,
      healthRecoveryPerInterval: 0,
      criticalHealth: 1000,
    },
    utility: {
      schemaVersion: 1,
      scorer: "clockgrove.routine-utility",
      scorerVersion: 1,
      expectationWeight: 0,
      travelWeight: 0,
      biteQuantity: 1,
      unitsPerSecond: "1000",
      perceptionRange: "0",
    },
  };
  let input = await scenarioInput({
    schemaVersion: 1,
    pack: { ...scenarios.weather.pack, policy, archetypes: crew.map((c) => c.archetypeId) },
    initialState: {
      ...state,
      entities: [
        ...crew,
        {
          objectId: "flask",
          archetypeId: "robot@1",
          spaceId,
          pose,
          containment: { kind: "object", capacity: 2, containerId: "engineer" },
          resource: { kind: "water", quantity: 0 },
        },
      ],
      trades: [],
      wellbeing: {
        entries: crew.map(({ objectId }) => ({
          objectId,
          health: 10000,
          healthRemainder: "0",
          integratedAt: "0",
          comfort: "comfortable",
        })),
      },
    },
  });
  function act(type: string, actorId: string, payload: object) {
    if (input.input.kind !== "command") throw new Error("expected command");
    const commandId = type as CommandId;
    const attribution = { ...input.attribution, effectiveActorId: actorId };
    const { authorityDecisionId: _, ...intent } = attribution;
    const command = {
      ...input.input.command,
      commandId,
      type,
      attribution: intent,
      expected: { partitionRevision: input.partition.revision },
      payload: { schemaVersion: 1, ...payload },
    };
    const result = executeWorldKernel(
      {
        ...input,
        attribution,
        input: { kind: "command", command },
        ids: createDeterministicIdSource({ commandId, eventIndex: 0, randomStream: "routine" }),
      } as WorldKernelInput,
      { mode: "test" },
    );
    if (!result.ok) throw new Error(type + JSON.stringify(result.error));
    const { state, schedules } = result.result;
    input = {
      ...input,
      schedules,
      partition: { ...input.partition, state, revision: state.revision },
      simulationTime: state.simulationTime,
    };
    return result.result;
  }
  const tradeId = "supplies";
  expect(
    act("trade.offer", "engineer", {
      tradeId,
      actorId: "engineer",
      toActorId: "robot",
      give: { objectId: "engineer", kind: "food", quantity: 1 },
      want: { objectId: "robot", kind: "water", quantity: 1 },
      receiveObjectId: "flask",
    }).state.trades,
  ).toHaveLength(1);
  expect(
    act("trade.decline", "robot", { tradeId, actorId: "robot" }).events.map((e) => e.type),
  ).toEqual(["trade.declined"]);
  const result = act("world.advance", "engineer", {
    targetTime: 1000n,
    maxInputs: 32,
    maxEvents: 128,
  });
  expect(
    result.state.entities
      .filter((e) => e.actor)
      .map((e) => [e.objectId, e.selectedAction?.kind, e.actor!.meters.map((m) => m.value)]),
  ).toEqual([
    ["engineer", "rest", [0]],
    ["pilot", "stay", [200]],
    ["robot", "stay", []],
  ]);
  expect(result.state.wellbeing!.entries.map((e) => e.health)).toEqual([10000, 9875, 10000]);
  expect(
    result.events
      .filter((e) => e.type === "needs.threshold-crossed")
      .map((e) => [e.simulationTime, e.payload.need]),
  ).toEqual([
    [250n, "charge"],
    [500n, "sleep"],
    [1000n, "sleep"],
  ]);
});
