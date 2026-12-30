// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: What one player's fire, water or weather does to a thing another claimed waits for
//   that player's yes; what burned is on record and comes back; a broken holder spills, pieces
//   start as the thing was, sealed facts hold and an unsorted material is left alone
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  crate,
  desk,
  type Fact,
  jug,
  lantern,
  lit,
  play,
  rag,
  seal,
  states,
  stool,
} from "./fixtures/elements-game.js";

const HAMMER: Fact[] = [
  ["hammer", "material", "brass"],
  ["hammer", "mass", 30000],
];
const WATER: Fact[] = [
  ["glass", "material", "clay"],
  ["glass", "capacity", 4],
  ["glass", "holds", "water"],
  ["glass", "amount", 4],
];

it("one player's fire, water and weather leave another's claimed thing alone without their yes", async () => {
  const { act, session, issuer, matter, world } = await play(
    [
      ["gallery", "sky", "rain"],
      ["chair", "material", "pine"],
      ["chair", "mass", 2000],
      ["chest", "material", "pine"],
      ["axe-01", "material", "linen"],
      ["desk", "material", "oak"],
      ["hammer", "material", "brass"],
      ...WATER,
    ],
    { fire: true, visitors: { maximum: 2 } },
  );
  const joined = world.join(issuer, session, { name: "Bo" });
  if (!joined.ok) throw new Error("join refused");
  const bo = joined.session;
  for (const objectId of [stool, rag, jug])
    expect(bo.act({ kind: "claim", objectId }).refusal).toBeUndefined();
  lit(act);
  const theirs = (name: string) => ({
    code: "not-yours",
    reason: `The ${name} is Bo's; they have not let you damage it.`,
  });
  const entries = session.snapshot().journal.length;
  const refused = (action: Parameters<typeof session.act>[0]) => session.act(action).refusal;
  expect(refused({ kind: "hold", objectId: lantern, targetId: stool })).toEqual(theirs("Stool"));
  expect(session.snapshot().journal).toHaveLength(entries);
  act({ kind: "pickup", objectId: jug });
  expect(refused({ kind: "pour", objectId: jug })).toEqual(theirs("Jug"));
  // Carried by Ada into the rain, Bo's rag stays as it was; carried there by Bo it is soaked.
  act({ kind: "pickup", objectId: rag });
  expect(states(act({ kind: "move", exit: "north" }), rag)).toEqual([]);
  act({ kind: "move", exit: "south" });
  act({ kind: "drop", objectId: rag });
  bo.act({ kind: "pickup", objectId: rag });
  expect(states(bo.act({ kind: "move", exit: "north" }), rag)[0]).toBe(
    "wetness soaked: It is soaked through.",
  );
  bo.act({ kind: "move", exit: "south" });
  // Ada's fire in the crate leaves Bo's stool inside it neither warm nor alight.
  bo.act({ kind: "pickup", objectId: stool });
  bo.act({ kind: "put", objectId: stool, containerId: crate });
  act({ kind: "hold", objectId: lantern, targetId: crate });
  expect(matter()).toEqual([{ kind: "caught", objectId: "beacon.chest" }]);
  expect(states(act({ kind: "wait" }), stool)).toEqual([]);
  expect(matter()).toBeUndefined();
  // With Bo's yes the same fire takes it.
  const person = bo.read().people.find(({ kind }) => kind === "visitor")!;
  expect(bo.act({ kind: "allow", objectId: stool, personId: person.id }).refusal).toBeUndefined();
  expect(matter()).toContainEqual({ kind: "caught", objectId: "beacon.chair" });
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("a thing burned to ash is on its record, and the starter puts it back as it was", async () => {
  const { act, session, matter, world } = await play(
    [
      ["chest", "material", "straw"],
      ["chest", "mass", 5000],
      ["axe-01", "material", "stone"],
      ["desk", "material", "oak"],
      ["desk", "condition", "whole", "sealed"],
      ...HAMMER,
    ],
    { fire: true },
  );
  // No explicit class sorts stone: a flame changes nothing. A sealed desk grows hot and never catches.
  lit(act);
  expect(session.act({ kind: "hold", objectId: lantern, targetId: rag }).refusal?.code).toBe(
    "no-effect",
  );
  expect(states(act({ kind: "hold", objectId: lantern, targetId: desk }), desk)).toEqual([
    "wetness dry: It feels dry.",
    "heat hot: It is hot to the touch.",
  ]);
  act({ kind: "pickup", objectId: rag });
  act({ kind: "put", objectId: rag, containerId: crate });
  act({ kind: "hold", objectId: lantern, targetId: crate });
  const ash = act({ kind: "wait" });
  expect(matter()).toEqual([
    { kind: "burned", objectId: "beacon.chest", ashGrams: 50, goneGrams: 4950 },
  ]);
  const facts = (answer: typeof ash) =>
    (answer.facts ?? []).filter(({ subject }) => subject === crate).map(({ words }) => words);
  expect(facts(ash)).toEqual([
    "It weighs almost nothing.",
    "It feels dry.",
    "It has burned to ash.",
  ]);
  const { changes } = session.thingHistory!("beacon.chest");
  expect(changes).toEqual([
    {
      thing: "beacon.chest",
      cause: expect.any(Number),
      by: "visitor-person-1",
      act: "wait",
      how: "fire",
      from: "whole",
      to: "ash",
      spilled: ["beacon.axe-01"],
    },
  ]);
  expect(session.act({ kind: "put", objectId: lantern, containerId: crate }).refusal).toEqual({
    code: "burned-away",
    reason: "The Crate has burned to ash.",
  });
  const back = act({ kind: "restore", objectId: decodeOpaqueId("beacon.chest", "ObjectId") });
  expect(facts(back)).toEqual(["It has some weight to it.", "It is made of straw."]);
  expect(act({ kind: "put", objectId: lantern, containerId: crate }).refusal).toBeUndefined();
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("a broken holder's water is recorded spilled where it broke", async () => {
  const { act, session, matter, world } = await play([
    ...HAMMER,
    ...WATER.filter(([, fact]) => fact !== "material"),
    ["glass", "material", "glass"],
    ["glass", "mass", 500],
  ]);
  act({ kind: "pickup", objectId: jug });
  const dropped = act({ kind: "drop", objectId: jug });
  expect(dropped.facts?.some(({ subject }) => subject === jug)).toBe(false);
  const spilled = {
    kind: "spilled",
    from: "beacon.glass",
    onto: "ground",
    spaceId: "beacon.hall",
    substance: "water",
    amount: 4,
    soaked: true,
  };
  expect(matter()).toEqual([spilled]);
  // Put back, the jug is empty: its water soaked away and does not come back from nothing.
  const back = act({ kind: "restore", objectId: decodeOpaqueId("beacon.glass", "ObjectId") });
  expect(states(back, jug)).toEqual(["holds nothing: It is empty."]);
  expect(matter()).toBeUndefined();
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("the pieces of a burning, wet or hot thing start as it was", async () => {
  const facts: Fact[] = [
    ["chair", "material", "pine"],
    ["chair", "mass", 2000],
    ["desk", "material", "oak"],
    ["desk", "mass", 2000],
    ["desk", "wetness", "soaked"],
    ["larder", "heat", "burning", "sealed"],
    ["larder", "material", "beeswax"],
    ...HAMMER,
  ];
  const { act, session, matter, world } = await play(facts, { fire: true });
  lit(act);
  // Wax never burns, whatever the author declares of it: it starts hot, and sealed it stays so.
  expect(states(session.read(), seal)[1]).toBe("heat hot: It is hot and has gone soft.");
  const board = (thing: string) => decodeOpaqueId(`beacon.${thing}.piece-1`, "ObjectId");
  const wet = act({ kind: "hit", toolId: lantern, targetId: desk });
  expect(states(wet, board("desk"))[0]).toBe("wetness soaked: It is soaked through.");
  act({ kind: "hold", objectId: lantern, targetId: stool });
  act({ kind: "wait" });
  const alight = act({ kind: "hit", toolId: lantern, targetId: stool });
  expect(states(alight, board("chair"))).toEqual([
    "wetness dry: It feels dry.",
    "heat burning: It is burning.",
  ]);
  expect(matter()).toBeUndefined();
  // The stool burned one of pine's three turns and broke on the second: its boards have one left.
  act({ kind: "wait" });
  expect(matter()?.map((change) => ("objectId" in change ? change.objectId : change))).toEqual([
    "beacon.chair.piece-1",
    "beacon.chair.piece-2",
    "beacon.chair.heap",
  ]);
  // Put back and broken again, the stool leaves boards, not the ash of the first ones.
  act({ kind: "restore", objectId: decodeOpaqueId("beacon.chair", "ObjectId") });
  const again = act({ kind: "hit", toolId: lantern, targetId: stool });
  expect(again.facts?.some(({ subject }) => subject === board("chair"))).toBe(true);
  expect(states(again, board("chair"))).toEqual([]);
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("a fire the author set reaches each visitor as they come, and none burns a sealed thing", async () => {
  const { session, issuer, world } = await play(
    [
      ["chair", "material", "pine"],
      ["chair", "heat", "burning"],
      ["desk", "material", "oak"],
      ["desk", "condition", "whole", "sealed"],
      ["desk", "heat", "burning"],
    ],
    { fire: true, visitors: { maximum: 2 } },
  );
  expect(states(session.read(), desk)[1]).toBe("heat hot: It is hot to the touch.");
  const cues = ["A fire burns here.", "You smell smoke.", "You hear a fire crackle."];
  const felt = (visitor: { perceptions: typeof session.perceptions }) =>
    visitor
      .perceptions()
      .flatMap(({ cause, perception }) =>
        perception.kind === "fire" ? [[cause, perception.text]] : [],
      );
  expect(felt(session)).toEqual(cues.map((text) => [1, text]));
  const joined = world.join(issuer, session, { name: "Bo" });
  if (!joined.ok) throw new Error("join refused");
  expect(felt(joined.session)).toEqual(cues.map((text) => [1, text]));
  expect(felt(session)).toHaveLength(3);
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});
