// test-tier: 0
// test-seconds: 1
// test-claim: An owner gives up a room, which clears only when nothing is built off it, stays for the
//  next owner otherwise, and neither strands a guest nor lets one into a private room; a claim's clock restarts only by an act its rule names
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  applyWorldCommonsFact,
  type CommonsPolicy,
  commonsClaimsOf,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { commonsVisitorMap } from "../src/visitor/commons-map.js";
import { type CommonsAction, decideCommons } from "../src/visitor/families/commons.js";
import type { VisitorMap } from "../src/visitor/map.js";
import { decideVisitorAction } from "../src/visitor/ways.js";

const bare = { description: "Bare earth.", denyEntry: "Nothing is built here." };
const map = (claims?: CommonsPolicy["claims"]): VisitorMap => ({
  entrySpaceId: "court",
  spaces: [
    { id: "court", name: "Court", description: "Paved.", exits: [{ name: "in", to: "turf" }] },
    { id: "turf", name: "Turf", description: "Grass.", exits: [{ name: "out", to: "court" }] },
    { id: "lot-1", name: "Lot 1", ...bare, exits: [] },
    { id: "lot-2", name: "Lot 2", ...bare, exits: [] },
  ],
  entities: [],
  commons: {
    builderRoles: ["builder"],
    residentRoles: ["builder"],
    claimable: ["turf"],
    lots: ["lot-1", "lot-2"],
    materials: [{ id: "reed", name: "reed", quantity: 9 }],
    recipes: [
      {
        id: "mat",
        name: "mat",
        description: "Woven.",
        inputs: [{ material: "reed", quantity: 1 }],
      },
    ],
    settings: [],
    quorum: 2,
    ...(claims && { claims }),
  },
});
const DAY = 86_400_000;
const lapse = { afterMs: 30 * DAY, warnMs: 7 * DAY, tending: ["keep", "build"] } as const;
const room = (exit: string, name: string): CommonsAction => ({
  kind: "build",
  exit,
  returnExit: "back",
  name,
  description: "Four walls.",
});

/** A world holding only what the commons reads, acted on one step at a time at `day`. */
function world(policy: VisitorMap) {
  let state = { simulationTime: 0n, entities: [] as unknown[] } as unknown as WorldState;
  const decide = (personaId: string, spaceId: string, action: CommonsAction) =>
    decideCommons(policy, state.commons, { personaId, roles: ["builder"], spaceId }, action, (id) =>
      state.entities.some((entity) => entity.spaceId === id),
    );
  return {
    at: () => state,
    decide,
    act(personaId: string, spaceId: string, action: CommonsAction, day = 0) {
      state = { ...state, simulationTime: BigInt(day * DAY) as WorldState["simulationTime"] };
      const decided = decide(personaId, spaceId, action);
      if (!decided.ok) throw new Error(decided.reason);
      state = applyWorldCommonsFact(state, decided.fact);
      return decided.fact;
    },
    put(spaceId: string) {
      state = { ...state, entities: [{ spaceId }] } as unknown as WorldState;
    },
    go: (from: string, exit: string) =>
      decideVisitorAction(
        commonsVisitorMap(policy, state.commons, "bo", 0n, from),
        decodeOpaqueId(from, "SpaceId"),
        { kind: "move", exit },
        "map-only",
      ),
  };
}

it("clears a given-up room only once nothing hangs off it, and strands neither guests nor goods", () => {
  const w = world(map({ standing: "clears" }));
  w.act("ada", "turf", { kind: "claim" });
  w.act("ada", "turf", room("gate", "Kiln"));
  w.act("ada", "lot-1", room("stair", "Loft"));
  w.act("ada", "lot-2", { kind: "make", recipeId: "mat" });
  expect(w.decide("bo", "lot-1", { kind: "release", spaceId: "lot-1" })).toMatchObject({
    code: "not-owner",
  });

  // The loft is entered through the kiln, so the kiln stays, with no owner and open to all.
  expect(w.act("ada", "court", { kind: "release", spaceId: "lot-1" })).toMatchObject({
    standing: "stays",
  });
  expect(w.go("turf", "gate")).toMatchObject({ ok: true, spaceId: "lot-1" });
  expect(w.act("bo", "lot-1", { kind: "claim" })).toMatchObject({ spaceId: "lot-1" });

  // The loft clears: its mat moves to the kiln and a guest left standing there can walk out.
  expect(w.act("ada", "lot-2", { kind: "release", spaceId: "lot-2" })).toMatchObject({
    standing: "clears",
  });
  expect(w.at().commons!.rooms.map((entry) => entry.spaceId)).toEqual(["lot-1"]);
  expect(w.at().commons!.objects).toMatchObject([{ name: "mat", spaceId: "lot-1" }]);
  expect(w.go("lot-2", "out")).toMatchObject({ ok: true, spaceId: "court" });
  expect(w.go("lot-1", "stair")).toMatchObject({ code: "no-exit" });

  // A co-owner who leaves ends only their own part, and a room something lies in stays.
  w.act("bo", "lot-1", { kind: "share", spaceId: "lot-1", personaId: "cy" });
  expect(w.act("bo", "lot-1", { kind: "release", spaceId: "lot-1" })).toMatchObject({
    standing: "stays",
  });
  expect(w.at().commons!.owners.find((entry) => entry.spaceId === "lot-1")).toMatchObject({
    personaIds: ["cy"],
  });
  w.put("lot-1");
  expect(w.act("cy", "lot-1", { kind: "release", spaceId: "lot-1" })).toMatchObject({
    standing: "stays",
  });
  // The lot no one owns is built on; the free one is next to be built.
  expect(w.act("ada", "turf", room("arch", "Shed"))).toMatchObject({ spaceId: "lot-2" });
});

