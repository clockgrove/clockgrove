// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: A cave, played alone or together, plays by the element rules by default: rain, sun, fire,
//   pours and a held light act on its things, what its own rules name never burns, a burned thing
//   is on record and comes back, and the cave is won as before
import { expect, it } from "vitest";
import { checkWinnability } from "../cli/winnability.js";
import type { GameAnswer, PrivateGameDefinition } from "../src/index.js";
import { engineFixture } from "./engine-fixture.js";
import {
  bucket,
  caveSource,
  expeditionSource,
  type Fact,
  jug,
  key,
  lantern,
  playIn,
  rag,
  seal,
  slate,
  stone,
  stool,
  words,
} from "./fixtures/played-elements.js";

const WATER: Fact[] = [
  ["jug", "material", "clay"],
  ["jug", "capacity", 4],
  ["jug", "holds", "water"],
  ["jug", "amount", 3],
  ["bucket", "capacity", 2],
];
const FUEL: Fact[] = [
  ["rag", "material", "linen"],
  ["rag", "mass", 300],
  ["stool", "material", "pine"],
  ["key", "material", "pine"],
  ["stone", "material", "pine"],
];
const light = { kind: "light", target: lantern } as const;
const pickup = (objectId: typeof lantern) => ({ kind: "pickup", objectId }) as const;
const hold = (targetId: typeof lantern) => ({ kind: "hold", objectId: lantern, targetId }) as const;
const go = (exit: string) => ({ kind: "move", exit }) as const;

