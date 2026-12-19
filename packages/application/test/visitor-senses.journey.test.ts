import {
  type CommandId,
  type EventId,
  type ObjectId,
  resolveEventType,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import {
  decideVisitorAction,
  decideVisitorMobility,
  emptyVisitorSenses,
  type MobilityState,
  resolveVisitorTarget,
  type VisitorMap,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  computePayloadHash,
  JOURNAL_EVENT_REGISTRY,
  JOURNAL_EVENT_TYPES,
  replayVisitorSenses,
  settleVisitorSenses,
  visitorSoundChanges,
  witnessedVisit,
} from "../src/index.js";

const ada = "ada" as WorldPersonaId;
const ben = "ben" as WorldPersonaId;
const cal = "cal" as WorldPersonaId;
const gate = "gate" as SpaceId;
const cave = "cave" as SpaceId;
const well = "well" as SpaceId;
const far = "far" as SpaceId;
const label = (id: string) => ({ id, name: id, description: id });
const spaces = [
  { ...label(gate), dark: true, exits: [{ name: "down", to: cave }] },
  {
    ...label(cave),
    dark: true,
    exits: [
      { name: "up", to: gate },
      { name: "in", to: well },
    ],
  },
  { ...label(well), exits: [{ name: "out", to: cave }] },
  { ...label(far), exits: [] },
];
const policy = {
  entrySpaceId: gate,
  spaces,
  spaceDefinitions: spaces.map(({ id }) => ({ id, parent: null, version: 1 })),
  entities: [
    { ...label("lamp"), light: true },
    { ...label("secret-id"), name: "Bell", discoverBy: "listen" },
    { ...label("hidden-key"), name: "Key", discoverBy: "touch" },
  ],
  mobility: {
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "world",
        rules: { pickup: "allow", moveWithinSpace: "allow", crossSpace: "allow" },
      },
    ],
    archetypes: [{ id: "fixture.object", mobility: "world" }],
    acceptsGifts: [],
  },
  standingSounds: [
    {
      id: "secret-hum",
      spaceId: well,
      radius: 1,
      silentWhenBurningIn: [cave],
      description: "Humming.",
      stopped: "Silence.",
      returned: "It resumes.",
    },
  ],
} as const satisfies VisitorMap & { spaceDefinitions: unknown };
const state = createWorldState({
  schemaVersion: 1,
  tenantId: "tenant",
  worldId: "world",
  timelineId: "live",
  partitionId: "partition",
  revision: 7n,
  simulationTime: 100n,
  weather: { rainIntensity: 0 },
  spatialFrames: [
    {
      frameId: "floor",
      version: 1,
      dimensions: 2,
      unit: { name: "millimetre", fractionalDigits: 0 },
      axes: {
        axes: [
          { name: "x", positiveDirection: "east" },
          { name: "y", positiveDirection: "north" },
        ],
      },
      origin: [0n, 0n],
      gravity: { kind: "constant-vector", vector: [0n, -9800n] },
    },
  ],
  entities: policy.entities.map(({ id: objectId }) => ({
    objectId,
    spaceId: gate,
    containment: { kind: "object", capacity: 1 },
    archetypeId: "fixture.object@1",
    pose: { frameId: "floor", frameVersion: 1, coordinates: [0n, 0n] },
    physics: { mass: 500, material: "oak", shape: "box", movable: true, breakable: false },
  })),
} as never);

