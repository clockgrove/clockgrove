// test-tier: 0
// test-seconds: 1
// test-claim: A game declares solo and shared sides with exclusive holdings and an explicit rule for departure.
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

it("reads side capacities, common holdings and departure rules and refuses ambiguous allocations", () => {
  const north = {
    id: "north",
    name: "North Valley",
    capacity: 1,
    holds: { things: ["cart"], places: ["orchard"], people: ["grower"] },
    onAbandon: { kind: "invite" },
  };
  const south = {
    id: "south",
    name: "South Valley",
    capacity: 2,
    holds: {},
    onAbandon: { kind: "dissolve", property: "release" },
  };
  const game = {
    id: "harvest",
    name: "Harvest",
    about: "Bring in the apples.",
    players: { min: 2, max: 3 },
    start: { on: "players" },
    sides: [north, south],
    endings: [
      {
        id: "home",
        name: "Home",
        how: "Bring the cart home.",
        says: "The cart is home.",
        when: { is: "thing-in", thing: "cart", space: "orchard" },
        result: "win",
      },
    ],
  };
  const read = (...games: unknown[]) =>
    parseVisitorPolicy({
      type: "clockgrove.visitor-policy",
      schemaVersion: 1,
      entrySpaceId: "orchard",
      spaces: [{ id: "orchard", name: "Orchard", description: "Apple trees.", exits: [] }],
      entities: [
        { id: "cart", name: "Cart", description: "A cart." },
        { id: "grower", name: "Grower", description: "A grower." },
      ],
      games,
    }).games;
  expect(read(game)?.[0]?.sides).toStrictEqual([north, south]);
  const hold = { ...north, onAbandon: { kind: "hold" } };
  expect(read({ ...game, sides: [hold, south] })?.[0]?.sides).toStrictEqual([hold, south]);

  for (const [change, field, code = "INVALID_POLICY"] of [
    [{ id: "north" }, "sides"],
    [{ capacity: 1 }, "sides"],
    [{ capacity: 0 }, "sides[1].capacity"],
    [{ holds: { people: ["cart"] } }, "sides[1].holds.people[0]"],
    [{ holds: { places: ["orchard"] } }, "sides[1].holds.places[0]"],
    [{ holds: { things: ["orchard"] } }, "sides[1].holds.things[0]"],
    [{ holds: { places: ["cart"] } }, "sides[1].holds.places[0]"],
    [{ onAbandon: { kind: "dissolve" } }, "sides[1].onAbandon.property", "MISSING_FIELD"],
    [
      { onAbandon: { kind: "hold", property: "release" } },
      "sides[1].onAbandon.property",
      "UNKNOWN_FIELD",
    ],
  ] as const) {
    expect(() => read({ ...game, sides: [north, { ...south, ...change }] })).toThrow(
      expect.objectContaining({ code, path: `visitorPolicy.games[0].${field}` }),
    );
  }
  expect(() => read(game, { ...game, id: "winter" })).toThrow("already held by a side");
  expect(() => read({ ...game, atOnce: 2 })).toThrow("only one game");
  expect(() => read({ ...game, start: { on: "world" } })).toThrow("players start");
});
