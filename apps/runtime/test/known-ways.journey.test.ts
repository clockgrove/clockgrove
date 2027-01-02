// test-tier: 0
// test-seconds: 0.2
// test-claim: A lit high way only offers help to someone who sees or remembers it.
import "../src/world-commands.js";
import { expect, it } from "vitest";
import { liftingLookFamily } from "../src/visitor-looks/families/lifting.js";

it("offers a leg up only for a known way", async () => {
  const visitor = { personaId: "ada", worldMembershipId: "member", principalId: "owner" };
  const way = { name: "up", to: "roof", lit: true, way: { high: true, steady: true } };
  const ready = async (sight: boolean, crossed: boolean) => {
    const policy = {
      entrySpaceId: "hall",
      entities: [],
      bodySenses: sight ? ["sight"] : ["touch"],
      spaces: [
        { id: "hall", exits: [way] },
        { id: "roof", exits: [] },
      ],
    };
    const crossings = crossed ? [{ fromSpaceId: "hall", spaceId: "roof", exit: "up" }] : [];
    const state = { entities: [], visitors: [{ ...visitor, spaceId: "hall", crossings }] };
    return (
      await liftingLookFamily.acts!({
        visitor,
        authorization: visitor,
        installed: { policy },
        state,
      } as never)
    ).map(({ kind }) => kind);
  };
  const help = ["leg-up", "steady", "hold-open"];
  expect(await ready(true, false)).toEqual(help);
  expect(await ready(false, true)).toEqual(help);
  expect(await ready(false, false)).toEqual([]);
});
