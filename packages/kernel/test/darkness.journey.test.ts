// test-tier: 0
// test-seconds: 0.1
// test-claim: Visitors navigate darkness, discover objects and hear attributed sound changes with
//   replayable sensory state

import type { CommandId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { expect, expectTypeOf, it } from "vitest";
import {
  audibleStandingSounds,
  burningSpaces,
  decideVisitorAction,
  decideVisitorMobility,
  decideVisitorSense,
  decideVisitorUse,
  emptyVisitorSenses,
  lookAsVisitor,
  type MobilityState,
  replayVisitorSense,
  resolveAnchoredPerception,
  resolveVisitorSource,
  resolveVisitorTarget,
  standingSoundChanges,
  type VisitorMap,
  type VisitorSenseFact,
  visitorDark,
  visitorRoomSight,
} from "../src/index.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const zone = "zone" as SpaceId;
const hall = "hall" as SpaceId;
const port = "port" as SpaceId;
const ada = "ada" as WorldPersonaId;
const ben = "ben" as WorldPersonaId;
const label = (id: string) => ({ id, name: id, description: id });
const spaces = [
  {
    ...label(zone),
    dark: true,
    lights: [hall],
    exits: [
      { name: "east", to: hall },
      { name: "out", to: port, lit: true },
    ],
  },
  {
    ...label(hall),
    dark: true,
    exits: [
      { name: "west", to: zone },
      { name: "up", to: port },
    ],
  },
  { ...label(port), dark: true, exits: [{ name: "down", to: hall }] },
];
const policy = {
  entrySpaceId: zone,
  spaces,
  spaceDefinitions: spaces.map(({ id }) => ({ id, version: 1, parent: null })),
  entities: [
    { ...label("lamp"), light: { flame: true, heat: true } },
    { ...label("ruby"), name: "gem", discoverBy: "listen" },
    { ...label("key"), discoverBy: "touch" },
    { ...label("red"), group: "stones" },
    { ...label("blue"), group: "stones" },
  ],
  mobility: {
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "fixture",
        rules: {
          moveWithinSpace: "allow",
          pickup: "allow",
          drop: "allow",
          placeInContainer: "allow",
          removeFromContainer: "allow",
        },
      },
    ],
    acceptsGifts: [],
    archetypes: [{ id: "fixture.object", mobility: "world", container: { open: true } }],
  },
  standingSounds: [
    {
      id: "hum",
      spaceId: port,
      radius: 2,
      silentWhenBurningIn: [zone, hall],
      description: "Humming.",
      stopped: "It stops.",
      returned: "It resumes.",
    },
  ],
} as const satisfies VisitorMap & { spaceDefinitions: unknown };

async function visit() {
  const input = await spatialFixture(
    policy.entities.map(({ id }) =>
      mover(id, [0n, 0n], { containment: { kind: "object", capacity: 1 } }),
    ),
  );
  const state = input.partition.state;
  let current: MobilityState = { state, possessions: [] };
  const journal: VisitorSenseFact[] = [];
  let senses = emptyVisitorSenses;
  const visitor = () => ({
    spaceId: zone,
    personaId: ada,
    roles: [],
    presentPersonas: [ada],
    senses,
  });
  function record(fact: VisitorSenseFact) {
    journal.push(fact);
    senses = replayVisitorSense(senses, fact);
  }
  function act(action: Parameters<typeof decideVisitorSense>[3]) {
    const result = decideVisitorSense(policy, current, visitor(), action);
    if (!result.ok) throw new Error(result.reason);
    result.facts.forEach(record);
    return result.found;
  }
  function move(kind: "pickup" | "drop", id: string) {
    const result = decideVisitorMobility(policy, current, visitor(), {
      kind,
      objectId: id as ObjectId,
    });
    if (result.ok) current = result;
    return result;
  }
  return {
    input,
    state,
    visitor,
    journal,
    record,
    act,
    move,
    look: (room = zone) => lookAsVisitor(policy, room, state, current.possessions, visitor()),
    target: (name: string) => resolveVisitorTarget(policy, current, visitor(), name),
    physical: () => current,
    flames: () => new Set(burningSpaces(state, senses)),
  };
}

