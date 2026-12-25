// test-tier: 0
// test-seconds: 0
// test-claim: A player's own words can become tending the place they stand in and own, and giving
//   it up from anywhere; someone who owns no place is offered neither.

import { expect, it } from "vitest";
import { commonsFamily } from "../src/visitor/families/commons.js";

const policy = {
  entrySpaceId: "green",
  spaces: ["green", "nook"].map((id) => ({ id, name: id, description: id, exits: [] })),
  entities: [],
  commons: {
    builderRoles: ["builder"],
    residentRoles: ["builder"],
    claimable: ["nook"],
    lots: [],
    materials: [],
    recipes: [],
    settings: [],
    quorum: 1,
  },
};
const commons = {
  owners: [{ spaceId: "nook", personaIds: ["ada"] }],
  rooms: [],
  consumed: [],
  objects: [],
  settings: [],
  proposals: [],
  made: 0,
  proposed: 0,
};

const offered = (personaId: string, spaceId: string) =>
  commonsFamily
    .offers({
      act: { request: { authorityDecision: { inputs: { roles: ["builder"] } } } },
      policy,
      state: { commons },
      people: [],
      personaId,
      spaceId,
    } as never)
    .map(({ act }) => act)
    .filter(({ kind }) => kind === "keep" || kind === "release");

it("offers an owner's words tending where they stand and giving a place up", () => {
  const release = { kind: "release", spaceId: "nook" };
  expect(offered("ada", "nook")).toEqual([{ kind: "keep" }, release]);
  expect(offered("ada", "green")).toEqual([release]);
  expect(offered("bo", "nook")).toEqual([]);
});
