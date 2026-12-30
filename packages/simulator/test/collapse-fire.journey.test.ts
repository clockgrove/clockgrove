// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: A part that burns away brings down what it held, on record after the fire; no fire of
//   one player's takes a part that holds up another's claimed one without their yes; and a test of
//   skill or a player's own words meets the same warning as the act itself
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import type { GameAction } from "../src/index.js";
import {
  crate,
  type Fact,
  jug,
  lantern,
  lit,
  play,
  rag,
  states,
  stool,
} from "./fixtures/elements-game.js";

// A heavy pine stool rests on a straw crate, and the crate on a clay jug of water.
const FACTS: Fact[] = [
  ["axe-01", "material", "linen"],
  ["chair", "mass", 30000],
  ["chair", "material", "pine"],
  ["chest", "mass", 5000],
  ["chest", "material", "straw"],
  ["glass", "amount", 4],
  ["glass", "capacity", 4],
  ["glass", "holds", "water"],
  ["glass", "mass", 500],
  ["glass", "material", "clay"],
  ["hammer", "mass", 30000],
  ["hammer", "material", "brass"],
];
const structure = [
  { id: "beacon.glass", part: "post", bears: 100000 },
  { id: "beacon.chest", part: "post", bears: 50000, restsOn: ["beacon.glass"] },
  { id: "beacon.chair", part: "beam", bears: 1000, restsOn: ["beacon.chest"] },
];
const shared = { fire: true, visitors: { maximum: 2 }, structure };
const wait = { kind: "wait" } as const;
const flame = (targetId: typeof crate) => ({ kind: "hold", objectId: lantern, targetId }) as const;

it("a post that burns to ash brings down what it held, after the fire on its record", async () => {
  const { act, session, issuer, matter, world } = await play(FACTS, shared);
  const joined = world.join(issuer, session, { name: "Bo" });
  if (!joined.ok) throw new Error("join refused");
  lit(act);
  act(flame(crate));
  act(wait);
  // The stool lands on the jug and breaks it, which spills its water the same turn.
  expect(matter()).toEqual([
    { kind: "burned", objectId: "beacon.chest", ashGrams: 50, goneGrams: 4950 },
    expect.objectContaining({ kind: "spilled", from: "beacon.glass", substance: "water" }),
  ]);
  const ada = { by: "visitor-person-1", act: "wait" };
  expect(session.thingHistory!("beacon.chair").changes).toEqual([
    expect.objectContaining({ ...ada, thing: "beacon.chest", how: "fire", to: "ash" }),
    expect.objectContaining({
      ...ada,
      thing: "beacon.chair",
      how: "collapse",
      after: "beacon.chest",
      on: "beacon.glass",
    }),
  ]);
  expect(session.thingHistory!("beacon.glass").changes.at(-1)).toMatchObject({
    how: "blow",
    to: "broken",
    after: "beacon.chair",
  });
  // Bo claimed none of it: like the fire, what it brought down is not theirs to read.
  expect(joined.session.thingHistory!().changes).toEqual([]);
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
  // The ash holds nothing up, so the stool waits for the crate, and the crate for the jug.
  const restore = (name: string) =>
    session.act({ kind: "restore", objectId: decodeOpaqueId(`beacon.${name}`, "ObjectId") });
  expect(restore("chair").refusal?.code).toBe("not-broken");
  for (const name of ["glass", "chest", "chair"]) expect(restore(name).refusal).toBeUndefined();
});