it("blocks sight until a carried or dropped lamp lights this room and its named neighbour", async () => {
  const { input, state, visitor, look, act, move } = await visit();
  const sight = () =>
    resolveAnchoredPerception(
      state,
      {
        eventId: "drop",
        commandId: "remove",
        kernelEvent: {
          tenantId: state.tenantId,
          worldId: state.worldId,
          timelineId: state.timelineId,
          partitionId: state.partitionId,
          attribution: input.attribution,
          policyVersions: input.policies.policyVersions,
          simulationTime: state.simulationTime,
          schemaVersion: 1,
          type: "containment.removed",
          payload: { objectId: "lamp" as ObjectId, containerId: "red" as ObjectId },
        },
      },
      {
        policyVersion: "senses@1",
        actors: [],
        modality: "sight",
        modalities: {},
        policy: {
          version: 3,
          modalities: [{ modality: "sight", range: 10 }],
          viewers: [],
          subscribers: [],
          attention: [],
          occlusions: [],
          access: [],
        },
      },
      { spaceId: zone, observerId: "persona:ada", ceiling: "full" },
      { ...visitor(), policy },
    );
  expect(look()).toEqual({
    ok: true,
    spaceId: zone,
    name: "Darkness",
    description: "It is too dark to see.",
    exits: [],
    entities: [],
  });
  expect(sight()).toBeUndefined();
  expect(move("pickup", "lamp").ok).toBe(true);
  act({ kind: "light", target: "lamp" });
  expect(sight()?.modality).toBe("sight");
  expect(look(hall)).toMatchObject({ name: "hall" });
  expect(look(port)).toMatchObject({ name: "Darkness" });
  act({ kind: "extinguish", target: "lamp" });
  expect(move("drop", "lamp").ok).toBe(true);
  expect(move("pickup", "lamp").ok).toBe(true);
  expect(move("drop", "lamp").ok).toBe(true);
  act({ kind: "light", target: "lamp" });
  expect(look()).toMatchObject({
    name: "zone",
    entities: [label("lamp"), { id: "visitor-group-3", name: "stones", description: "red" }],
  });
});

it("remembers both directions per visitor and permits lit exits", async () => {
  const { state, visitor, act, record } = await visit();
  const go = (room: SpaceId, exit: string, personaId = ada) =>
    decideVisitorAction(policy, room, { kind: "move", exit }, { ...visitor(), personaId, state });
  expect(go(zone, "east")).toEqual({
    ok: false,
    code: "too-dark",
    reason: "It is too dark to find that way.",
  });
  expect(go(zone, "out")).toMatchObject({ ok: true, spaceId: port });
  act({ kind: "light", target: "lamp" });
  const first = go(zone, "east");
  if (!first.ok || first.transition?.kind !== "moved") throw new Error("missing crossing");
  record({ ...first.transition, personaId: ada });
  act({ kind: "extinguish", target: "lamp" });
  expect(go(hall, "west")).toMatchObject({ ok: true, spaceId: zone });
  expect(go(zone, "east")).toMatchObject({ ok: true, spaceId: hall });
  expect(go(hall, "west", ben)).toMatchObject({ ok: false, code: "too-dark" });
});

