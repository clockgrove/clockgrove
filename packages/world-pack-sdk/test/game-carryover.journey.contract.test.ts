// test-tier: 0
// test-seconds: 1
// test-claim: Only a bounded writing in a listed visitor space can carry over from a declared ending.
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

it("binds a bounded writing to one ending and its destination", () => {
  const ending = {
    id: "home",
    name: "Home",
    how: "Reach home.",
    says: "Home again.",
    when: { is: "player-in", space: "home" },
    result: "win",
  };
  const read = (carryover: unknown) =>
    parseVisitorPolicy({
      type: "clockgrove.visitor-policy",
      schemaVersion: 1,
      entrySpaceId: "gate",
      spaces: ["gate", "home"].map((id) => ({ id, name: id, description: id, exits: [] })),
      entities: [],
      games: [
        {
          id: "race",
          name: "Race",
          about: "Run home.",
          players: { min: 1, max: 1 },
          start: { on: "world" },
          endings: [
            { ...ending, carryover },
            { ...ending, id: "late", result: "loss" },
          ],
        },
      ],
    }).games?.[0]?.endings;

  const writing = { kind: "writing", space: "gate", maxLength: 80, keep: 3 };
  for (const declaration of [
    writing,
    { ...writing, maxLength: 280, keep: 5 },
    { ...writing, maxLength: 1, keep: 1 },
  ]) {
    const endings = read(declaration);
    expect(endings?.[0]?.carryover).toStrictEqual(declaration);
    expect(endings?.[1]).not.toHaveProperty("carryover");
  }
  const path = "visitorPolicy.games[0].endings[0].carryover";
  for (const [key, value] of [
    ["kind", "command"],
    ["space", "elsewhere"],
    ["maxLength", 281],
    ["maxLength", 0],
    ["keep", 6],
    ["keep", 0],
    ["keep", 1.5],
  ] as const) {
    expect(() => read({ ...writing, [key]: value })).toThrowError(
      expect.objectContaining({ code: "INVALID_POLICY", path: `${path}.${key}` }),
    );
  }
  expect(() => read({ ...writing, text: "automatic" })).toThrowError(
    expect.objectContaining({ code: "UNKNOWN_FIELD", path: `${path}.text` }),
  );
  expect(() => read({ kind: "writing", space: "gate", keep: 1 })).toThrowError(
    expect.objectContaining({ code: "MISSING_FIELD", path: `${path}.maxLength` }),
  );
});