it("rain, sun, pours and a held lantern act on a cave's things with fire off", async () => {
  const { act, matter, session, world } = await playIn(
    await caveSource([
      ...WATER,
      ...FUEL,
      ["hut", "sky", "sun"],
      ["mouth", "sky", "rain"],
      ["seal", "material", "beeswax"],
    ]),
  );
  expect(words(session.read(), "here")).toEqual(["The sun shines here."]);
  expect(words(session.read(), jug)).toEqual([
    "It holds 3 measures of water.",
    "It holds 3 of 4 measures.",
  ]);
  expect(session.act(hold(seal)).refusal).toEqual({
    code: "not-carried",
    reason: "You are not carrying the lantern.",
  });
  act(pickup(lantern));
  expect(session.act(hold(seal)).refusal).toEqual({
    code: "no-effect",
    reason: "Holding the lantern to the seal changes nothing.",
  });
  act(light);
  // Nothing is written for the seal: it is wax, so the lantern's flame softens it.
  const soft = act(hold(seal));
  expect(soft.sounds).toEqual(["You hold the lantern to the seal."]);
  expect(words(soft, seal)).toEqual(["It feels dry.", "It is hot and has gone soft."]);
  // With fire off, cloth held to a flame only grows hot, and cools again.
  expect(words(act(hold(rag)), rag)[1]).toBe("It is hot to the touch.");
  expect(words(act(pickup(rag)), rag)[1]).toBe("It feels warm.");
  expect(matter()).toBeUndefined();

  act(pickup(jug));
  act({ kind: "pour", objectId: jug, into: bucket });
  expect(matter()).toEqual([
    { kind: "poured", from: jug, into: bucket, substance: "water", amount: 2 },
    {
      kind: "spilled",
      from: jug,
      onto: "ground",
      spaceId: "cave.hut",
      substance: "water",
      amount: 1,
      soaked: true,
    },
  ]);
  expect(session.act({ kind: "pour", objectId: jug }).refusal?.code).toBe("empty");
  expect(session.act({ kind: "pour", objectId: jug, into: stool }).refusal?.code).toBe(
    "unknown-target",
  );
  act(pickup(key));
  const rained = act(go("mouth"));
  expect(words(rained, "here")).toEqual(["Rain falls here."]);
  expect(words(rained, rag)[0]).toBe("It is soaked through.");
  expect(words(act(go("hut")), rag)[0]).toBe("It feels damp.");
  expect(words(session.undo(), rag)[0]).toBe("It is soaked through.");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("fire burns a cave's things to ash, spares what its rules name, and the cave is still won", async () => {
  const { act, matter, session, world } = await playIn(
    await caveSource([...FUEL, ["seep", "sky", "rain"], ["seal", "material", "beeswax"]], {
      fire: true,
    }),
  );
  const fire = () =>
    session
      .perceptions()
      .flatMap(({ cause, perception }) =>
        perception.kind === "fire" ? [[cause, perception.text]] : [],
      );
  act(pickup(lantern));
  act(light);
  act(pickup(key));
  // The key opens the way, so the cave's rule for it wins: it grows hot and never catches.
  expect(words(act(hold(key)), key)).toEqual(["It feels dry.", "It is hot to the touch."]);
  expect(matter()).toBeUndefined();
  expect(words(act(hold(rag)), rag)[1]).toBe("It is burning.");
  expect(matter()).toEqual([{ kind: "caught", objectId: rag }]);
  const lit = session.snapshot().journal.findLastIndex(({ kind }) => kind === "action") + 1;
  expect(fire()).toEqual([
    [lit, "A fire burns here."],
    [lit, "You smell smoke."],
    [lit, "You hear a fire crackle."],
  ]);
  // The fire warms what is near it.
  expect(words(act({ kind: "wait" }), seal)[1]).toBe("It feels warm.");
  expect(words(act({ kind: "wait" }), rag)[1]).toBe("It has burned to ash.");
  expect(matter()).toEqual([{ kind: "burned", objectId: rag, ashGrams: 3, goneGrams: 297 }]);

  // A stool burning at the mouth is seen, smelled and heard from the hut.
  act(go("mouth"));
  expect(session.act({ kind: "restore", objectId: rag }).refusal?.code).toBe("policy-denied");
  act(hold(stool));
  act(go("hut"));
  expect(
    fire()
      .slice(-3)
      .map(([, text]) => text),
  ).toEqual([
    "Firelight flickers through the way to the mouth.",
    "Smoke drifts in from the mouth.",
    "You hear a fire crackle beyond the mouth.",
  ]);
  const whole = act({ kind: "restore", objectId: rag });
  expect(words(whole, rag)).toEqual([]);
  expect(session.act({ kind: "restore", objectId: rag }).refusal?.code).toBe("not-broken");
  // A burning rag carried into the rain at the seep goes out.
  act(pickup(rag));
  act(go("mouth"));
  act(hold(rag));
  expect(words(act(go("seep")), rag)).toEqual(["It is soaked through.", "It is charred."]);
  expect(matter()).toContainEqual({ kind: "put-out", objectId: rag, by: "rain" });

  // Won as before: the stone, wood too, comes home whatever flame is held to it.
  while (!session.read().look.ok || !seen(session.read(), stone)) act({ kind: "wait" });
  act(pickup(stone));
  act(hold(stone));
  expect(matter()?.some(({ kind }) => kind === "caught")).toBeFalsy();
  act(go("mouth"));
  act(go("hut"));
  expect(act({ kind: "deposit", objectId: stone }).outcome).toBe("won");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("fire spreads between the dry things a cave visitor carries, and poured water stops it", async () => {
  const { act, matter } = await playIn(
    await caveSource([...WATER, ...FUEL, ["slate", "material", "pine"]], { fire: true }),
  );
  for (const objectId of [lantern, key, rag, jug]) act(pickup(objectId));
  act(light);
  act(go("mouth"));
  act(pickup(slate));
  act(hold(slate));
  expect(matter()).toEqual([{ kind: "caught", objectId: slate }]);
  // The rag catches from the slate in the same hands; the key and the jug do not.
  act({ kind: "wait" });
  expect(matter()).toEqual([{ kind: "caught", objectId: rag }]);
  act({ kind: "pour", objectId: jug, into: slate });
  expect(matter()).toEqual([
    {
      kind: "spilled",
      from: jug,
      onto: slate,
      spaceId: "cave.mouth",
      substance: "water",
      amount: 3,
      soaked: true,
    },
    { kind: "put-out", objectId: slate, by: "water" },
  ]);
});

it("the cave's search finds the same wins with its things burning as with nothing of them written", async () => {
  const { definition } = await engineFixture();
  const { policy } = definition;
  const plain = checkWinnability(definition);
  expect(plain.status).toBe("ok");
  const pine = (name: string) => [
    { subject: `cave.${name}`, fact: "heat", status: "confirmed", value: "burning" } as const,
    { subject: `cave.${name}`, fact: "material", status: "confirmed", value: "pine" } as const,
  ];
  const ablaze: PrivateGameDefinition = {
    ...definition,
    policy: {
      ...policy,
      game: { ...policy.game!, fire: true },
      facts: ["key", "slate", "stone"].flatMap(pine),
      elementClasses: [{ material: "pine", status: "confirmed", class: "wood" }],
    },
  };
  expect(checkWinnability(ablaze)).toEqual(plain);
});

it("a cave played together burns, records and restores for every visitor", async () => {
  const { world, session, bob, matter } = await together([
    ...FUEL,
    ["seal", "material", "beeswax"],
  ]);
  const act = accepted(session);
  for (const action of [pickup(lantern), light, hold(rag)]) act(action);
  expect(matter()).toEqual([{ kind: "caught", objectId: rag }]);
  expect(words(bob.read(), rag)[1]).toBe("It is burning.");
  expect([fires(session).length, fires(bob).length]).toEqual([3, 3]);
  // Bob sees what was held to what.
  expect(bob.perceptions().map(({ perception }) => perception)).toContainEqual({
    kind: "act",
    person: { id: "visitor-person-1", name: "Visitor 1", kind: "visitor" },
    text: "Visitor 1 held the lantern to the rag.",
  });
  act({ kind: "wait" });
  accepted(bob)({ kind: "wait" });
  expect(matter()).toEqual([{ kind: "burned", objectId: rag, ashGrams: 3, goneGrams: 297 }]);
  expect(words(session.read(), rag)[1]).toBe("It has burned to ash.");
  // Any visitor puts back what burned, by its name too.
  accepted(bob)({ kind: "restore", objectId: "Rag" });
  expect(words(session.read(), rag)).toEqual([]);
  expect(session.perceptions().at(-1)!.perception).toMatchObject({
    kind: "act",
    text: "Visitor 2 put back the rag.",
  });
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("a cave's and an expedition's referee offers pours and holds, and a cave's what burned", async () => {
  const offered = ({ referee }: Awaited<ReturnType<typeof playIn>>["session"]) => {
    const menu = referee({ action: "Set the rag alight." });
    if (!menu.ok) throw new Error(menu.refusal.reason);
    return menu.request.offers.flatMap((offer) => (offer.kind === "act" ? [offer.act] : []));
  };
  for (const source of [
    await caveSource(FUEL, { fire: true }),
    await expeditionSource(FUEL.slice(0, 2), { fire: true }),
  ]) {
    const { act, session } = await playIn(source);
    act(pickup(lantern));
    act(light);
    const acts = offered(session);
    expect(acts).toContainEqual({ kind: "pour", objectId: lantern });
    expect(acts).toContainEqual(hold(rag));
    expect(acts.some(({ kind }) => kind === "restore")).toBe(false);
    const ruling = { kind: "act", act: hold(rag) } as const;
    act({ kind: "referee", action: "Set the rag alight.", ruling });
    act({ kind: "wait" });
    act({ kind: "wait" });
    expect(words(session.read(), rag)[1]).toBe("It has burned to ash.");
    expect(offered(session).filter(({ kind }) => kind === "restore")).toEqual(
      session.read().lightLeft ? [] : [{ kind: "restore", objectId: rag }],
    );
  }
  const { act, session } = await playIn(await caveSource([]));
  act(pickup(lantern));
  expect(offered(session).some(({ kind }) => kind === "pour" || kind === "hold")).toBe(false);
});

it("a cave thing its rules name starts hot, not burning, and lights nothing", async () => {
  const { act, matter, session } = await playIn(
    await caveSource([...FUEL, ["key", "heat", "burning"]], { fire: true }),
  );
  expect(words(session.read(), key)).toEqual(["It feels dry.", "It is hot to the touch."]);
  expect(session.perceptions()).toEqual([]);
  act(pickup(key));
  act(pickup(rag));
  for (let turn = 0; turn < 4; turn++) {
    act({ kind: "wait" });
    expect(matter()).toBeUndefined();
  }
});

it("water poured on a thing a cave character then carries off is spilled where it was poured", async () => {
  const { act, matter } = await playIn(await caveSource([...WATER, ...FUEL]));
  act(pickup(jug));
  act(pickup(key));
  expect(seen(act(go("mouth")), stone)).toBe(true);
  const after = act({ kind: "pour", objectId: jug, into: stone });
  expect(seen(after, stone)).toBe(false);
  expect(matter()).toEqual([
    {
      kind: "spilled",
      from: jug,
      onto: stone,
      spaceId: "cave.mouth",
      substance: "water",
      amount: 3,
      soaked: true,
    },
  ]);
});

it("a fire already burning in a cave reaches each visitor as they come", async () => {
  const { session, bob, world } = await together([...FUEL, ["stool", "heat", "burning"]]);
  const cues = [
    "Firelight flickers through the way to the mouth.",
    "Smoke drifts in from the mouth.",
    "You hear a fire crackle beyond the mouth.",
  ];
  expect(fires(session)).toEqual(cues.map((text) => [1, text]));
  expect(fires(bob).map(([, text]) => text)).toEqual(cues);
  const { journal } = session.snapshot();
  // The join is the cause of what Bob, the newcomer, takes in.
  const joined = journal.findIndex(({ kind }) => kind === "joined") + 1;
  expect(
    journal.flatMap((entry) =>
      entry.kind === "perception" && entry.for === "guest-2" ? [entry.cause] : [],
    ),
  ).toEqual([joined, joined, joined]);
  expect(world.replay(journal)).toEqual(session.snapshot());

  // Alone, starting over begins with the same fire.
  const alone = await playIn(
    await caveSource([...FUEL, ["stool", "heat", "burning"]], { fire: true }),
  );
  alone.act({ kind: "wait" });
  alone.session.startOver();
  const over = alone.session.snapshot().journal.findIndex(({ kind }) => kind === "start-over") + 1;
  expect(fires(alone.session).slice(-3)).toEqual(cues.map((text) => [over, text]));
  expect(alone.world.replay(alone.session.snapshot().journal)).toEqual(alone.session.snapshot());
});

it("a cave tells a place's sky and water with nothing sorted in the pack", async () => {
  const { act, session } = await playIn(
    await caveSource([
      ["hut", "sky", "rain"],
      ["mouth", "water", "shallow"],
    ]),
  );
  expect(words(session.read(), "here")).toEqual(["Rain falls here."]);
  act(pickup(key));
  expect(words(act(go("mouth")), "here")).toEqual(["Shallow water covers the ground here."]);
});

it("what burned on the winning turn of a cave played together is put back after the win", async () => {
  const { world, session, bob, matter } = await together(FUEL);
  const act = accepted(session);
  for (const action of [pickup(lantern), light, pickup(key), go("mouth"), go("seep")]) act(action);
  while (!seen(session.read(), stone)) act({ kind: "wait" });
  for (const action of [pickup(stone), go("mouth"), go("hut")]) act(action);
  act({ kind: "drop", objectId: key });
  for (const action of [pickup(key), go("mouth")]) accepted(bob)(action);
  for (const action of [hold(rag), { kind: "wait" } as const]) act(action);
  expect(act({ kind: "deposit", objectId: stone }).outcome).toBe("won");
  expect(matter()).toEqual([{ kind: "burned", objectId: rag, ashGrams: 3, goneGrams: 297 }]);
  expect(session.act({ kind: "wait" }).refusal?.code).toBe("won");
  expect(session.undo().refusal?.code).toBe("shared-game");
  // Bob is still at the mouth and can no longer walk home, and puts the rag back from there.
  expect(accepted(bob)({ kind: "restore", objectId: rag }).outcome).toBe("won");
  expect(words(session.read(), rag)).toEqual([]);
  expect(session.act({ kind: "restore", objectId: rag }).refusal?.code).toBe("not-broken");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("what burned as a cave played together ran out of turns is put back after the last one", async () => {
  const { world, session, bob, matter } = await together(FUEL);
  const act = accepted(session);
  for (const action of [pickup(lantern), light]) act(action);
  for (const action of [pickup(key), go("mouth")]) accepted(bob)(action);
  while (session.standing().turns < 253) act({ kind: "wait" });
  for (const action of [hold(rag), { kind: "wait" }, { kind: "wait" }] as const) act(action);
  expect(session.standing()).toEqual({ turns: 256, finished: true });
  expect(matter()).toEqual([{ kind: "burned", objectId: rag, ashGrams: 3, goneGrams: 297 }]);
  expect(session.undo().refusal?.code).toBe("shared-game");
  // Bob is still at the mouth and can no longer walk home, and puts the rag back from there.
  accepted(bob)({ kind: "restore", objectId: rag });
  expect(words(session.read(), rag)).toEqual([]);
  expect(session.act({ kind: "restore", objectId: rag }).refusal?.code).toBe("not-broken");
  expect(session.act({ kind: "wait" }).refusal).toEqual({
    code: "turn-limit",
    reason: "The game is over: it reached its turn limit.",
  });
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

/** A burning-allowed cave that Bob joined as its second visitor. */
async function together(facts: Fact[]) {
  const played = await playIn(await caveSource(facts, { fire: true, visitors: 2 }));
  const joined = played.world.join(played.issuer, played.session);
  if (!joined.ok) throw new Error(joined.refusal.reason);
  return { ...played, bob: joined.session };
}

type Session = Awaited<ReturnType<typeof playIn>>["session"];

/** The acts of one visitor that must be accepted. */
function accepted(session: Session) {
  return (action: Parameters<Session["act"]>[0]) => {
    const answer = session.act(action);
    expect(answer.refusal).toBeUndefined();
    return answer;
  };
}

/** Each fire cue in a visitor's feed, with its cause. */
function fires(session: Session) {
  return session
    .perceptions()
    .flatMap(({ cause, perception }) =>
      perception.kind === "fire" ? [[cause, perception.text]] : [],
    );
}

function seen(answer: GameAnswer, id: string) {
  return answer.look.ok && answer.look.entities.some((entity) => entity.id === id);
}