it("remembers the bridge and its return without learning a parallel tunnel", async () => {
  const { state, visitor, record } = await visit();
  const routes = {
    ...policy,
    spaces: [
      {
        ...label(zone),
        dark: true,
        exits: [
          { name: "bridge", to: hall, lit: true, reverse: "back" },
          { name: "tunnel", to: hall },
        ],
      },
      {
        ...label(hall),
        dark: true,
        exits: [
          { name: "back", to: zone },
          { name: "crawl", to: zone },
        ],
      },
    ],
  };
  function go(room: SpaceId, exit: string) {
    const result = decideVisitorAction(
      routes,
      room,
      { kind: "move", exit },
      { ...visitor(), state },
    );
    if (result.ok && result.transition?.kind === "moved")
      record({ ...result.transition, personaId: ada });
    return result;
  }
  expect(go(zone, "bridge").ok).toBe(true);
  expect(go(hall, "crawl")).toMatchObject({ code: "too-dark" });
  expect(go(hall, "back").ok).toBe(true);
  expect(go(zone, "tunnel")).toMatchObject({ code: "too-dark" });
  record({ kind: "moved", fromSpaceId: zone, spaceId: hall, personaId: ada, exit: "tunnel" });
  expect(go(zone, "tunnel").ok).toBe(true);
});

it("keeps undiscovered member aliases private while answering collective names", async () => {
  const { act, visitor, physical } = await visit();
  const hidden = {
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "blue" ? { ...item, name: "sapphire", discoverBy: "touch" as const } : item,
    ),
  };
  const resolve = (name: string) => resolveVisitorTarget(hidden, physical(), visitor(), name);
  act({ kind: "light", target: "lamp" });
  for (const guess of ["blue", "sapphire", "visitor-object-4", "missing"])
    expect(resolve(guess)).toMatchObject({ ok: false, code: "unknown-target" });
  for (const collective of ["stones", "visitor-group-3"])
    expect(resolve(collective)).toMatchObject({ ok: false, code: "group" });
});

it("answers as unknown for a child until its open container has been found", async () => {
  const { visitor, physical, move, record } = await visit();
  expect(move("pickup", "lamp").ok).toBe(true);
  const placed = decideVisitorMobility(
    policy,
    physical(),
    {
      ...visitor(),
      senses: {
        ...emptyVisitorSenses,
        discoveries: [{ kind: "discovered", objectId: "key" as ObjectId, personaId: ada }],
      },
    },
    { kind: "placeInContainer", objectId: "lamp" as ObjectId, containerId: "key" as ObjectId },
  );
  if (!placed.ok) throw new Error(placed.reason);
  const find = (target: string) => resolveVisitorTarget(policy, placed, visitor(), target);
  expect(find("lamp")).toEqual({
    ok: false,
    code: "unknown-target",
    reason: "Try listening or feeling around here.",
  });
  expect(
    resolveVisitorTarget(
      policy,
      placed,
      { ...visitor(), issued: new Map([["offered", "lamp" as ObjectId]]) },
      "offered",
    ),
  ).toEqual(find("missing"));
  expect(resolveVisitorSource(policy, placed, visitor(), "lamp")).toBeUndefined();
  expect(
    decideVisitorMobility(policy, placed, visitor(), {
      kind: "pickup",
      objectId: "lamp" as ObjectId,
    }),
  ).toMatchObject({ ok: false, code: "unknown-target" });
  const touch = decideVisitorSense(policy, placed, visitor(), { kind: "touch" });
  if (!touch.ok) throw new Error(touch.reason);
  touch.facts.forEach(record);
  expect(find("lamp")).toEqual({ ok: true, objectId: "lamp" });
});

