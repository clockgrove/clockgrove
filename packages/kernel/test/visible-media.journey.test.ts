// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.2
// test-claim: Lists the media a visitor could see in a room or the whole world, and looking,
//   reaching and viewing agree with it
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  decideVisitorMedia,
  emptyVisitorSenses,
  lookAsVisitor,
  type MobilityState,
  resolveVisitorTarget,
  type VisibleMediaScope,
  type VisitorMap,
  visibleVisitorMedia,
  visitorHandle,
} from "../src/index.js";
import { mover } from "./spatial.scenario.js";

// A room may be named "world": a room scope is wrapped, so it never means every room.
const [hall, cellar, porch, attic] = ["world", "cellar", "porch", "attic"] as [
  SpaceId,
  SpaceId,
  SpaceId,
  SpaceId,
];
const ada = "ada" as WorldPersonaId;
const label = (id: string) => ({ id, name: id, description: id });
const photo = { kind: "photograph", description: "A face." } as const;
const tape = { kind: "recording", transcript: "Hello." } as const;
const policy = {
  entrySpaceId: hall,
  spaces: [
    { ...label(hall), exits: [{ name: "down", to: cellar }] },
    { ...label(cellar), dark: true, exits: [{ name: "up", to: hall }] },
    { ...label(porch), exits: [] },
    { ...label(attic), denyEntry: "Locked.", exits: [] },
  ],
  entities: [
    { ...label("print"), media: photo },
    { ...label("tape"), discoverBy: "listen", media: tape },
    { ...label("chest") },
    { ...label("snap"), media: photo },
    { ...label("box") },
    { ...label("slide"), media: photo },
    { ...label("kept"), media: photo },
    { ...label("dim"), media: photo },
    { ...label("tune"), media: tape },
    { ...label("view"), media: photo },
    { ...label("far"), media: photo },
    { ...label("twinA"), group: "twins", media: photo },
    { ...label("twinB"), group: "twins", media: photo },
    { ...label("echoA"), group: "echoes", media: tape },
    { ...label("echoB"), group: "echoes", media: tape },
  ],
  mobility: {
    bindings: [],
    acceptsGifts: [],
    archetypes: [
      { id: "fixture.object", mobility: "world", container: { open: true } },
      { id: "fixture.chest", mobility: "world", container: { open: false } },
    ],
  },
} as const satisfies VisitorMap;
const at = (id: string, spaceId: SpaceId, extra = {}) => mover(id, [0n, 0n], { spaceId, ...extra });
const inside = (containerId: string) => ({
  containment: { kind: "object", capacity: 1, containerId: containerId as ObjectId },
});
const current: MobilityState = {
  state: {
    entities: [
      at("print", hall),
      at("tape", hall),
      at("chest", hall, { archetypeId: "fixture.chest@1" }),
      at("snap", hall, inside("chest")),
      at("box", hall),
      at("slide", hall, inside("box")),
      at("kept", hall),
      at("dim", cellar),
      at("tune", cellar),
      at("view", porch),
      at("far", attic),
      at("twinA", hall),
      at("twinB", hall),
      at("echoA", cellar),
      at("echoB", cellar),
    ],
  } as unknown as WorldState,
  possessions: [
    {
      objectId: "kept" as ObjectId,
      holder: { kind: "persona", personaId: "ben" as WorldPersonaId },
    },
  ],
};
const visitor = (spaceId: SpaceId) => ({ personaId: ada, spaceId, senses: emptyVisitorSenses });

