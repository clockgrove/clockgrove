import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  decideVisitorMedia,
  emptyVisitorSenses,
  lookAsVisitor,
  type MobilityState,
  resolveVisitorTarget,
  type VisitorMap,
  visibleVisitorMedia,
  visitorHandle,
} from "../src/index.js";
import { mover } from "./spatial.scenario.js";

const [hall, cellar, porch, attic] = ["hall", "cellar", "porch", "attic"] as [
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
  const listed = (scope: SpaceId | "world") =>
    visibleVisitorMedia(policy, current, visitor(hall), scope).map(
      ({ objectId, spaceId, kind, noticed }) => `${objectId}@${spaceId}:${kind}:${noticed}`,
    );
  expect(listed(hall)).toEqual([
    "print@hall:photograph:true",
    "tape@hall:recording:false",
    "slide@hall:photograph:true",
  ]);
  expect(listed("world")).toEqual([
    "print@hall:photograph:true",
    "tape@hall:recording:false",
    "slide@hall:photograph:true",
    "tune@cellar:recording:true",
    "view@porch:photograph:true",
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
  });
  expect(view(cellar)).toMatchObject({ dim: "true:too-dark", tune: "true:Hello." });

  const look = lookAsVisitor(policy, hall, current.state, current.possessions, visitor(hall));
  expect(look.ok && look.entities.map(({ id }) => id)).toEqual(["print", "chest", "box"]);
});