it("answers for the group when removing a member from an open container in light", async () => {
  const { record, visitor, physical, move } = await visit();
  expect(move("pickup", "red").ok).toBe(true);
  const ids = { objectId: "red" as ObjectId, containerId: "lamp" as ObjectId };
  const placed = decideVisitorMobility(policy, physical(), visitor(), {
    kind: "placeInContainer",
    ...ids,
  });
  if (!placed.ok) throw new Error(placed.reason);
  expect(resolveVisitorTarget(policy, placed, visitor(), "red")).toEqual({
    ok: true,
    objectId: "red",
  });
  expect(
    decideVisitorSense(policy, placed, visitor(), { kind: "light", target: "red" }),
  ).toMatchObject({ ok: false, code: "unknown-target" });
  const light = decideVisitorSense(policy, placed, visitor(), { kind: "light", target: "lamp" });
  if (!light.ok) throw new Error(light.reason);
  light.facts.forEach(record);
  expect(
    decideVisitorSense(policy, placed, visitor(), { kind: "extinguish", target: "red" }),
  ).toMatchObject({ ok: false, code: "group" });
  expect(resolveVisitorTarget(policy, placed, visitor(), "red")).toEqual({
    ok: false,
    code: "group",
    reason: "You cannot tell stones apart in the light.",
  });
  expect(
    decideVisitorMobility(policy, placed, visitor(), { kind: "removeFromContainer", ...ids }),
  ).toMatchObject({ ok: false, code: "group" });
  const closed = {
    ...policy,
    mobility: {
      ...policy.mobility,
      archetypes: [
        { id: "fixture.object", mobility: "world" as const, container: { open: false } },
      ],
    },
  };
  expect(resolveVisitorTarget(closed, placed, visitor(), "red")).toMatchObject({
    code: "unknown-target",
  });
});

it("checks only discoveries matching the sense and refuses an applicable batch atomically", async () => {
  const { physical, visitor } = await visit();
  const ruby = {
    entityId: "ruby",
    state: "found",
    actions: ["listen"],
    reason: "Listen.",
  } as const;
  const key = { entityId: "key", state: "found", actions: ["touch"], reason: "Touch." } as const;
  const map = { ...policy, stateConditions: [ruby, key] };
  for (const [kind, objectId] of [
    ["listen", "ruby"],
    ["touch", "key"],
  ] as const) {
    expect(decideVisitorSense(map, physical(), visitor(), { kind })).toMatchObject({
      ok: true,
      facts: [{ kind: "discovered", personaId: ada, objectId }],
    });
  }
  const blocked = {
    ...policy,
    stateConditions: [ruby, { ...key, actions: ["listen"], dark: false, reason: "Needs light." }],
  } as const;
  expect(decideVisitorSense(blocked, physical(), visitor(), { kind: "listen" })).toEqual({
    ok: false,
    code: "state-condition",
    reason: "Needs light.",
  });
});

it("keeps discoveries personal and answers individual lit requests collectively", async () => {
  const { act, target, move, physical, visitor } = await visit();
  expect(target("gem")).toEqual({
    ok: false,
    code: "unknown-target",
    reason: "Try listening or feeling around here.",
  });
  expect(move("pickup", "ruby")).toMatchObject({ ok: false, code: "unknown-target" });
  expect(act({ kind: "listen" })).toEqual([{ id: "visitor-object-1", name: "gem" }]);
  expect(target("ruby").ok).toBe(false);
  expect(target("gem")).toEqual({ ok: true, objectId: "ruby" });
  expect(
    resolveVisitorTarget(policy, physical(), { ...visitor(), personaId: ben }, "visitor-object-1")
      .ok,
  ).toBe(false);
  expect(move("pickup", "ruby").ok).toBe(true);
  expect(target("key").ok).toBe(false);
  expect(act({ kind: "touch" })).toEqual([{ id: "visitor-object-2", name: "key" }]);
  expect(target("red").ok).toBe(true);
  act({ kind: "light", target: "lamp" });
  expect(target("red")).toEqual({
    ok: false,
    code: "group",
    reason: "You cannot tell stones apart in the light.",
  });
  expect(move("pickup", "blue")).toMatchObject({ ok: false, code: "group" });
  expect(
    decideVisitorUse(policy, physical(), visitor(), {
      toolId: "lamp" as ObjectId,
      targetId: "red" as ObjectId,
      use: "strike",
    }),
  ).toMatchObject({ ok: false, code: "group" });
  expect(physical().possessions.map((p) => p.objectId)).toEqual(["ruby"]);
});

