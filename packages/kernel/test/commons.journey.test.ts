import { decodeOpaqueId } from "@clockgrove/contracts";
import type { CommonsState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { type CommonsAction, commonsVisitorMap, decideCommons } from "../src/commons.js";
import { decideVisitorAction, type VisitorMap } from "../src/visitors.js";

const fence = "A builders' fence keeps visitors off this lot.";
const map: VisitorMap = {
  entrySpaceId: "lamp-court",
  spaces: [
    {
      id: "lamp-court",
      name: "Lamp Court",
      article: "the",
      description: "Lamps hang over a paved square.",
      exits: [{ name: "north", to: "wren-plot" }],
    },
    {
      id: "wren-plot",
      name: "Wren Plot",
      description: "A patch of turf.",
      exits: [{ name: "south", to: "lamp-court" }],
    },
    { id: "lot-1", name: "Vacant lot", description: "Bare earth.", exits: [], denyEntry: fence },
    { id: "lot-2", name: "Vacant lot", description: "Bare earth.", exits: [], denyEntry: fence },
  ],
  entities: [],
  commons: {
    builderRoles: ["builder"],
    residentRoles: ["resident"],
    claimable: ["wren-plot"],
    lots: ["lot-1", "lot-2"],
    materials: [],
    recipes: [],
    settings: [],
    quorum: 2,
  },
};

const builder = (personaId: string, spaceId: string) => ({
  personaId,
  roles: ["builder", "resident"],
  spaceId,
});
const kiln: CommonsAction = {
  kind: "build",
  exit: "gate",
  returnExit: "out",
  name: "Kiln Room",
  description: "Brick walls, still warm.",
};

function step(
  state: CommonsState | undefined,
  actor: ReturnType<typeof builder>,
  action: CommonsAction,
) {
  const decided = decideCommons(map, state, actor, action);
  if (!decided.ok) throw new Error(decided.reason);
  return decided;
}

function enter(state: CommonsState, personaId: string, from: string, exit: string) {
  const view = commonsVisitorMap(map, state, personaId, 0n);
  return decideVisitorAction(view, decodeOpaqueId(from, "SpaceId"), { kind: "move", exit });
}

it("a builder adds, describes and guards a room off a plot they own, and the rules say why when refused", () => {
  expect(decideCommons(map, undefined, builder("ada", "lamp-court"), kiln)).toEqual({
    ok: false,
    code: "not-owner",
    reason: "No one owns the Lamp Court; build from a space you own.",
  });
  expect(
    decideCommons(
      map,
      undefined,
      { personaId: "cass", roles: ["resident"], spaceId: "wren-plot" },
      kiln,
    ),
  ).toEqual({ ok: false, code: "not-builder", reason: "Only builders may change places here." });

  let state = step(undefined, builder("ada", "wren-plot"), { kind: "claim" }).commons;
  const built = step(state, builder("ada", "wren-plot"), kiln);
  expect(built.fact).toEqual({
    action: "build",
    personaId: "ada",
    spaceId: "lot-1",
    fromSpaceId: "wren-plot",
    exit: "gate",
    returnExit: "out",
    name: "Kiln Room",
    description: "Brick walls, still warm.",
  });
  expect(decideCommons(map, built.commons, builder("ada", "wren-plot"), kiln)).toEqual({
    ok: false,
    code: "exit-taken",
    reason: "Wren Plot already has an exit called gate.",
  });
  state = step(built.commons, builder("ada", "lot-1"), {
    kind: "describe",
    spaceId: "lot-1",
    name: "Kiln Room",
    description: "Brick walls; a kiln glows in the corner.",
  }).commons;
  const access = step(state, builder("ada", "lot-1"), {
    kind: "access",
    spaceId: "lot-1",
    entry: "invited",
    admit: ["cass"],
  });
  expect(access.fact).toEqual({
    action: "access",
    personaId: "ada",
    spaceId: "lot-1",
    entry: "invited",
    admitted: ["cass"],
  });
  state = access.commons;

  expect(enter(state, "ada", "wren-plot", "gate")).toMatchObject({ ok: true, spaceId: "lot-1" });
  expect(enter(state, "cass", "wren-plot", "gate")).toMatchObject({ ok: true, spaceId: "lot-1" });
  expect(enter(state, "bram", "wren-plot", "gate")).toEqual({
    ok: false,
    code: "entry-denied",
    reason: "Kiln Room is open only to those its owners invite.",
  });
  expect(enter(state, "ada", "lot-1", "out")).toMatchObject({ ok: true, spaceId: "wren-plot" });

  const loft: CommonsAction = {
    kind: "build",
    exit: "stair",
    returnExit: "down",
    name: "Loft",
    description: "Low beams under the roof.",
  };
  expect(decideCommons(map, state, builder("bram", "lot-1"), loft)).toEqual({
    ok: false,
    code: "not-owner",
    reason: "Kiln Room belongs to someone else; its owner may share it with you.",
  });
  state = step(state, builder("ada", "lot-1"), {
    kind: "share",
    spaceId: "lot-1",
    personaId: "bram",
  }).commons;
  const upstairs = step(state, builder("bram", "lot-1"), loft);
  expect(upstairs.fact).toMatchObject({ spaceId: "lot-2", fromSpaceId: "lot-1", exit: "stair" });
  expect(enter(upstairs.commons, "bram", "wren-plot", "gate")).toMatchObject({ ok: true });
  expect(enter(upstairs.commons, "bram", "lot-1", "stair")).toMatchObject({
    ok: true,
    spaceId: "lot-2",
  });
  expect(enter(upstairs.commons, "bram", "lot-2", "down")).toMatchObject({
    ok: true,
    spaceId: "lot-1",
  });
});
