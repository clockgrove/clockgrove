// test-tier: 0
// test-seconds: 1
// test-claim: Full witnesses learn the current water mark once per source, with dry marks visible and reduced sound private.
import {
  decodePerceptionRecorded,
  decodeSceneServerControl,
  type SpaceId,
} from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  elementImpressions,
  foldWorldPerceptions,
  initialWorldElements,
  type WorldPerceptionPolicy,
} from "../src/index.js";
import { runChain } from "./environment.scenario.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

it("filters moving water at each exposure before combining senses", async () => {
  const template = await spatialFixture([
    mover("witness", [0n, 0n]),
    mover("listener", [0n, 0n], { spaceId: "hall" as SpaceId }),
  ]);
  const start = template.partition.state;
  const interval = template.pack.pack.policy.decisionIntervalMs;
  const elements = initialWorldElements(
    { entities: [], facts: [] },
    start.simulationTime,
    interval,
    [
      {
        spaceId: "zone",
        levels: ["The floor is dry.", "Water laps at your boots."],
        level: 0,
        phase: 0,
        deepAt: 1,
        driver: "rise",
        every: 1,
      },
    ],
  )!;
  const state = createWorldState({ ...start, elements });
  const policy: WorldPerceptionPolicy = {
    actors: ["witness", "listener"],
    policyVersion: "senses@1",
    modality: "sight",
    modalities: {},
    soundExits: { zone: ["hall"] },
    policy: {
      version: 3,
      modalities: ["sight", "sound"].map((modality) => ({ modality, range: 2 })),
      occlusions: [],
      attention: [],
      access: [],
      viewers: [],
      subscribers: [],
    },
  };
  const visitor = {
    observerId: "scene:guest",
    spaceId: "zone",
    senses: ["sight", "hearing"],
    dark: false,
  } as const;
  expect(elementImpressions(state, undefined, [], visitor).get(visitor.observerId)).toMatchObject({
    cues: [],
    waterLevels: [{ level: 0, description: "The floor is dry." }],
  });
  expect(elementImpressions(state, undefined, [], { ...visitor, dark: true }).size).toBe(0);
  const advance = runChain(
    { template, state, schedules: [] },
    "expose",
    start.simulationTime + interval,
  );
  const folded = foldWorldPerceptions(
    state,
    advance.events.map((kernelEvent, index) => ({
      kernelEvent,
      commandId: "expose",
      eventId: `step-${index}`,
    })),
    policy,
  );
  const records = folded.perceptions.flatMap(({ draft }) =>
    draft.type === "PerceptionRecorded" ? [decodePerceptionRecorded(draft.payload)] : [],
  );
  const waterLevels = [{ level: 1, description: "Water laps at your boots." }];
  expect(records.map((p) => [p.detailLevel, p.perceived?.waterLevels])).toEqual([
    ["reduced", undefined],
    ["full", waterLevels],
  ]);
  expect(
    elementImpressions(folded.state, undefined, [], { ...visitor, senses: ["hearing"] }).get(
      visitor.observerId,
    )?.waterLevels,
  ).toEqual(waterLevels);
  const neighbour = {
    ...visitor,
    spaceId: "hall",
    map: {
      spaces: ["zone", "hall"].map((id) => ({
        id,
        name: id,
        description: id,
        exits: id === "hall" ? [{ name: "south", to: "zone" }] : [],
      })),
    },
  };
  for (const rules of [undefined, policy])
    expect(
      elementImpressions(folded.state, rules, [], neighbour).get(visitor.observerId),
    ).toMatchObject({
      cues: ["splashing"],
      waterCues: [{ cue: "splashing", exit: "south" }],
      waterLevels: [],
    });
  const frame = {
    protocolVersion: 1,
    type: "perception",
    cursor: "cursor",
    resolverVersion: "senses",
    reasonCode: "space-contents",
    modality: "sight",
    simulationTime: "1",
    spaceId: "zone",
    description: "Water laps at your boots.",
    waterLevels,
  };
  expect(decodeSceneServerControl({ ...frame, detailLevel: "full" })).toMatchObject({
    waterLevels,
  });
  expect(() => decodeSceneServerControl({ ...frame, detailLevel: "reduced" })).toThrow();
});
