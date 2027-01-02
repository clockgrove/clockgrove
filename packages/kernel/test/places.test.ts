// test-tier: 0
// test-seconds: 0.5
// test-claim: A character that goes into a room of another place ends its walk and its talk, takes
//   what it holds, as wet and tired as they were, and is nowhere until that place records it; a room
//   no way leads to refuses it, and so does a lift several people hold up. What it heard on its
//   stances goes with it, and its search ends; a search takes no way through another place. What it
//   weighs and what is tied to it go too, and the latch that drives a place's water stays. Moving
//   water starts in the place of its room, a seller with the stock. What a player brought or a
//   stall sells stays, and neither parent of a child on its way goes without the other. Whoever may act
//   in one room mends no surface in another

import type {
  EventId,
  ObjectId,
  PrincipalId,
  ScheduleId,
  SimTimeMs,
  SpaceId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import {
  characterHolder,
  createWorldState,
  heldInPlace,
  LIFECYCLE_MAX_ENTRIES,
  openExchanges,
  type PlaceDeparture,
  type Pursuit,
  splitIntoPlaces,
  type WaterBody,
  type WorldState,
  withWaterBodies,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel, type WorldKernelInput } from "../src/index.js";
import { goingAlong } from "../src/visitor/characters.js";
import type { WorldContext } from "../src/world/input.js";
import { outsideRoom } from "../src/world/places.js";
import { searchMove } from "../src/world/pursuit.js";
import { decisionSchedule } from "../src/world/schedules.js";
import {
  GROUND,
  movementInput,
  mover,
  spatialFixture,
  startPayload,
  toPose,
} from "./spatial.scenario.js";

const GOER = "goer" as ObjectId;
const talker = { conversationMode: "cognitive" } as object;
const holds = (capacity: number, containerId?: string) =>
  ({ containment: { kind: "object", capacity, ...(containerId && { containerId }) } }) as object;
const YARD = "yard-ground" as typeof GROUND;
const yard = { spaceId: "yard" as SpaceId, frameId: YARD, placeId: "outside" };

const heardTrue = (actorId: string) => ({ actorId, subjectId: "gate", claimId: "gate-shut" });
const heardFalse = (actorId: string) => ({
  ...heardTrue(actorId),
  id: "heard:gate",
  people: [{ principalId: "p-player", personaId: "player" }],
  games: [],
});
const trail = (objectId: ObjectId, spaceId: string, now: bigint): Pursuit => ({
  objectId,
  cause: "seen",
  visitorKey: "player",
  personaId: "player" as WorldPersonaId,
  spaceId: spaceId as SpaceId,
  sense: "sight",
  nextAt: (now + 3000n) as SimTimeMs,
  status: "searching",
});

/** Runs one command of `GOER`'s on a state, beside what `base` gives every command. */
const stepOn =
  (base: WorldKernelInput) =>
  (state: WorldState, type: string, payload: object, extra: Partial<WorldKernelInput> = {}) => {
    const input = movementInput(
      { ...base, partition: { ...base.partition, revision: state.revision, state } },
      type,
      { schemaVersion: 1, ...payload },
      type,
    ) as WorldKernelInput;
    if (input.input.kind !== "command") throw new Error("command fixture required");
    const { command } = input.input;
    const by = { effectiveActorId: GOER };
    return executeWorldKernel(
      {
        ...input,
        ...extra,
        attribution: { ...input.attribution, ...by },
        input: {
          kind: "command",
          command: { ...command, attribution: { ...command.attribution, ...by } },
        },
      },
      { mode: "test" },
    );
  };

it("sends a character that walks on into another place out of this one", async () => {
  const base = await spatialFixture([
    mover(GOER, [0n, 0n], { ...talker, ...holds(1) }),
    mover("lamp", [0n, 0n], holds(1, GOER)),
    mover("beam", [0n, 0n], holds(1)),
    mover("stayer", [0n, 0n], talker),
  ]);
  const step = stepOn(base);
  const done = (outcome: ReturnType<typeof step>) => {
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    return outcome.result;
  };
  /** Things that take water, each soaked. */
  const soaked = (...ids: string[]) => ({
    integratedAt: base.partition.state.simulationTime,
    intervalMs: 60_000n,
    fire: false,
    covered: [],
    water: [],
    spilled: [],
    fuels: ids.map((id) => ({ id, sealed: [], declared: true, unburnable: false })),
    things: Object.fromEntries(
      ids.map((id) => [id, { wetness: "soaked" as const, heat: "cold" as const }]),
    ),
  });
  const tiredUntil = (base.partition.state.simulationTime + 5_000n) as SimTimeMs;
  const here = createWorldState({
    ...base.partition.state,
    entities: base.partition.state.entities.map((entity) =>
      entity.objectId === GOER ? { ...entity, tiredUntil } : entity,
    ),
    elements: soaked("lamp"),
    place: { placeId: "inside", first: true },
    exchanges: [{ actorId: GOER, personaId: "player", until: 60_000n as SimTimeMs }],
    stances: { ended: [heardTrue(GOER), heardTrue("stayer")], closed: [heardFalse(GOER)] },
    keptPromises: [GOER, "stayer"],
    residentRounds: [{ actorId: GOER, index: 1, nextAt: tiredUntil }],
    pursuits: [trail(GOER, "zone", base.partition.state.simulationTime)],
  });
  const walking = done(
    step(
      here,
      "movement.start",
      startPayload(GOER, toPose(8000n, 0n), { observeUntil: here.simulationTime }) as object,
    ),
  ).state;

  const rooms = [
    { id: "zone", frameId: GROUND, exits: ["yard"] },
    { id: "yard", frameId: YARD, exits: [] },
    { id: "loft", frameId: YARD, exits: [] },
  ];
  const go = (toSpaceId: string) =>
    step(
      walking,
      "character.go",
      { toSpaceId, reason: "To see the sea." },
      { rooms, otherRooms: [yard, { ...yard, spaceId: "loft" as SpaceId }], byCharacter: true },
    );
  expect(go("loft")).toMatchObject({ ok: false, error: { path: "payload.toSpaceId" } });

  const left = done(go("yard"));
  expect(left.events.map(({ type }) => type)).toEqual([
    "movement.interrupted",
    "exchange.ended",
    "character.left",
    "place.departed",
  ]);
  expect(left.state.entities.map(({ objectId }) => objectId)).toEqual(["beam", "stayer"]);
  expect(openExchanges(left.state)).toEqual([]);
  expect(left.state.elements).toMatchObject({ fuels: [], things: {} });
  expect(left.state.stances).toEqual({ ended: [heardTrue("stayer")], closed: [] });
  expect(left.state.keptPromises).toEqual(["stayer"]);
  expect(left.state.pursuits).toEqual([]);
  expect(left.state.residentRounds).toEqual([]);

  // The other place, which has a room of its own there, records them with what they hold.
  const departureEventId = "left" as EventId;
  const arrive = (state: WorldState, { events }: typeof left) => {
    const departure = events.at(-1)!.payload as unknown as PlaceDeparture;
    const crossing = { departureEventId, departedAt: here.simulationTime, departure };
    return done(step(state, "place.arrive", { departureEventId }, { crossing }));
  };
  const {
    exchanges: _,
    stances: _stances,
    pursuits: _pursuits,
    residentRounds: _rounds,
    keptPromises: _promises,
    ...empty
  } = here;
  const there = createWorldState({
    ...empty,
    place: { placeId: "outside" },
    spatialFrames: here.spatialFrames.flatMap((frame) =>
      frame.frameId === GROUND ? [frame, { ...frame, frameId: YARD }] : [frame],
    ),
    entities: [],
    elements: soaked(),
  });
  const came = arrive(there, left);
  expect(
    came.state.entities.map(({ objectId, spaceId, movement }) => [
      objectId,
      spaceId,
      movement?.status,
    ]),
  ).toEqual([
    [GOER, "yard", undefined],
    ["lamp", "yard", undefined],
  ]);
  expect(came.state.elements).toEqual(soaked("lamp"));
  expect(came.state.keptPromises).toEqual([GOER]);
  expect(came.state.stances).toEqual({ ended: [heardTrue(GOER)], closed: [heardFalse(GOER)] });
  const later = (came.state.simulationTime - here.simulationTime) as bigint;
  expect(came.state.entities[0]!.tiredUntil).toBe(tiredUntil + later);
  // Told a second time, this place finds them already here and turns nobody away twice.
  const again = arrive(came.state, left);
  expect(again.events).toMatchObject([
    { type: "place.refused", payload: { check: "place.already-here" } },
  ]);

  // How an act left a lid goes with the thing and leaves nothing behind; what is tied down stays.
  const latched = createWorldState({
    ...here,
    fastenings: { latches: { "beam-lid": "open", hatch: "broken" }, braces: [] },
  });
  const lid = { id: "beam-lid", kind: "lock", on: { entityId: "beam" }, withstands: 5 } as const;
  const passages = (...fastenings: object[]) =>
    ({ otherRooms: [yard], passages: { spaces: [], fastenings } }) as never;
  const beam = { objectId: "beam", toSpaceId: "yard", reason: "To the yard." };
  const sent = done(step(latched, "place.depart", beam, passages({ ...lid, fastened: true })));
  expect(sent.state.fastenings).toEqual({ latches: { hatch: "broken" }, braces: [] });
  const carried = arrive(there, sent);
  expect(carried.state.fastenings).toEqual({ latches: { "beam-lid": "open" }, braces: [] });
  const tie = { ...lid, id: "rope", kind: "chain", to: "stayer" };
  expect(step(latched, "place.depart", beam, passages({ ...tie, fastened: true }))).toMatchObject({
    ok: false,
    error: { check: "place.held-by-fastening" },
  });

  // Weights and ties go along, so a thing floats there as it did here; a sluice stays by its water.
  const wet = (ids: string[], more: object) => ({
    ...soaked(...ids),
    masses: ids.map((id) => [id, 40] as const),
    ties: ids.map((id) => ({ id: `${id}-tie`, objectId: id, to: "stayer", fastened: true })),
    ...more,
  });
  const flooded = {
    waters: [
      {
        ...{ spaceId: "zone", levels: ["Dry.", "Wet."], level: 1, deepAt: 1, every: 1, phase: 0 },
        driver: { fasteningId: "beam-lid", fastened: true },
      },
    ],
    water: [["zone", "deep"] as const],
  };
  const loose = { latches: { "beam-tie": "open" as const }, braces: [] };
  const afloat = createWorldState({ ...here, elements: wet(["beam"], flooded), fastenings: loose });
  const beamTie = { ...tie, id: "beam-tie", fastened: true };
  const gone = done(step(afloat, "place.depart", beam, passages(beamTie)));
  expect(gone.state.elements).toEqual(wet([], flooded));
  const landed = arrive(createWorldState({ ...there, elements: wet([], {}) }), gone);
  expect(landed.state.elements).toEqual(wet(["beam"], {}));
  expect(landed.state.fastenings).toEqual(loose);
  expect(
    step(afloat, "place.depart", beam, passages(beamTie, { ...lid, fastened: true })),
  ).toMatchObject({ ok: false, error: { check: "place.held-by-water" } });

  // A place left with neither fuel nor water still takes in what comes to it; a whole world does not.
  const { place: _place, ...whole } = there;
  expect(() => createWorldState(whole)).toThrow("invalid material state");

  // Whom an operator sends takes along what it was given, with or without a way that leads there.
  const beamHeld = { objectId: "beam" as ObjectId, holder: characterHolder(GOER) };
  const goer = here.entities.find(({ objectId }) => objectId === GOER)!;
  const goes = (sent: boolean) =>
    goingAlong(
      { spaces: [], spaceDefinitions: [] } as never,
      { state: here, possessions: [beamHeld] } as never,
      goer,
      "yard" as SpaceId,
      sent,
    );
  expect([goes(false), goes(true)]).toEqual([undefined, ["beam"]]);

  // A thing sent by itself goes nowhere that the pack forbids it, as if somebody carried it.
  const alone = (world: string, yardRule: string) => {
    const binding = (scopeType: string, scopeId: string, crossSpace: string) => ({
      ...{ policyId: `${scopeType}-rule`, policyVersion: "1", scopeType, scopeId },
      rules: { crossSpace },
    });
    const bindings = [binding("world", "world", world), binding("space", "yard", yardRule)];
    const thing = here.entities.find(({ objectId }) => objectId === "beam")!;
    const archetypes = [{ id: thing.archetypeId.split("@")[0], mobility: "world" }];
    const spaceDefinitions = ["zone", "yard"].map((id) => ({ id, version: 1 }));
    return goingAlong(
      {
        spaces: [],
        spaceDefinitions,
        mobility: { bindings, archetypes, acceptsGifts: [] },
      } as never,
      { state: here, possessions: [] } as never,
      thing,
      "yard" as SpaceId,
      true,
    );
  };
  expect(alone("allow", "inherit")).toEqual([]);
  expect(alone("deny", "inherit")).toBeUndefined();
  expect(alone("allow", "deny")).toBeUndefined();

  // Nobody takes away what others hold up, what a stall sells, or a photo a player brought inside it.
  const leaving = (left: object) => {
    const state = createWorldState({ ...here, ...left } as WorldState);
    const outcome = step(state, "place.depart", beam, { otherRooms: [yard] });
    return outcome.ok || outcome.error;
  };
  const bearers = [GOER, "stayer" as ObjectId].map(characterHolder);
  const lifts = [{ objectId: "beam", people: 2, bearers, asked: [], up: true }];
  const terms = { spaceId: "zone", kind: "food", money: "shell", unitPrice: 1 };
  const stalls = [{ personaId: "player", stockId: "beam", tillId: "lamp", ...terms }];
  const photo = { archetypeId: "clockgrove.brought-photo@1", ...holds(1, "beam") };
  const entities = here.entities.map((one) =>
    one.objectId === "lamp" ? { ...one, ...photo } : one,
  );
  expect(leaving({})).toBe(true);
  const refused = { path: "payload.objectId" };
  const hold = {
    id: "hold-beam",
    objectId: "beam",
    spaceId: "zone",
    asker: { principalId: "p-player", worldMembershipId: "member", personaId: "player" },
    helper: characterHolder(GOER),
    agreed: true,
  };
  expect(leaving({ holdsFor: [hold] })).toMatchObject({ ...refused, check: "place.held-by-hold" });
  expect(leaving({ lifts })).toMatchObject(refused);
  expect(leaving({ stalls })).toMatchObject({ ...refused, check: "place.held-by-stall" });
  expect(leaving({ entities })).toMatchObject({ ...refused, check: "place.held-by-media" });
});

it("restores a worn thing to its wearer when a recall is turned away", async () => {
  const coat = mover("coat", [0n, 0n], {
    ...holds(1),
    heldBy: { kind: "persona", personaId: "ada" as WorldPersonaId },
  });
  const base = await spatialFixture([mover(GOER, [0n, 0n]), coat]);
  const step = stepOn(base);
  const body = {
    principalId: "ada" as PrincipalId,
    worldMembershipId: "ada-member" as WorldMembershipId,
    personaId: "ada" as WorldPersonaId,
    spaceId: coat.spaceId,
    placedBy: "joined" as EventId,
    turn: 1,
    discoveries: [],
    crossings: [],
    needs: {
      hunger: 0,
      thirst: 0,
      wetness: 0,
      health: 10_000,
      hungerRemainder: 0n,
      thirstRemainder: 0n,
      wetnessRemainder: 0n,
      healthRemainder: 0n,
      integratedAt: base.partition.state.simulationTime,
      worn: ["coat"],
    },
  };
  const inside = createWorldState({
    ...base.partition.state,
    place: { placeId: "inside", first: true },
    visitors: [body],
  });
  const left = step(
    inside,
    "place.depart",
    { objectId: "coat", toSpaceId: "yard", reason: "Called home." },
    { otherRooms: [yard], recall: true },
  );
  if (!left.ok) throw new Error(JSON.stringify(left.error));
  expect(left.result.state.visitors![0]!.needs!.worn).toEqual([]);
  const departure = left.result.events.at(-1)!.payload as unknown as PlaceDeparture;
  const departureEventId = "left" as EventId;
  const back = step(
    left.result.state,
    "place.return",
    { departureEventId },
    {
      crossing: {
        departureEventId,
        departedAt: inside.simulationTime,
        departure,
        refusal: { eventId: "refused" as EventId, check: "place.no-room" },
      },
    },
  );
  if (!back.ok) throw new Error(JSON.stringify(back.error));
  expect(back.result.state.visitors![0]!.needs!.worn).toEqual(["coat"]);
  expect(back.result.state.entities.find((t) => t.objectId === "coat")?.heldBy).toEqual(
    coat.heldBy,
  );
});

it("takes back whoever was turned away, however full it is, and lets no more in", async () => {
  const actor = {
    integratedAt: 0n as SimTimeMs,
    meters: [
      { name: "hunger", value: 3000, remainder: 0n, perInterval: 0 },
      { name: "wetness", value: 0, remainder: 0n, perInterval: 0 },
    ],
  };
  const base = await spatialFixture([mover(GOER, [0n, 0n], { actor })]);
  const others = Array.from({ length: LIFECYCLE_MAX_ENTRIES }, (_, index) =>
    mover(`actor-${index}`, [0n, 0n], { actor }),
  );
  const step = (state: WorldState, type: string, payload: object, extra: object) =>
    stepOn(base)(state, type, payload, {
      ...extra,
      schedules: state.entities.map(({ objectId }) =>
        decisionSchedule(state, objectId, `next-${objectId}` as ScheduleId, state.simulationTime),
      ),
    });
  const inside = createWorldState({
    ...base.partition.state,
    place: { placeId: "inside", first: true },
  });
  const depart = (objectId: string) => ({ objectId, toSpaceId: "yard", reason: "To the yard." });
  // The world's own command, as a rule's, is given by the place's first room and holds in every other.
  const from = { otherRooms: [yard], authorizedSpaceId: "first-room" };
  const left = step(
    createWorldState({ ...inside, keptPromises: [GOER] }),
    "place.depart",
    depart(GOER),
    from,
  );
  if (!left.ok) throw new Error(JSON.stringify(left.error));
  expect(left.result.state.keptPromises).toBeUndefined();
  const departure = left.result.events.at(-1)!.payload as unknown as PlaceDeparture;
  const departureEventId = "left" as EventId;
  const crossing = { departureEventId, departedAt: inside.simulationTime, departure };

  // Both places have as many actors as one may have by the time each is told.
  const [ground] = inside.spatialFrames;
  const full = (place: NonNullable<WorldState["place"]>) =>
    createWorldState({
      ...inside,
      place,
      spatialFrames: [...inside.spatialFrames, { ...ground!, frameId: YARD }],
      entities: others,
    });
  const answer = { departureEventId };
  const refused = step(full({ placeId: "outside" }), "place.arrive", answer, { crossing });
  const check = "place.actors-full";
  expect(refused).toMatchObject({
    ok: true,
    result: { events: [{ type: "place.refused", payload: { check } }] },
  });
  const told = { ...crossing, refusal: { eventId: "refused" as EventId, check } };
  const back = step(full(inside.place!), "place.return", answer, { crossing: told });
  if (!back.ok) throw new Error(JSON.stringify(back.error));
  expect(back.result.state.keptPromises).toEqual([GOER]);
  expect(back.result.state.entities).toHaveLength(LIFECYCLE_MAX_ENTRIES + 1);
  // It goes on as before, and a world that is one place still holds no more than its limit.
  expect(step(back.result.state, "place.depart", depart("actor-7"), from).ok).toBe(true);
});

it("looks for someone only by the ways of its own place", async () => {
  const base = await spatialFixture([mover(GOER, [0n, 0n], talker)]);
  const { state } = base.partition;
  const [ground] = state.spatialFrames;
  const own = ["lane", "gate", "den"];
  const inPlace = createWorldState({
    ...state,
    place: { placeId: "inside", first: true },
    spatialFrames: [
      ...state.spatialFrames,
      ...own.map((frameId) => ({ ...ground!, frameId: frameId as typeof GROUND })),
    ],
  });
  const room = (id: string, ...exits: string[]) => ({
    id,
    name: id,
    description: id,
    exits: exits.map((to) => ({ name: to, to })),
  });
  // By the yard, which is another place, the den is nearer than by the lane and the gate.
  const spaces = [
    room("zone", "yard", "lane"),
    room("yard", "den"),
    room("lane", "gate"),
    room("gate", "den"),
    room("den"),
  ];
  const map = {
    entrySpaceId: "zone",
    spaces,
    entities: [{ id: GOER, name: "goer", description: "goer", pursuitMs: 3000 }],
    spaceDefinitions: spaces.map(({ id }) => ({
      id,
      version: 1,
      parent: null,
      frame: { frameId: id === "zone" ? GROUND : id === "yard" ? YARD : id },
    })),
  };
  const input = { ...base, search: { map } } as unknown as WorldKernelInput;
  if (input.input.kind !== "command") throw new Error("command fixture required");
  const context = { input, command: input.input.command } as unknown as WorldContext;
  const went = searchMove(
    context,
    inPlace,
    base.schedules,
    trail(GOER, "den", state.simulationTime),
    undefined,
  );
  expect(went?.at(-1)).toMatchObject({ type: "character.arrived", payload: { spaceId: "lane" } });
});

it("starts each water in the place of its room, and parts no seller from the stock", async () => {
  const { state } = (await spatialFixture([mover(GOER, [0n, 0n], talker), mover("beam", [0n, 0n])]))
    .partition;
  const pool: WaterBody = {
    spaceId: "yard",
    levels: ["dry", "ankle", "chest"],
    level: 1,
    deepAt: 2,
    every: 5,
    phase: 0,
    driver: "rise",
  };
  const { integratedAt, intervalMs } = { integratedAt: state.simulationTime, intervalMs: 60_000n };
  const lists = { covered: [], water: [], spilled: [], fuels: [], things: {} };
  const elements = withWaterBodies({ integratedAt, intervalMs, fire: false, ...lists }, [pool]);
  const [ground] = state.spatialFrames;
  const whole = createWorldState({
    ...state,
    spatialFrames: [...state.spatialFrames, { ...ground!, frameId: YARD }],
    elements,
  });
  const zone = String(whole.entities[0]!.spaceId);
  const listings = [{ actorId: GOER, stockId: "beam", unitPrice: 6 }];
  const policy = {
    shops: { schemaVersion: 1, money: "shell", listings },
    places: [
      {
        placeId: "inside",
        spaces: [zone, ...state.spatialFrames.map((f) => f.frameId).filter((f) => f !== GROUND)],
      },
      { placeId: "outside", spaces: ["yard"] },
    ],
  } as never;
  const spaces = whole.spatialFrames.map(({ frameId }) => ({
    spaceId: frameId === YARD ? "yard" : frameId === GROUND ? zone : frameId,
    frameId,
  }));
  const [inside, outside] = splitIntoPlaces(policy, whole, spaces).map((part) =>
    createWorldState(part.state),
  );
  expect(inside!.elements).not.toHaveProperty("waters");
  expect(outside!.elements).toMatchObject({ waters: [pool], water: [["yard", "shallow"]] });
  const [stock, seller] = whole.entities;
  const apart = { ...whole, entities: [{ ...stock!, spaceId: "yard" as SpaceId }, seller!] };
  expect(() => splitIntoPlaces(policy, apart, spaces)).toThrow("spans two places");

  // A birth needs both parents' records, so they are never apart while a child is on its way.
  const entries = [{ objectId: GOER, gestation: { coParentId: "beam" } }, { objectId: "beam" }];
  const expecting = { ...apart, lifecycle: { entries } } as unknown as WorldState;
  const unsold = { ...(policy as object), shops: undefined } as never;
  expect(() => splitIntoPlaces(unsold, expecting, spaces)).toThrow("spans two places");
  const held = (...ids: string[]) => heldInPlace({} as never, expecting, new Set(ids));
  expect([held(GOER), held("beam"), held(GOER, "beam")]).toEqual([
    "gestation",
    "gestation",
    undefined,
  ]);
});

it("lets a member work on a surface only in the room they were checked for", async () => {
  const base = await spatialFixture([mover("beam", [0n, 0n])]);
  const { state } = base.partition;
  const zones = [
    { id: "bark", host: { kind: "object", objectId: "beam" } },
    { id: "path", host: { kind: "region", regionId: "lawn" } },
  ];
  const spatialRegions = [{ regionId: "lawn", frameId: YARD }] as never;
  const partition = {
    ...base.partition,
    state: { ...state, place: { placeId: "inside" }, spatialRegions },
  };
  const [beam] = state.entities;
  const zone = String(beam!.spaceId);
  const outside = (zoneId: string, authorizedSpaceId: string, rooms?: never[]) => {
    const work = { schemaVersion: 1, zoneId, reason: "sweep" };
    const input = movementInput({ ...base, partition }, "surface.repair" as never, work, "sweep");
    const pack = { pack: { policy: { surfaces: { zones } } } };
    return outsideRoom(
      { ...input, asMember: true, authorizedSpaceId, pack } as never,
      (id) => (id === "beam" ? beam : undefined),
      rooms ?? [{ id: "yard", frame: { frameId: YARD } }],
    );
  };
  const refused = "payload.zoneId";
  expect([outside("bark", zone), outside("bark", "yard")]).toEqual([undefined, refused]);
  expect([outside("path", "yard"), outside("path", zone)]).toEqual([undefined, refused]);
  expect(outside("path", "yard", [])).toBe(refused);
});
