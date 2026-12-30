// test-tier: 0
// test-seconds: 1
// test-claim: A world exposure sends fire and flood cues only through available senses and open exits.

import { decodePerceptionRecorded, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  elementImpressions,
  foldWorldPerceptions,
  initialWorldElements,
  LiveWorld,
  visitorDark,
  type WorldPerceptionPolicy,
} from "../src/index.js";
import { sensesOf, visitorsOf } from "../src/visitor/bodies.js";
import { runChain } from "./environment.scenario.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

it("resolves fire and flood by sense, range and access at the exposure revision", async () => {
  const here = (name: string) => mover(name, [0n, 0n]);
  const template = await spatialFixture([
    here("log"),
    here("witness"),
    here("nose"),
    here("denied"),
    mover("far", [30n, 0n]),
    mover("listener", [0n, 0n], { spaceId: "hall" as SpaceId }),
    mover("wader", [0n, 0n], { spaceId: "marsh" as SpaceId }),
  ]);
  const start = template.partition.state;
  const interval = template.pack.pack.policy.decisionIntervalMs;
  const flood = { subject: "marsh", fact: "water", value: "deep", status: "confirmed" };
  const elements = initialWorldElements(
    {
      entities: [{ id: "log" }],
      elementClasses: [{ material: "pine", class: "wood" }],
      game: { fire: true },
      facts: [
        flood,
        { subject: "zone", fact: "sky", value: "covered", status: "confirmed" },
        { subject: "log", fact: "material", value: "pine", status: "confirmed" },
        { subject: "log", fact: "heat", value: "burning", status: "confirmed" },
      ],
    },
    start.simulationTime,
    interval,
  )!;
  const state = createWorldState({ ...start, elements });
  const policy: WorldPerceptionPolicy = {
    actors: ["witness", "nose", "denied", "far", "listener", "wader"],
    policyVersion: "senses@1",
    modality: "sight",
    modalities: {},
    soundExits: { zone: ["hall"] },
    policy: {
      version: 3,
      modalities: ["sight", "smell", "sound"].map((modality) => ({ modality, range: 2 })),
      occlusions: [{ observerId: "nose", modality: "sight" }],
      attention: [{ observerId: "nose", modality: "sound" }],
      access: [{ observerId: "denied", effect: "deny" }],
      viewers: [],
      subscribers: [{ observerId: "far" }],
    },
  };
  const advance = runChain(
    { template, state, schedules: [] },
    "expose",
    start.simulationTime + interval,
  );
  const events = advance.events.map((kernelEvent, index) => ({
    kernelEvent,
    commandId: "expose",
    eventId: `step-${index}`,
  }));
  const folded = foldWorldPerceptions(state, events, policy);
  expect(folded.state.elements).toEqual(advance.world.state.elements);
  const records = folded.perceptions.flatMap(({ draft }) => {
    if (draft.type !== "PerceptionRecorded") return [];
    const p = decodePerceptionRecorded(draft.payload);
    return [[draft.actorId, p.sourceEventType, p.modality, p.detailLevel, p.perceived]];
  });
  const place = (spaceId: string) => ({
    spaceId,
    simulationTime: Number(start.simulationTime + interval),
    regionIds: [],
  });
  expect(records).toEqual([
    ["listener", "elements.changed", "sound", "reduced", place("hall")],
    ["nose", "elements.changed", "smell", "full", { ...place("zone"), elementCues: ["smoke"] }],
    [
      "wader",
      "elements.changed",
      "sight",
      "full",
      { ...place("marsh"), elementCues: ["floodwater", "splashing"] },
    ],
    [
      "witness",
      "elements.changed",
      "sight",
      "full",
      { ...place("zone"), elementCues: ["firelight", "smoke", "crackling"] },
    ],
  ]);
  const map = {
    entrySpaceId: "zone",
    entities: [],
    spaces: ["zone", "hall", "marsh"].map((id) => ({
      id,
      name: id,
      description: id,
      dark: true,
      exits: id === "hall" ? [{ name: "south", to: "zone" }] : [],
      lights: id === "zone" ? ["hall"] : [],
    })),
  };
  const senses = sensesOf(visitorsOf(folded.state), undefined);
  expect(map.spaces.map(({ id }) => visitorDark(map, id, folded.state, senses))).toEqual([
    false,
    false,
    true,
  ]);
  const hall = LiveWorld.from(state).place({ spaces: ["hall"], flames: true });
  expect(visitorDark(map, "hall", hall.state, sensesOf(visitorsOf(hall.state), undefined))).toBe(
    false,
  );
  hall.release();
  const visitor = {
    observerId: "scene:guest",
    spaceId: "zone",
    senses: ["hearing"],
    dark: true,
  } as const;
  expect(elementImpressions(state, policy, [], visitor).get(visitor.observerId)?.cues).toEqual([
    "crackling",
  ]);
  const adjacent = { ...visitor, spaceId: "hall", map, senses: ["hearing", "sight"] as const };
  expect(
    elementImpressions(state, undefined, "log", adjacent).get(visitor.observerId)?.cues,
  ).toEqual(["firelight", "crackling"]);
  expect(elementImpressions(state, undefined, "log", { ...adjacent, spaceId: "marsh" }).size).toBe(
    0,
  );
  const cues = (at: typeof state, rules: typeof policy | undefined, room: string, lid = true) => {
    const kind = { id: "fixture.object", mobility: "world", container: { open: lid } } as const;
    const mobility = { acceptsGifts: [], bindings: [], archetypes: [kind] };
    const senses = ["sight", "smell", "hearing"] as const;
    const listener = { ...visitor, spaceId: room, senses, map: { ...map, mobility } };
    return elementImpressions(at, rules, [], listener).get(visitor.observerId)?.fireCues;
  };
  const containment = { kind: "object", capacity: 1 } as const;
  const inside = { ...containment, containerId: "chest" as never };
  const boxed = createWorldState({
    ...state,
    entities: [
      ...state.entities.map((e) => (e.objectId === "log" ? { ...e, containment: inside } : e)),
      mover("chest", [0n, 0n], { containment }),
    ],
  });
  const all = [{ cue: "firelight" }, { cue: "smoke" }, { cue: "crackling" }];
  const south = all.map((cue) => ({ ...cue, exit: "south" }));
  for (const rules of [undefined, policy]) {
    for (const at of [state, boxed])
      expect([cues(at, rules, "zone"), cues(at, rules, "hall")]).toEqual([all, south]);
    expect(cues(boxed, rules, "zone", false)).toEqual(all.slice(1));
    expect(cues(boxed, rules, "hall", false)).toEqual(south.slice(1));
  }
  const occlusions = [{ observerId: visitor.observerId, modality: "smell" }];
  const blocked = { ...policy, policy: { ...policy.policy, occlusions } };
  expect(cues(state, blocked, "hall")).toEqual([south[0], south[2]]);
  const wet = createWorldState({
    ...start,
    elements: initialWorldElements(
      { entities: [], facts: [flood] },
      start.simulationTime,
      interval,
    )!,
  });
  expect(visitorDark(map, "hall", wet, sensesOf(visitorsOf(wet), undefined))).toBe(true);
  const flooded = runChain(
    { template, state: wet, schedules: [] },
    "flood",
    start.simulationTime + interval,
  );
  expect(flooded.events.some((event) => event.type === "elements.changed")).toBe(true);
  expect(
    elementImpressions(flooded.world.state, { ...policy, darkRooms: { marsh: ["marsh"] } }, []).get(
      "wader",
    )?.cues,
  ).toEqual(["splashing"]);
  expect(
    elementImpressions(wet, policy, [], {
      ...visitor,
      spaceId: "marsh",
      senses: ["sight", "hearing"],
    }).get(visitor.observerId)?.cues,
  ).toEqual(["splashing"]);
  expect(elementImpressions(wet, policy, [], visitor).size).toBe(0);
  const lamplit = createWorldState({
    ...wet,
    entities: [
      ...wet.entities,
      mover("lamp", [0n, 0n], { spaceId: "marsh" as SpaceId, burning: true }),
    ],
  });
  const timed = LiveWorld.from(lamplit).place({ timed: true, referenced: ["wader"] });
  const marsh = {
    ...policy,
    actors: ["wader"],
    darkRooms: { marsh: ["marsh"] },
    policy: { ...policy.policy, access: [], attention: [], occlusions: [], subscribers: [] },
  };
  for (const view of [lamplit, timed.state]) {
    expect(elementImpressions(view, marsh, []).get("wader")?.cues).toEqual([
      "floodwater",
      "splashing",
    ]);
  }
  timed.release();
  const liftMap = {
    ...map,
    fastenings: [
      { id: "lid", kind: "latch", on: { entityId: "box" }, withstands: 10, fastened: true },
    ],
  } as const;
  const inBox = (lid: "open" | "fastened") => {
    const spaceId = "marsh" as SpaceId;
    const boxed = createWorldState({
      ...wet,
      fastenings: { latches: { lid }, braces: [] },
      entities: [
        ...wet.entities,
        mover("box", [0n, 0n], { spaceId, containment: { kind: "object", capacity: 2 } }),
        mover("lamp", [0n, 0n], {
          spaceId,
          burning: true,
          containment: { kind: "object", capacity: 1, containerId: "box" as ObjectId },
        }),
      ],
    });
    return elementImpressions(boxed, { ...marsh, liftMap }, []).get("wader")?.cues;
  };
  expect(inBox("open")).toEqual(["floodwater", "splashing"]);
  expect(inBox("fastened")).toEqual(["splashing"]);
});