it("lets a guest a cleared room left behind out of the next one, but not into the private room it is off", () => {
  const w = world(map({ standing: "clears" }));
  w.act("ada", "turf", { kind: "claim" });
  w.act("ada", "turf", room("gate", "Kiln"));
  w.act("ada", "lot-1", room("stair", "Loft"));
  // Bo is in the loft when it clears; Ada then shuts the kiln and builds off it on the same lot.
  w.act("ada", "court", { kind: "release", spaceId: "lot-2" });
  const only = (...admit: string[]): CommonsAction => ({
    kind: "access",
    spaceId: "lot-1",
    entry: "invited",
    admit,
  });
  w.act("ada", "lot-1", only());
  expect(w.act("ada", "lot-1", room("hatch", "Cellar"))).toMatchObject({ spaceId: "lot-2" });
  expect(w.go("turf", "gate")).toMatchObject({ code: "entry-denied" });
  expect(w.go("lot-2", "back")).toMatchObject({ ok: true, spaceId: "court" });
  // Invited into the kiln, Bo goes back through it as anyone does.
  w.act("ada", "lot-1", only("bo"));
  expect(w.go("lot-2", "back")).toMatchObject({ ok: true, spaceId: "lot-1" });
});

it("lets an owner who is no builder give up a share, and refuses one who holds none", () => {
  const policy = map();
  const w = world(policy);
  w.act("ada", "turf", { kind: "claim" });
  w.act("ada", "turf", { kind: "share", spaceId: "turf", personaId: "cy" });
  w.act("ada", "court", { kind: "release", spaceId: "turf" });
  const gives = (personaId: string) =>
    decideCommons(
      policy,
      w.at().commons,
      { personaId, roles: [], spaceId: "court" },
      { kind: "release", spaceId: "turf" },
    );
  expect(gives("bo")).toMatchObject({ code: "not-builder" });
  expect(gives("cy")).toMatchObject({ ok: true, commons: { owners: [] } });
});

it("restarts a claim's clock only by an act the pack counts, and without a rule nothing lapses", () => {
  const w = world(map({ standing: "stays", lapse }));
  const due = () =>
    commonsClaimsOf(w.at(), "ada").map(({ id, act, warnAt, deadline }) => [
      id,
      act,
      Number(warnAt) / DAY,
      Number(deadline) / DAY,
    ]);
  w.act("ada", "turf", { kind: "claim" });
  expect(due()).toEqual([["turf", "claim", 23, 30]]);
  // Building tends the ground built from and opens the room's own claim.
  w.act("ada", "turf", room("gate", "Kiln"), 5);
  expect(due()).toEqual([
    ["lot-1", "claim", 28, 35],
    ["turf", "build", 28, 35],
  ]);
  w.act("ada", "lot-1", { kind: "access", spaceId: "lot-1", entry: "open" }, 9);
  w.act("ada", "lot-1", { kind: "keep" }, 10);
  expect(due()).toEqual([
    ["turf", "build", 28, 35],
    ["lot-1", "keep", 33, 40],
  ]);
  w.act("ada", "court", { kind: "release", spaceId: "turf" }, 11);
  expect(due()).toEqual([["lot-1", "keep", 33, 40]]);

  const never = world(map());
  never.act("ada", "turf", { kind: "claim" });
  expect(never.at().claims).toBeUndefined();
  expect(never.act("ada", "turf", { kind: "release", spaceId: "turf" })).toEqual({
    action: "release",
    personaId: "ada",
    spaceId: "turf",
    standing: "stays",
  });
});
