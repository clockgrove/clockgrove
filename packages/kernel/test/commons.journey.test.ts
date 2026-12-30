// test-tier: 0
// test-seconds: 0
// test-claim: A builder claims a plot, adds a connected room, describes it and admits a guest,
//   while ownership refusals say why

import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  applyCommonsFact,
  COMMONS_MAX_ADMITTED,
  COMMONS_MAX_OWNERS,
  type CommonsState,
  validateCommonsState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { commonsVisitorMap } from "../src/visitor/commons-map.js";
import { type CommonsAction, decideCommons } from "../src/visitor/families/commons.js";
import type { VisitorMap } from "../src/visitor/map.js";
import { decideVisitorAction } from "../src/visitor/ways.js";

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
    { id: "finch-plot", name: "Finch Plot", description: "A strip of clover.", exits: [] },
    { id: "lot-1", name: "Vacant lot", description: "Bare earth.", exits: [], denyEntry: fence },
    { id: "lot-2", name: "Vacant lot", description: "Bare earth.", exits: [], denyEntry: fence },
  ],
  entities: [],
  commons: {
    builderRoles: ["builder"],
    residentRoles: ["resident"],
    claimable: ["finch-plot", "wren-plot"],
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
  const view = commonsVisitorMap(map, state, personaId, 0n, from);
  return decideVisitorAction(
    view,
    decodeOpaqueId(from, "SpaceId"),
    { kind: "move", exit },
    "map-only",
  );
}

it("a builder adds, describes and guards a room off a plot they own, and the rules say why when refused", () => {
  expect(
    decideCommons({ ...map, bodySenses: ["touch"] }, undefined, builder("ada", "lamp-court"), kiln),
  ).toEqual({
    ok: false,
    code: "not-owner",
    reason: "No one owns that place; build from a space you own.",
  });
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
    reason: "That room is open only to those its owners invite.",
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

it("keeps the one-plot rule, bounded owner lists and a way back when a room's access changes", () => {
  const plots = step(
    step(undefined, builder("ada", "wren-plot"), { kind: "claim" }).commons,
    builder("bram", "finch-plot"),
    { kind: "claim" },
  ).commons;
  expect(
    decideCommons(map, plots, builder("ada", "wren-plot"), {
      kind: "share",
      spaceId: "wren-plot",
      personaId: "bram",
    }),
  ).toEqual({ ok: false, code: "has-claim", reason: "They already hold a plot." });
  expect(
    decideCommons(map, plots, builder("ada", "wren-plot"), { ...kiln, returnExit: "gate" }),
  ).toEqual({
    ok: false,
    code: "same-exit",
    reason: "The way in and the way back are both called gate; give them different names.",
  });

  let state = step(plots, builder("ada", "wren-plot"), kiln).commons;
  for (let n = 1; n < COMMONS_MAX_OWNERS; n += 1)
    state = step(state, builder("ada", "lot-1"), {
      kind: "share",
      spaceId: "lot-1",
      personaId: `guest-${n}`,
    }).commons;
  expect(
    decideCommons(map, state, builder("ada", "lot-1"), {
      kind: "share",
      spaceId: "lot-1",
      personaId: "one-too-many",
    }),
  ).toMatchObject({ ok: false, code: "owners-full" });
  const crowd = Array.from({ length: COMMONS_MAX_ADMITTED + 1 }, (_, n) => `friend-${n}`);
  expect(
    decideCommons(map, state, builder("ada", "lot-1"), {
      kind: "access",
      spaceId: "lot-1",
      entry: "invited",
      admit: crowd,
    }),
  ).toMatchObject({ ok: false, code: "admit-full" });

  // Cass walks in through two open rooms; then the first is made invitation-only behind her.
  state = step(state, builder("ada", "lot-1"), {
    kind: "build",
    exit: "stair",
    returnExit: "down",
    name: "Loft",
    description: "Low beams under the roof.",
  }).commons;
  expect(enter(state, "cass", "wren-plot", "gate")).toMatchObject({ ok: true, spaceId: "lot-1" });
  expect(enter(state, "cass", "lot-1", "stair")).toMatchObject({ ok: true, spaceId: "lot-2" });
  state = step(state, builder("ada", "lot-1"), {
    kind: "access",
    spaceId: "lot-1",
    entry: "invited",
    admit: [],
  }).commons;
  expect(enter(state, "cass", "wren-plot", "gate")).toMatchObject({ code: "entry-denied" });
  expect(enter(state, "cass", "lot-2", "down")).toMatchObject({ ok: true, spaceId: "lot-1" });
  const inside = commonsVisitorMap(map, state, "cass", 0n, "lot-1");
  expect(
    decideVisitorAction(inside, decodeOpaqueId("lot-1", "SpaceId"), { kind: "join" }, "map-only"),
  ).toMatchObject({ ok: true, spaceId: "lot-1" });
  expect(enter(state, "cass", "lot-1", "out")).toMatchObject({ ok: true, spaceId: "wren-plot" });
});

it("refuses a made object without inputs and an aggregate that hides spent material", () => {
  const make = {
    action: "make",
    personaId: "ada",
    objectId: "made-1",
    recipeId: "basket",
    spaceId: "wren-plot",
    name: "reed basket",
    description: "Woven reed.",
  } as const;
  expect(() => applyCommonsFact(undefined, { ...make, consumed: [] })).toThrow();
  const made = applyCommonsFact(undefined, {
    ...make,
    consumed: [{ material: "reed", quantity: 3 }],
  });
  expect(made.consumed).toEqual([{ material: "reed", quantity: 3 }]);
  expect(() => validateCommonsState({ ...made, consumed: [] }, "commons")).toThrow();
});

it("refuses a recorded vote whose outcome or choice is not one the rules know", () => {
  const raised = applyCommonsFact(undefined, {
    action: "propose",
    personaId: "ada",
    proposalId: "proposal-1",
    settingId: "market-hours",
    optionId: "late",
  });
  const vote = {
    action: "vote",
    personaId: "bo",
    proposalId: "proposal-1",
    choice: "yes",
    outcome: "passed",
    settingId: "market-hours",
    optionId: "late",
  } as const;
  expect(applyCommonsFact(raised, vote).settings).toEqual([
    { settingId: "market-hours", optionId: "late" },
  ]);
  const pending = { ...vote, outcome: "pending" } as unknown as typeof vote;
  expect(() => applyCommonsFact(raised, pending)).toThrow("outcome");
  const maybe = { ...vote, choice: "maybe" } as unknown as typeof vote;
  expect(() => applyCommonsFact(raised, maybe)).toThrow("choice");
});
