// test-tier: 0
// test-seconds: 0.1
// test-claim: Replays private discoveries and passages and attributes each listener’s hearing to
//   the act moving a flame; what visitors brought is indexed without the rest of the pack; a sound
//   is aimed at the option chosen, though another shares its name

import {
  type CommandId,
  type EventId,
  type ObjectId,
  type PrincipalId,
  resolveEventType,
  type SpaceId,
  type WorldMembershipId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import { applyGameFact, createWorldState } from "@clockgrove/domain";
import {
  countListingSteps,
  decideVisitorAction,
  decideVisitorMobility,
  emptyVisitorSenses,
  hidesVisitorItems,
  indexVisitorMap,
  lookAsVisitor,
  type MobilityState,
  resolveVisitorTarget,
  sensesOf,
  type VisitorMap,
  visitorHandle,
  visitorItemsOf,
  visitorsOf,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  computePayloadHash,
  decodeVisitorHearing,
  JOURNAL_EVENT_REGISTRY,
  JOURNAL_EVENT_TYPES,
  recordVisitorFacts,
  settleVisitorSenses,
  visitorSoundChanges,
  withBrought,
  witnessedVisit,
} from "../src/index.js";
import { soundingFamily } from "../src/visitor/families/sounding.js";
import { operandsOf, withOperands } from "../src/visitor/operands.js";
import { settlePhysicalSounds } from "../src/visitor/senses.js";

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
    { ...label("lamp"), light: { flame: true, heat: true } },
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

type Recorded = Omit<Parameters<typeof decodeVisitorHearing>[0], "sequence">;
type Visitor = Parameters<typeof sensesOf>[1] & {};

/** What the world knows of a visitor, and every hearing, once `journal` is folded into it. */
function replayed(visitor: Visitor, journal: readonly Recorded[]) {
  const after = journal.reduce(recordVisitorFacts, state);
  return {
    senses: sensesOf(visitorsOf(after), visitor),
    hearings: journal
      .filter(({ type }) => type === "visitor.hearing")
      .map((event, index) => decodeVisitorHearing({ ...event, sequence: String(index + 1) })),
  };
}

it("rebuilds personal discoveries, passage memory and each hearing of a carried flame", () => {
  for (const type of ["visitor.sense", "visitor.hearing"]) {
    expect(resolveEventType(JOURNAL_EVENT_REGISTRY, type, 2)).toEqual({ type, schemaVersion: 2 });
    expect(JOURNAL_EVENT_TYPES).not.toContain(type);
  }
  let current: MobilityState = { state, possessions: [] };
  let senses = emptyVisitorSenses;
  const identity = (personaId: WorldPersonaId, member: string, principal = member) => ({
    personaId,
    principalId: principal as PrincipalId,
    worldMembershipId: member as WorldMembershipId,
  });
  const actor = identity(ada, "a");
  const second = identity(ada, "b", "a");
  const distant = identity(ada, "c");
  const other = identity(ben, "d");
  const outside = identity(cal, "e");
  let anchor = gate;
  const journal: Recorded[] = [actor, second].map((attribution, index) => {
    const payload = witnessedVisit({ kind: "joined", spaceId: gate }, state, "no-visitor-map");
    return {
      commandId: `join-${index}`,
      eventId: `join-${index}:event:0`,
      type: "VisitorTransition",
      attribution,
      payload,
      payloadHash: computePayloadHash(payload),
    };
  });
  const visitor = () => ({
    ...actor,
    senses,
    spaceId: anchor,
    roles: [],
    presentPersonas: [],
  });
  function act(id: string, action: Parameters<typeof settleVisitorSenses>[0]["action"]) {
    const commandId = id as CommandId;
    const attribution = actor;
    const before = visitor();
    if (action.kind === "move") {
      const payload = witnessedVisit(action.transition, current.state, "no-visitor-map");
      journal.push({
        commandId,
        attribution,
        eventId: `${id}:event:0` as EventId,
        type: "VisitorTransition",
        payload,
        payloadHash: computePayloadHash(payload),
      });
      anchor = action.transition.spaceId;
    }
    const result = settleVisitorSenses({
      policy,
      current,
      ...before,
      commandId,
      action,
      listeners: [
        { ...outside, spaceId: far },
        { ...other, spaceId: well },
        { ...second, spaceId: well },
        { ...actor, spaceId: anchor },
        { ...distant, spaceId: far },
      ],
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
  expect(act("feel", { kind: "touch" }).found).toEqual([
    { id: "visitor-object-2", name: "Key" },
    { id: "lamp", name: "lamp" },
  ]);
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
  const unseen = replayed(second, journal).senses;
  expect(unseen.burning).toEqual(["lamp"]);
  expect(resolveVisitorTarget(policy, current, { ...visitor(), senses: unseen }, "Bell")).toEqual({
    ok: false,
    code: "unknown-target",
    reason: "Try listening or feeling around here.",
  });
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
  // A sounding actor crosses with the visitor. Only the stationary listeners hear a change.
  const crossing = settleVisitorSenses({
    ...visitor(),
    current,
    policy: {
      ...policy,
      standingSounds: [
        {
          id: "tick",
          entityId: "lamp",
          radius: 0,
          description: "Tick.",
          stopped: "Gone.",
          returned: "Back.",
        },
      ],
    },
    perceivers: {
      policyVersion: "senses@1",
      actors: ["lamp", "hidden-key"],
      modality: "sound",
      modalities: {},
      policy: {
        version: 3,
        modalities: [{ modality: "sound", range: 1 }],
        viewers: [],
        subscribers: [],
        attention: [],
        occlusions: [],
        access: [],
      },
    },
    commandId: "cross" as CommandId,
    action: { kind: "move", after: carry.state, transition: move.transition },
    listeners: [
      { ...actor, spaceId: cave },
      { ...second, spaceId: cave },
    ],
    firstEventIndex: 2,
  });
  if (!crossing.ok) throw new Error(crossing.reason);
  expect(crossing.events.map((event) => event.payload)).toMatchObject([
    { ...second, kind: "sound-returned", text: "Back." },
    { observers: ["hidden-key"], standingSound: "I heard a sound stop: Tick. Gone." },
  ]);
  const game = applyGameFact(
    undefined,
    { action: "game-start", gameId: "g", game: "game", begins: true, players: [second] },
    0n,
  );
  const assigned = {
    ...game,
    open: game.open.map((g) => ({
      ...g,
      assignments: [{ by: second, start: { id: "ear", body: "listener" } }],
    })),
  };
  const physicalPolicy = {
    ...policy,
    bodies: [{ id: "quiet" }, { id: "listener" }],
    facts: [
      { subject: "quiet", fact: "senses", value: ["touch"] },
      { subject: "listener", fact: "senses", value: ["hearing"] },
    ],
    standingSounds: [
      {
        id: "tick",
        entityId: "lamp",
        radius: 0,
        description: "Tick.",
        stopped: "Gone.",
        returned: "Back.",
      },
    ],
  };
  const physical = settlePhysicalSounds({
    ...actor,
    commandId: "physical" as CommandId,
    policy: physicalPolicy,
    senses,
    firstEventIndex: 0,
    assignments: { games: assigned },
    occupants: () => [],
    before: (id) => current.state.entities.find((e) => e.objectId === id),
    action: { kind: "drop", after: (id) => carry.state.entities.find((e) => e.objectId === id) },
    listeners: [
      { ...actor, spaceId: cave },
      { ...second, spaceId: cave },
    ],
  });
  if (!physical.ok) throw new Error(physical.reason);
  expect(physical.events.map((e) => e.payload)).toMatchObject([
    { ...second, kind: "sound-returned", text: "Back." },
  ]);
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
  const history = replayed(actor, JSON.parse(JSON.stringify(journal)));
  expect(history.senses).toEqual(senses);
  expect(history.senses).toEqual({
    burning: [],
    shown: ["secret-id", "hidden-key"],
    discoveries: [
      { kind: "discovered", personaId: ada, objectId: "secret-id" },
      { kind: "discovered", personaId: ada, objectId: "hidden-key", touch: true },
    ],
    crossings: [{ kind: "moved", fromSpaceId: gate, spaceId: cave, exit: "down", personaId: ada }],
  });
  const back = (personaId: WorldPersonaId, memory = history.senses) =>
    decideVisitorAction(
      policy,
      cave,
      { kind: "move", exit: "up" },
      { personaId, senses: memory, state: current.state },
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
  expect(back(ada, replayed(second, journal).senses)).toEqual({
    ok: false,
    code: "too-dark",
    reason: "It is too dark to find that way.",
  });
  expect(visitorSoundChanges(history, actor)).toEqual([stop, resume]);
  expect(visitorSoundChanges(history, distant)).toEqual([]);
  expect(visitorSoundChanges(history, identity(ada, "a", "another"))).toEqual([]);
  expect(visitorSoundChanges(history, second)).toEqual([
    { kind: stop.kind, text: stop.text, eventId: "hearing:2" },
    { kind: resume.kind, text: resume.text, eventId: "hearing:5" },
  ]);
  expect(visitorSoundChanges(history, other)).toEqual([
    { kind: stop.kind, text: stop.text, eventId: "hearing:3" },
    { kind: resume.kind, text: resume.text, eventId: "hearing:6" },
  ]);
  expect(visitorSoundChanges(history, outside)).toEqual([]);
  expect(history.hearings[2]).toEqual({
    kind: "sound-stopped",
    text: "Silence.",
    soundId: "secret-hum",
    personaId: "ben",
    principalId: "d",
    worldMembershipId: "d",
    spaceId: "well",
    commandId: "descend",
    act: "move",
    eventId: "hearing:3",
    own: false,
  });
  // The actor in the cave heard the well through `in`; the two at the well heard it where they were.
  expect(history.hearings.map(({ exit }) => exit)).toEqual([
    "in",
    undefined,
    undefined,
    "in",
    undefined,
    undefined,
  ]);
  const forged = { kind: "discovered", personaId: ben, objectId: "secret-id" };
  expect(() =>
    replayed(actor, [
      ...journal.slice(0, 2),
      { ...journal[2]!, payload: forged, payloadHash: computePayloadHash(forged) },
    ]),
  ).toThrow();
  expect(() =>
    replayed(actor, [...journal.slice(0, 2), { ...journal[2]!, payloadHash: "wrong" }]),
  ).toThrow();
  expect(() =>
    replayed(actor, [{ ...journal.at(-1)!, commandId: "other" as CommandId }]),
  ).toThrow();
});

it("looks and indexes by what was brought alone, however many things the pack describes", () => {
  const brought = ["one", "two"].map((id) => ({
    objectId: id as ObjectId,
    mediaId: id,
    mediaKind: "photo" as const,
  }));
  const ids = ["two", "far-7", "one", "hidden-key", "nowhere"];
  // Both stand in the far room, where nothing else is.
  const world = createWorldState({
    ...state,
    entities: [
      ...state.entities,
      ...brought.map(({ objectId }) => ({ ...state.entities[0]!, objectId, spaceId: far })),
    ],
  });
  const counted = [128, 1_280, 12_800, 50_000].map((size) => {
    let described = 0;
    const entities = [
      ...policy.entities,
      ...Array.from({ length: size }, (_, index) => label(`far-${index}`)),
    ];
    const pack: VisitorMap = {
      ...policy,
      // Each description the pack's own list gives out is counted.
      entities: new Proxy(entities, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/u.test(key)) described += 1;
          return Reflect.get(target, key, receiver);
        },
      }),
    };
    indexVisitorMap(pack);
    described = 0;
    const { result, steps } = countListingSteps(() => {
      // Each thing brought replaces the place's list, and a look follows it.
      for (const list of [brought.slice(0, 1), brought]) {
        const look = lookAsVisitor(withBrought(pack, list as never), far, world, [], "public");
        expect(look.ok && look.entities.map(({ id }) => id)).toEqual(
          list.map(({ objectId }) => objectId),
        );
      }
      const map = withBrought(pack, brought as never);
      return { map, items: visitorItemsOf(map, ids), hides: hidesVisitorItems(map) };
    });
    expect(result.items.map(({ id }) => id)).toEqual(["hidden-key", "far-7", "one", "two"]);
    expect(result.hides).toBe(true);
    expect(described).toBe(0);
    // A thing keeps its handle, and the pack's own map knows nothing of what was brought.
    expect(visitorHandle(result.map, result.items[0]!)).toBe("visitor-object-2");
    expect(visitorItemsOf(pack, ids).map(({ id }) => id)).toEqual(["hidden-key", "far-7"]);
    return steps;
  });
  for (const steps of counted) expect(steps).toEqual(counted[0]);
});

it("aims a sound at the option chosen when a way out is named as a resident's id", () => {
  const scene = {
    people: [],
    residents: [{ id: "keeper", name: "Keeper" }],
    things: [],
    exits: [{ name: "keeper", description: "A door" }],
  };
  const sing = soundingFamily.offers!(scene as never)[0]!;
  const aimed = (which: string) => {
    const operands = operandsOf(sing, "sing", { a0_which: which });
    if (!("given" in operands)) throw new Error(JSON.stringify(operands));
    const { says, payload, resident } = withOperands(sing, operands, "sing");
    return { says, action: payload.action, resident };
  };
  expect(aimed("1")).toEqual({
    says: "sing aloud toward Keeper",
    action: { kind: "sing", at: { kind: "character", characterId: "keeper" } },
    resident: { id: "keeper", name: "Keeper" },
  });
  expect(aimed("2")).toEqual({
    says: "sing aloud toward the way “keeper”",
    action: { kind: "sing", at: { kind: "exit", exit: "keeper" } },
    resident: undefined,
  });
  expect(aimed("none")).toEqual({
    says: "sing aloud",
    action: { kind: "sing" },
    resident: undefined,
  });
});
