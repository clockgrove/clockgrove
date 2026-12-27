// test-tier: 0
// test-seconds: 0.1
// test-claim: Visitor policies bind timed warnings and recovery to declared rooms and things without granting consent.
import { expect, it } from "vitest";
import { parseVisitorPolicy } from "../src/index.js";

const room = (id: string) => ({ id, name: "Room", description: "Stone walls.", exits: [] });
const policy = {
  type: "clockgrove.visitor-policy",
  schemaVersion: 1,
  entrySpaceId: "mine.hut",
  spaces: [room("mine.hut"), room("mine.shaft")],
  entities: [{ id: "mine.lamp", name: "Lamp", description: "A brass lamp." }],
};
const first = { afterMs: 0, text: "The air stings." };
const danger = {
  spaceId: "mine.shaft",
  warnings: [first, { afterMs: 5000, text: "Leave now!" }],
  fatalAfterMs: 8000,
};
const setback = {
  wakeSpaceId: "mine.hut",
  drop: ["mine.lamp"],
  extinguish: true,
  healthCost: 2000,
};

it("leaves undeclared policies unchanged", () => {
  expect(parseVisitorPolicy(policy)).toStrictEqual(policy);
  const withNeeds = { ...policy, game: { harm: true }, playerNeeds: {} };
  expect(parseVisitorPolicy(withNeeds)).toStrictEqual(withNeeds);
});

it("binds danger and setback independently or together", () => {
  for (const playerNeeds of [
    { dangers: [danger] },
    { setback: { ...setback, drop: "all" } },
    { dangers: [danger], setback },
  ]) {
    const declared = { ...policy, game: { harm: true }, playerNeeds };
    expect(parseVisitorPolicy(declared)).toStrictEqual(declared);
  }
});

it("rejects missing harm permission, unsafe warnings and invalid setback choices at their fields", () => {
  const rejects = (playerNeeds: unknown, field: string, harm = true) =>
    expect(() =>
      parseVisitorPolicy({ ...policy, ...(harm && { game: { harm: true } }), playerNeeds }),
    ).toThrow(expect.objectContaining({ path: "visitorPolicy.playerNeeds" + field }));
  rejects({ dangers: [danger] }, "", false);
  rejects({ setback }, "", false);
  rejects({ dangers: [danger, danger] }, ".dangers[1].spaceId");
  for (const [change, field] of [
    [{ spaceId: "mine.void" }, "spaceId"],
    [{ warnings: [] }, "warnings"],
    [{ warnings: [first, first] }, "warnings[1].afterMs"],
    [{ fatalAfterMs: 5000 }, "warnings[1].afterMs"],
    [{ fatalAfterMs: 1.5 }, "fatalAfterMs"],
    [{ warnings: [{ ...first, text: " " }] }, "warnings[0].text"],
    [{ agree: true }, "agree"],
  ] as const)
    rejects({ dangers: [{ ...danger, ...change }] }, ".dangers[0]." + field);
  for (const [change, field] of [
    [{ wakeSpaceId: "mine.shaft" }, "wakeSpaceId"],
    [{ wakeSpaceId: "mine.void" }, "wakeSpaceId"],
    [{ drop: ["mine.void"] }, "drop[0]"],
    [{ drop: ["mine.lamp", "mine.lamp"] }, "drop[1]"],
    [{ extinguish: 1 }, "extinguish"],
    [{ healthCost: 10000 }, "healthCost"],
  ] as const)
    rejects({ dangers: [danger], setback: { ...setback, ...change } }, ".setback." + field);
});
