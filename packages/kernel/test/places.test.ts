// test-tier: 0
// test-seconds: 0.5
// test-claim: A character that goes into a room of another place ends its walk and its talk, takes
//   what it holds, as wet and tired as they were, and is nowhere until that place records it; a room
//   no way leads to refuses it, and so does a lift several people hold up. What it heard on its
//   stances goes with it, and its search ends; a search takes no way through another place. What it
//   weighs and what is tied to it go too, and the latch that drives a place's water stays. Moving
//   water starts in the place of its room, a seller with the stock. What a player brought or a
//   stall sells stays

import type {
  EventId,
  ObjectId,
  ScheduleId,
  SimTimeMs,
  SpaceId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import {
  characterHolder,
  createWorldState,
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
  expect(left.state.pursuits).toEqual([]);

  // The other place, which has a room of its own there, records them with what they hold.
  const departure = left.events.at(-1)!.payload as unknown as PlaceDeparture;
  const departureEventId = "left" as EventId;
  const { exchanges: _, stances: _stances, pursuits: _pursuits, ...empty } = here;
  const there = createWorldState({
    ...empty,
    place: { placeId: "outside" },
    spatialFrames: here.spatialFrames.flatMap((frame) =>
      frame.frameId === GROUND ? [frame, { ...frame, frameId: YARD }] : [frame],
    ),
    entities: [],
    elements: soaked(),
  });
  const crossing = { departureEventId, departedAt: here.simulationTime, departure };
  const came = done(step(there, "place.arrive", { departureEventId }, { crossing }));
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
  expect(came.state.stances).toEqual({ ended: [heardTrue(GOER)], closed: [heardFalse(GOER)] });
  const later = (came.state.simulationTime - here.simulationTime) as bigint;
  expect(came.state.entities[0]!.tiredUntil).toBe(tiredUntil + later);
  // Told a second time, this place finds them already here and turns nobody away twice.
  const again = done(step(came.state, "place.arrive", { departureEventId }, { crossing }));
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
  const cargo = sent.events.at(-1)!.payload as unknown as PlaceDeparture;
  const carried = done(
    step(
      there,
      "place.arrive",
      { departureEventId },
      { crossing: { ...crossing, departure: cargo } },
    ),
  );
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
  const landed = done(
    step(
      createWorldState({ ...there, elements: wet([], {}) }),
      "place.arrive",
      { departureEventId },
      {
        crossing: {
          ...crossing,
          departure: gone.events.at(-1)!.payload as unknown as PlaceDeparture,
        },
      },
    ),
  );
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

  // Nobody takes away what others are holding up.
  const bearers = [GOER, "stayer" as ObjectId].map(characterHolder);
  const lifting = createWorldState({
    ...here,
    lifts: [{ objectId: "beam" as ObjectId, people: 2, bearers, asked: [], up: true }],
  });
  const depart = { objectId: "beam", toSpaceId: "yard", reason: "To the yard." };
  expect(step(here, "place.depart", depart, { otherRooms: [yard] }).ok).toBe(true);

  // What a player brought stays where it can be deleted, inside a thing sent too, and so do a stall's goods.
  const inBeam = { archetypeId: "clockgrove.brought-photo@1", ...holds(1, "beam") };
  const brought = here.entities.map((entity) =>
    entity.objectId === "lamp" ? { ...entity, ...inBeam } : entity,
  );
  const terms = { spaceId: "zone", kind: "food", money: "shell", unitPrice: 1 };
  const stall = { personaId: "player", stockId: "beam", tillId: "lamp", ...terms };
  for (const [kept, check] of [
    [{ entities: brought }, "place.held-by-media"],
    [{ stalls: [stall] }, "place.held-by-stall"],
  ] as const) {
    const state = createWorldState({ ...here, ...kept } as WorldState);
    expect(step(state, "place.depart", depart, { otherRooms: [yard] })).toMatchObject({
      ok: false,
      error: { path: "payload.objectId", check },
    });
  }
  expect(step(lifting, "place.depart", depart, { otherRooms: [yard] })).toMatchObject({
    ok: false,
    error: { path: "payload.objectId" },
  });
});

it("takes back whoever was turned away, however full it is, and lets no more in", async () => {
  const needs = {
    ...{ hunger: 3000, wetness: 0, integratedAt: 0n as SimTimeMs },
    ...{ hungerRemainder: 0n, wetnessRemainder: 0n },
  };
  const base = await spatialFixture([mover(GOER, [0n, 0n], { needs })]);
  const others = Array.from({ length: LIFECYCLE_MAX_ENTRIES }, (_, index) =>
    mover(`actor-${index}`, [0n, 0n], { needs }),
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
  // Whoever may act in the yard sends nobody out of the zone.
  const from = (spaceId: string) => ({ otherRooms: [yard], authorizedSpaceId: spaceId });
  expect(step(inside, "place.depart", depart(GOER), from("yard"))).toMatchObject({
    ok: false,
    error: { path: "payload.objectId" },
  });
  const left = step(inside, "place.depart", depart(GOER), from("zone"));
  if (!left.ok) throw new Error(JSON.stringify(left.error));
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
  expect(back.result.state.entities).toHaveLength(LIFECYCLE_MAX_ENTRIES + 1);
  // It goes on as before, and a world that is one place still holds no more than its limit.
  expect(step(back.result.state, "place.depart", depart("actor-7"), from("zone")).ok).toBe(true);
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
  const places = {
    places: [
      {
        placeId: "inside",
        spaces: [zone, ...state.spatialFrames.map((f) => f.frameId).filter((f) => f !== GROUND)],
      },
      { placeId: "outside", spaces: ["yard"] },
    ],
  };
  const spaces = whole.spatialFrames.map(({ frameId }) => ({
    spaceId: frameId === YARD ? "yard" : frameId === GROUND ? zone : frameId,
    frameId,
  }));
  const [inside, outside] = splitIntoPlaces(places as never, whole, spaces).map((part) =>
    createWorldState(part.state),
  );
  expect(inside!.elements).not.toHaveProperty("waters");
  expect(outside!.elements).toMatchObject({ waters: [pool], water: [["yard", "shallow"]] });

  const listings = [{ actorId: GOER, stockId: "beam", unitPrice: 6 }];
  const selling = { ...places, shops: { schemaVersion: 1, money: "shell", listings } } as never;
  expect(splitIntoPlaces(selling, whole, spaces)).toHaveLength(2);
  const apart = whole.entities.map((entity) =>
    entity.objectId === "beam" ? { ...entity, spaceId: "yard" as SpaceId } : entity,
  );
  expect(() => splitIntoPlaces(selling, { ...whole, entities: apart }, spaces)).toThrow(
    "spans two places",
  );
});
