// test-tier: 0
// test-seconds: 0.5
// test-claim: A character that goes into a room of another place ends its walk and its talk, takes
//   what it holds, as wet and tired as they were, and is nowhere until that place records it; a room
//   no way leads to refuses it, and so does a lift several people hold up. Moving water starts in the
//   place of its room

import type { EventId, ObjectId, SimTimeMs, SpaceId } from "@clockgrove/contracts";
import {
  characterHolder,
  createWorldState,
  openExchanges,
  type PlaceDeparture,
  splitIntoPlaces,
  type WaterBody,
  type WorldState,
  withWaterBodies,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel, type WorldKernelInput } from "../src/index.js";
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

it("sends a character that walks on into another place out of this one", async () => {
  const base = await spatialFixture([
    mover(GOER, [0n, 0n], { ...talker, ...holds(1) }),
    mover("lamp", [0n, 0n], holds(1, GOER)),
    mover("beam", [0n, 0n], holds(1)),
    mover("stayer", [0n, 0n], talker),
  ]);
  const step = (
    state: WorldState,
    type: string,
    payload: object,
    extra: Partial<WorldKernelInput> = {},
  ) => {
    const input = movementInput(
      { ...base, partition: { ...base.partition, revision: state.revision, state } },
      type,
      { schemaVersion: 1, ...payload },
      type,
    ) as WorldKernelInput;
    if (input.input.kind !== "command") throw new Error("command fixture required");
    const by = { effectiveActorId: GOER };
    const command = {
      ...input.input.command,
      attribution: { ...input.input.command.attribution, ...by },
    };
    return executeWorldKernel(
      {
        ...input,
        ...extra,
        attribution: { ...input.attribution, ...by },
        input: { kind: "command", command },
      },
      { mode: "test" },
    );
  };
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

  // The other place, which has a room of its own there, records them with what they hold.
  const departure = left.events.at(-1)!.payload as unknown as PlaceDeparture;
  const departureEventId = "left" as EventId;
  const { exchanges: _, ...empty } = here;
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

  // A place left with neither fuel nor water still takes in what comes to it; a whole world does not.
  const { place: _place, ...whole } = there;
  expect(() => createWorldState(whole)).toThrow("invalid material state");

  // Nobody takes away what others are holding up.
  const bearers = [GOER, "stayer" as ObjectId].map(characterHolder);
  const lifting = createWorldState({
    ...here,
    lifts: [{ objectId: "beam" as ObjectId, people: 2, bearers, asked: [], up: true }],
  });
  const depart = { objectId: "beam", toSpaceId: "yard", reason: "To the yard." };
  expect(step(here, "place.depart", depart, { otherRooms: [yard] }).ok).toBe(true);
  expect(step(lifting, "place.depart", depart, { otherRooms: [yard] })).toMatchObject({
    ok: false,
    error: { path: "payload.objectId" },
  });
});

it("starts each body of moving water in the place of its room", async () => {
  const { state } = (await spatialFixture([mover(GOER, [0n, 0n], talker)])).partition;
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
  const [inside, outside] = splitIntoPlaces(
    {
      places: [
        {
          placeId: "inside",
          spaces: [zone, ...state.spatialFrames.map((f) => f.frameId).filter((f) => f !== GROUND)],
        },
        { placeId: "outside", spaces: ["yard"] },
      ],
    } as never,
    whole,
    whole.spatialFrames.map(({ frameId }) => ({
      spaceId: frameId === YARD ? "yard" : frameId === GROUND ? zone : frameId,
      frameId,
    })),
  ).map((part) => createWorldState(part.state));
  expect(inside!.elements).not.toHaveProperty("waters");
  expect(outside!.elements).toMatchObject({ waters: [pool], water: [["yard", "shallow"]] });
});