it("rebuilds personal discoveries, passage memory and each hearing of a carried flame", () => {
  for (const type of ["visitor.sense", "visitor.hearing"]) {
    expect(resolveEventType(JOURNAL_EVENT_REGISTRY, type, 2)).toEqual({ type, schemaVersion: 2 });
    expect(JOURNAL_EVENT_TYPES).not.toContain(type);
  }
  let current: MobilityState = { state, possessions: [] };
  let senses = emptyVisitorSenses;
  const listeners = new Map([
    [cal, far],
    [ben, well],
    [ada, gate],
  ]);
  const journal: Parameters<typeof replayVisitorSenses>[1][number][] = [];
  const visitor = () => ({
    personaId: ada,
    senses,
    spaceId: listeners.get(ada)!,
    roles: [],
    presentPersonas: [],
  });
  function act(id: string, action: Parameters<typeof settleVisitorSenses>[0]["action"]) {
    const commandId = id as CommandId;
    const attribution = { personaId: ada };
    const before = visitor();
    if (action.kind === "move") {
      const payload = witnessedVisit(action.transition, current.state);
      journal.push({
        commandId,
        attribution,
        eventId: `${id}:event:0` as EventId,
        type: "VisitorTransition",
        schemaVersion: 2,
        privacyClass: "public_scene",
        payload,
        payloadHash: computePayloadHash(payload),
      });
      listeners.set(ada, action.transition.spaceId);
    }
    const result = settleVisitorSenses({
      policy,
      current,
      ...before,
      commandId,
      action,
      listeners,
      firstEventIndex: action.kind === "move" ? 2 : 0,
    });
    if (!result.ok) throw new Error(result.reason);
    senses = result.senses;
    const rows = result.events.map((event) => ({ ...event, commandId, attribution }));
    journal.push(...rows);
    return {
      found: result.found,
      answer: result.changes,
    };
  }
  expect(act("hear", { kind: "listen" }).found).toEqual([{ id: "visitor-object-1", name: "Bell" }]);
  expect(act("feel", { kind: "touch" }).found).toEqual([{ id: "visitor-object-2", name: "Key" }]);
  expect(resolveVisitorTarget(policy, current, visitor(), "visitor-object-1")).toEqual({
    ok: true,
    objectId: "secret-id",
  });
  expect(resolveVisitorTarget(policy, current, { ...visitor(), personaId: ben }, "Bell")).toEqual({
    ok: false,
    code: "unknown-target",
    reason: "Try listening or feeling around here.",
  });
  expect(act("burn", { kind: "light", target: "lamp" }).answer).toEqual([]);
  const pickup = decideVisitorMobility(policy, current, visitor(), {
    kind: "pickup",
    objectId: "lamp" as ObjectId,
  });
  if (!pickup.ok) throw new Error(pickup.reason);
  current = pickup;
  const move = decideVisitorAction(
    policy,
    gate,
    { kind: "move", exit: "down" },
    { ...visitor(), state: current.state },
  );
  if (!move.ok || move.transition?.kind !== "moved") throw new Error("expected crossing");
  const carry = decideVisitorMobility(policy, current, visitor(), {
    kind: "crossSpace",
    spaceId: move.spaceId,
    frameId: state.spatialFrames[0]!.frameId,
  });
  if (!carry.ok) throw new Error(carry.reason);
  const stop = {
    kind: "sound-stopped",
    text: "Silence.",
    cause: "descend",
    act: "move",
    eventId: "descend:event:2",
  };
  expect(
    act("descend", { kind: "move", after: carry.state, transition: move.transition }).answer,
  ).toEqual([stop]);
  current = carry;
  const resume = {
    kind: "sound-returned",
    text: "It resumes.",
    cause: "snuff",
    act: "extinguish",
    eventId: "snuff:event:1",
  };
  expect(act("snuff", { kind: "extinguish", target: "lamp" }).answer).toEqual([resume]);
  const history = replayVisitorSenses(emptyVisitorSenses, JSON.parse(JSON.stringify(journal)));
  expect(history.senses).toEqual(senses);
  expect(history.senses).toEqual({
    burning: [],
    discoveries: [
      { kind: "discovered", personaId: ada, objectId: "secret-id" },
      { kind: "discovered", personaId: ada, objectId: "hidden-key" },
    ],
    crossings: [{ kind: "moved", fromSpaceId: gate, spaceId: cave, exit: "down", personaId: ada }],
  });
  const back = (personaId: WorldPersonaId) =>
    decideVisitorAction(
      policy,
      cave,
      { kind: "move", exit: "up" },
      { personaId, senses: history.senses, state: current.state },
    );
  expect(back(ada)).toEqual({
    ok: true,
    spaceId: gate,
    transition: { kind: "moved", fromSpaceId: cave, spaceId: gate, exit: "up" },
  });
  expect(back(ben)).toEqual({
    ok: false,
    code: "too-dark",
    reason: "It is too dark to find that way.",
  });
  expect(visitorSoundChanges(history, ada)).toEqual([stop, resume]);
  expect(visitorSoundChanges(history, ben)).toEqual([
    { ...stop, eventId: "descend:event:3" },
    { ...resume, eventId: "snuff:event:2" },
  ]);
  expect(visitorSoundChanges(history, cal)).toEqual([]);
  expect(history.hearings[1]).toEqual({
    kind: "sound-stopped",
    text: "Silence.",
    soundId: "secret-hum",
    personaId: "ben",
    spaceId: "well",
    commandId: "descend",
    act: "move",
    eventId: "descend:event:3",
  });
  const forged = { kind: "discovered", personaId: ben, objectId: "secret-id" };
  expect(() =>
    replayVisitorSenses(emptyVisitorSenses, [
      { ...journal[0]!, payload: forged, payloadHash: computePayloadHash(forged) },
    ]),
  ).toThrow();
  expect(() =>
    replayVisitorSenses(emptyVisitorSenses, [{ ...journal[0]!, payloadHash: "wrong" }]),
  ).toThrow();
  expect(() =>
    replayVisitorSenses(emptyVisitorSenses, [
      { ...journal.at(-1)!, commandId: "other" as CommandId },
    ]),
  ).toThrow();
});