it("attributes every distant silence and return and replays the sensory journal exactly", async () => {
  const { act, flames, visitor, journal } = await visit();
  const listeners = new Map([
    [ben, port],
    [ada, zone],
  ]);
  const before = flames();
  expect(audibleStandingSounds(policy, zone, before)).toEqual(["Humming."]);
  act({ kind: "listen" });
  act({ kind: "light", target: "lamp" });
  const lit = flames();
  expect(audibleStandingSounds(policy, zone, lit)).toEqual([]);
  const changes = (id: string, a: Set<SpaceId>, b: Set<SpaceId>) =>
    standingSoundChanges(policy, id as CommandId, listeners, a, b);
  const recipients = [
    { personaId: ada, spaceId: zone },
    { personaId: ben, spaceId: port },
  ];
  expect(changes("ignite", before, lit)).toEqual(
    recipients.map((r) => ({
      ...r,
      kind: "sound-stopped",
      soundId: "hum",
      commandId: "ignite",
      text: "It stops.",
    })),
  );
  expect(changes("walk", lit, new Set([hall]))).toEqual([]);
  act({ kind: "extinguish", target: "lamp" });
  expect(changes("snuff", lit, flames())).toEqual(
    recipients.map((r) => ({
      ...r,
      kind: "sound-returned",
      soundId: "hum",
      commandId: "snuff",
      text: "It resumes.",
    })),
  );
  expect(visitor().senses).toEqual({
    burning: [],
    crossings: [],
    discoveries: [{ kind: "discovered", personaId: ada, objectId: "ruby" }],
  });
  expect(journal.reduce(replayVisitorSense, emptyVisitorSenses)).toStrictEqual(visitor().senses);
});

it("reports neighbouring illumination only to listeners within the source radius", async () => {
  const { state } = await visit();
  const map = {
    ...policy,
    spaces: [
      { ...spaces[0]!, exits: [{ name: "east", to: hall }] },
      { ...spaces[1]!, lights: [zone] },
      spaces[2]!,
    ],
    standingSounds: [
      {
        id: "pulse",
        entityId: "key",
        radius: 1,
        silentWhenLit: true,
        description: "A pulse",
        stopped: "Gone.",
        returned: "Back.",
        fromByExit: { west: "from the west." },
      },
    ],
  };
  const listeners = new Map([
    [ada, hall],
    [ben, port],
  ]);
  expect(audibleStandingSounds(map, hall, new Set(), state)).toEqual(["A pulse from the west."]);
  const command = "ignite" as CommandId;
  const burning = new Set([hall]);
  expect(
    standingSoundChanges(map, command, listeners, new Set(), burning, {
      before: state,
      after: state,
    }),
  ).toEqual([
    {
      kind: "sound-stopped",
      soundId: "pulse",
      commandId: command,
      personaId: ada,
      spaceId: hall,
      text: "Gone.",
    },
  ]);
});

it("requires the observer and distinguishes a shared flame from personal sight", async () => {
  const { state, visitor, act } = await visit();
  expectTypeOf<Parameters<typeof visitorDark>["length"]>().toEqualTypeOf<4>();
  expectTypeOf<Parameters<typeof visitorRoomSight>["length"]>().toEqualTypeOf<4>();
  const litState = {
    ...state,
    entities: state.entities.map((e) =>
      e.objectId === "lamp"
        ? { ...e, burning: true as const, heldBy: { kind: "persona" as const, personaId: ada } }
        : e,
    ),
  };
  expect(lookAsVisitor(policy, zone, litState, [], "public")).toMatchObject({ name: "zone" });
  expect(visitorDark(policy, zone, state, visitor().senses)).toBe(true);
  act({ kind: "light", target: "lamp" });
  expect(visitorRoomSight(policy, zone, state, visitor().senses).visible).toBe(true);
  expect(
    visitorRoomSight({ ...policy, bodySenses: ["touch"] }, zone, state, visitor().senses),
  ).toMatchObject({ dark: false, visible: false, unseenName: "Somewhere" });
});