it("one player's fire never takes a part holding up another's claimed one without their yes", async () => {
  const { act, session, issuer, matter, world } = await play(FACTS, shared);
  const joined = world.join(issuer, session, { name: "Bo" });
  if (!joined.ok) throw new Error("join refused");
  const bo = joined.session;
  expect(bo.act({ kind: "claim", objectId: stool }).refusal).toBeUndefined();
  lit(act);
  expect(session.act(flame(crate)).refusal).toEqual({
    code: "not-yours",
    reason: "That would bring down the Stool, which is Bo's; they have not let you.",
  });
  // Nor does it spread there: the rag burns to ash inside the crate, and the crate never catches.
  act({ kind: "pickup", objectId: rag });
  act({ kind: "put", objectId: rag, containerId: crate });
  act(flame(rag));
  act(wait);
  expect(matter()).toBeUndefined();
  act(wait);
  expect(matter()).toEqual([expect.objectContaining({ kind: "burned" })]);
  const personId = bo.read().people.find(({ kind }) => kind === "visitor")!.id;
  expect(bo.act({ kind: "allow", objectId: stool, personId }).refusal).toBeUndefined();
  act(flame(crate));
  act(wait);
  expect(bo.thingHistory!("beacon.chair").changes.at(-1)).toMatchObject({
    how: "collapse",
    after: "beacon.chest",
  });
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("a test of skill is warned of as its act, and goes ahead when tried again", async () => {
  const outcome = { happens: true, words: "Out it comes." };
  const { session, world } = await play(FACTS, {
    structure: [
      { id: "beacon.chair", part: "post", bears: 100000 },
      { id: "beacon.glass", part: "panel", bears: 0, restsOn: ["beacon.chair"] },
    ],
    skillTests: [
      {
        id: "slip",
        act: { kind: "pickup", objectId: "beacon.chair" },
        does: "Slip the stool out.",
        good: outcome,
        fair: outcome,
        poor: { happens: false, words: "It sticks." },
      },
    ],
  });
  const slip: GameAction = {
    kind: "try",
    result: "good",
    action: { kind: "pickup", objectId: stool },
  };
  expect(session.act(slip).refusal?.code).toBe("would-fall");
  expect(session.snapshot().journal.at(-1)).toEqual({ kind: "warned", action: slip.action });
  const answer = session.act(slip);
  expect(answer.refusal).toBeUndefined();
  expect(answer.skill).toMatchObject({ test: "slip", result: "good" });
  expect(session.thingHistory!("beacon.glass").changes.at(-1)?.how).toBe("collapse");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
  // The chain in words walks from the fall back to the act.
  expect(session.whyChain!(jug)?.steps[0]).toMatchObject({ kind: "change" });
});

it("a player's own words are never offered the blow that would take a part away, but can put a fallen part back", async () => {
  const { act, session } = await play(FACTS, { structure });
  act({ kind: "pickup", objectId: lantern });
  const acts = () => {
    const menu = session.referee({ action: "do it" });
    if (!menu.ok) throw new Error(menu.refusal.reason);
    return menu.request.offers.flatMap((offer) => (offer.kind === "act" ? [offer.act] : []));
  };
  const blow: GameAction = { kind: "hit", toolId: lantern, targetId: crate };
  let answer = session.act(blow);
  for (let blows = 0; !answer.refusal && blows < 5; blows++) answer = session.act(blow);
  expect(answer.refusal?.code).toBe("would-fall");
  expect(acts()).not.toContainEqual(blow);
  act(blow);
  expect(acts()).toContainEqual({ kind: "restore", objectId: "beacon.chair" });
});

/** Two visitors, Ann the starter and Bo, in one game of these facts and parts. */
async function pair(facts: Fact[], parts: unknown) {
  const game = await play(facts, { ...shared, structure: parts });
  const joined = game.world.join(game.issuer, game.session, { name: "Bo" });
  if (!joined.ok) throw new Error("join refused");
  const bo = joined.session;
  const also = (action: GameAction) => expect(bo.act(action).refusal).toBeUndefined();
  return { ...game, bo, also };
}
const facts = (...changed: Fact[]) => [
  ...FACTS.filter(([id, fact]) => !changed.some(([of, name]) => of === id && name === fact)),
  ...changed,
];
const part = (name: string, ...restsOn: string[]) => ({
  id: `beacon.${name}`,
  part: "post",
  bears: 100000,
  ...(restsOn.length && { restsOn: restsOn.map((id) => `beacon.${id}`) }),
});

it("a try that comes to nothing spills nothing from what it would have broken", async () => {
  const outcome = { happens: true, words: "Out it comes." };
  const { session, world } = await play(facts(["chest", "mass", 30000], ["chair", "mass", 5000]), {
    structure: [part("glass"), part("chair", "glass"), part("chest", "chair")],
    skillTests: [
      {
        id: "slip",
        act: { kind: "pickup", objectId: "beacon.chair" },
        does: "Slip the stool out.",
        good: outcome,
        fair: outcome,
        poor: { happens: false, words: "It sticks." },
      },
    ],
  });
  const action = { kind: "pickup", objectId: stool } as const;
  const slip: GameAction = { kind: "try", result: "poor", action };
  expect(session.act(slip).refusal?.code).toBe("would-fall");
  const answer = session.act(slip);
  expect(answer.skill).toMatchObject({ happens: false });
  expect(session.thingHistory!().changes).toEqual([]);
  expect(states(answer, jug)).toContain("holds water: It holds 4 measures of water.");
  expect(session.snapshot().journal.at(-1)).not.toHaveProperty("matter");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("parts that burn away together each bring down only what they held, by whoever lit them", async () => {
  // The straw jug, listed first, holds nothing up; the pine crate, a rag inside it, holds the stool.
  const { act, session, also, world } = await pair(
    facts(["glass", "material", "straw"], ["chest", "material", "pine"]),
    [part("glass"), part("chest"), part("chair", "chest")],
  );
  act({ kind: "pickup", objectId: rag });
  act({ kind: "put", objectId: rag, containerId: crate });
  lit(act);
  act(flame(rag));
  // The crate catches from Ann's rag as she sets the lantern down; Bo lights the jug two turns on.
  act({ kind: "drop", objectId: lantern });
  also({ kind: "pickup", objectId: lantern });
  also(flame(jug));
  also(wait);
  const [ann, bo] = ["visitor-person-1", "visitor-person-2"];
  const { changes } = session.thingHistory!();
  const last = changes.at(-1)!.cause;
  expect(
    changes.flatMap(({ cause, thing, how, by }) => (cause === last ? [[thing, how, by]] : [])),
  ).toEqual(
    expect.arrayContaining([
      ["beacon.glass", "fire", bo],
      ["beacon.chest", "fire", ann],
      ["beacon.chair", "collapse", ann],
    ]),
  );
  expect(
    session.thingHistory!("beacon.chair").changes.map(({ thing, after }) => [thing, after]),
  ).toEqual([
    ["beacon.chest", undefined],
    ["beacon.chair", "beacon.chest"],
  ]);
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("an act on the turn a fire takes the other support needs the owner's yes, then warns", async () => {
  const both = [part("chest"), part("glass"), part("chair", "chest", "glass")];
  const take = { kind: "pickup", objectId: jug } as const;
  const { act, session, also, bo, world } = await pair(facts(), both);
  also({ kind: "claim", objectId: stool });
  lit(act);
  act(flame(crate));
  expect(session.act(take).refusal).toEqual({
    code: "not-yours",
    reason: "That would bring down the Stool, which is Bo's; they have not let you.",
  });
  const personId = bo.read().people.find(({ kind }) => kind === "visitor")!.id;
  also({ kind: "allow", objectId: stool, personId });
  expect(session.thingHistory!("beacon.chair").changes).toEqual([]);
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());

  const free = await pair(facts(), both);
  lit(free.act);
  free.act(flame(crate));
  expect(free.session.act(take).refusal).toEqual({
    code: "would-fall",
    reason: "That would bring the Stool down on you and Bo. Do it again to go ahead.",
  });
  free.act(take);
  expect(free.session.thingHistory!("beacon.chair").changes.at(-1)).toMatchObject({
    how: "collapse",
    after: "beacon.chest",
  });
  expect(free.world.replay(free.session.snapshot().journal)).toEqual(free.session.snapshot());
});

it("a fire that burned out of a visitor's sight is a missed step, though their wait passed the turn", async () => {
  const { act, session, bo, also } = await pair(FACTS, structure);
  also({ kind: "move", exit: "north" });
  lit(act);
  act(flame(crate));
  also(wait);
  also({ kind: "move", exit: "south" });
  expect(session.thingHistory!("beacon.chair").changes.map(({ how }) => how)).toContain("fire");
  const steps = bo.whyChain!(stool)!.steps;
  expect(steps.map(({ kind }) => kind)).toEqual(["missed", "missed", "now"]);
});

it("a visitor who left is told nothing of what the thing they saw crack later fell after", async () => {
  const light = facts(["hammer", "mass", 3000], ["chest", "material", "pine"]);
  const { act, session, bo, also } = await pair(light, structure);
  const blow = (targetId: typeof crate) => ({ kind: "hit", toolId: lantern, targetId }) as const;
  act({ kind: "pickup", objectId: lantern });
  act(blow(stool));
  act(blow(crate));
  also({ kind: "move", exit: "north" });
  const why = bo.whyChain!("beacon.chair");
  const history = bo.thingHistory!("beacon.chair");
  expect(why!.steps).toHaveLength(1);
  if (session.act(blow(crate)).refusal) act(blow(crate));
  expect(session.thingHistory!("beacon.chair").changes.at(-1)?.how).toBe("collapse");
  expect(bo.whyChain!("beacon.chair")).toEqual(why);
  expect(bo.thingHistory!("beacon.chair")).toEqual(history);
});