it("lists the media a visitor could see, and looking, reaching and viewing agree", () => {
  const listed = (scope: VisibleMediaScope) =>
    visibleVisitorMedia(policy, current, visitor(hall), scope).map(
      ({ objectId, spaceId, kind, noticed }) => `${objectId}@${spaceId}:${kind}:${noticed}`,
    );
  expect(listed({ room: hall })).toEqual([
    "print@world:photograph:true",
    "tape@world:recording:false",
    "slide@world:photograph:true",
  ]);
  expect(listed("world")).toEqual([
    "print@world:photograph:true",
    "tape@world:recording:false",
    "slide@world:photograph:true",
    "tune@cellar:recording:true",
    "view@porch:photograph:true",
    "echoA@cellar:recording:true",
    "echoB@cellar:recording:true",
  ]);

  const view = (spaceId: SpaceId) =>
    Object.fromEntries(
      policy.entities
        .filter((item) => "media" in item)
        .map((item) => {
          const handle = visitorHandle(policy, item);
          const reached = resolveVisitorTarget(policy, current, visitor(spaceId), handle);
          const shown = decideVisitorMedia(policy, current, visitor(spaceId), handle);
          return [item.id, `${reached.ok}:${shown.ok ? shown.media.text : shown.code}`];
        }),
    );
  expect(view(hall)).toEqual({
    print: "true:A face.",
    tape: "false:unknown-target",
    snap: "false:unknown-target",
    slide: "true:A face.",
    kept: "false:unknown-target",
    dim: "false:unknown-target",
    tune: "false:unknown-target",
    view: "false:unknown-target",
    far: "false:unknown-target",
    twinA: "false:group",
    twinB: "false:group",
    echoA: "false:unknown-target",
    echoB: "false:unknown-target",
  });
  expect(view(cellar)).toMatchObject({
    dim: "true:too-dark",
    tune: "true:Hello.",
    echoA: "true:Hello.",
    echoB: "true:Hello.",
  });

  const look = lookAsVisitor(policy, hall, current.state, current.possessions, visitor(hall));
  // The twins show only as their group, which the list leaves out.
  expect(look.ok && look.entities.map(({ id }) => id)).toEqual([
    "print",
    "chest",
    "box",
    "visitor-group-11",
  ]);
});

it("plays a brought thing by its kind's rules, and answers its desk item, never words", () => {
  const brought = (id: string, media: object) => ({
    ...label(id),
    media: { mediaId: id, ...media },
  });
  const photograph = { kind: "photograph" } as const;
  const recording = { kind: "recording" } as const;
  const rules = {
    ...policy,
    entities: [
      { ...label("machine") },
      { ...label("reel"), media: { ...tape, playerId: "machine" } },
      brought("lantern-slide", { ...photograph, needsLight: false }),
      brought("print", { ...photograph, needsLight: true }),
      brought("cassette", { ...recording, needsLight: false, needsPlayer: true }),
      brought("memo", { ...recording, needsLight: false }),
    ],
  } as VisitorMap;
  const play = (machine: SpaceId, target: string, map = rules) => {
    const things = ["lantern-slide", "print", "cassette", "memo"].map((id) => at(id, cellar));
    const state = { entities: [at("machine", machine), ...things] } as unknown as WorldState;
    const played = decideVisitorMedia(map, { state, possessions: [] }, visitor(cellar), target);
    return played.ok ? played.media : [played.code, played.reason];
  };
  // The cellar is dark: only what needs no light can be made out there.
  expect(play(cellar, "lantern-slide")).toEqual({
    objectId: "lantern-slide",
    kind: "photograph",
    mediaId: "lantern-slide",
  });
  expect(play(cellar, "print")).toEqual(["too-dark", "It is too dark to make it out."]);
  expect(play(cellar, "memo")).toMatchObject({ kind: "recording", mediaId: "memo" });
  // A cassette plays on anything the world names as a medium's player, when that is in reach.
  expect(play(cellar, "cassette")).toMatchObject({ kind: "recording", mediaId: "cassette" });
  const noPlayer = ["no-player", "You need a working player within reach."];
  expect(play(hall, "cassette")).toEqual(noPlayer);
  const none = { ...rules, entities: rules.entities.filter(({ id }) => id !== "reel") };
  expect(play(cellar, "cassette", none)).toEqual(noPlayer);
});
