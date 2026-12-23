import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  type PlainFactRecord,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  type GameAnswer,
  seedGenesis,
} from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const id = (name: string) => decodeOpaqueId(`beacon.${name}`, "ObjectId");
// The lighthouse's things, renamed for what this journey makes of them.
const NAMES: Record<string, string> = {
  "beacon.hammer": "Lantern",
  "beacon.axe-01": "Rag",
  "beacon.glass": "Jug",
  "beacon.cistern": "Bucket",
  "beacon.larder": "Seal",
  "beacon.chair": "Stool",
  "beacon.chest": "Crate",
};
const [lantern, rag, jug, bucket, seal, stool, crate, desk] = [
  "hammer",
  "axe-01",
  "glass",
  "cistern",
  "larder",
  "chair",
  "chest",
  "desk",
].map(id) as [ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId];

type Fact = [subject: string, fact: string, value: PlainFactRecord["value"]];

async function play(
  facts: readonly Fact[],
  game: { fire?: unknown; visitors?: { maximum: number } } = {},
  names: Record<string, string> = {},
) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) => ({
      ...entity,
      ...((names[entity.id] ?? NAMES[entity.id]) && { name: names[entity.id] ?? NAMES[entity.id] }),
      ...(entity.id === "beacon.hammer" && { light: true }),
    })),
    mobility: {
      ...policy.mobility!,
      archetypes: [
        ...policy.mobility!.archetypes,
        ...["glass"].map((kind) => ({
          id: `beacon.${kind}-kind`,
          mobility: "world",
        })),
      ],
    },
    game,
  }));
  source.manifest.facts = facts
    .map(([subject, fact, value]) => ({
      subject: subject === "visitor" ? subject : `beacon.${subject}`,
      fact,
      status: "confirmed",
      value,
    }))
    .sort((a, b) =>
      a.subject === b.subject ? (a.fact < b.fact ? -1 : 1) : a.subject < b.subject ? -1 : 1,
    );
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: {
        ...parseVisitorPolicy(decodeResource(source.resources[path]!, path)),
        spaceDefinitions: validated.value.spaces,
        ...(validated.value.facts ? { facts: validated.value.facts } : {}),
      },
    },
    issuer,
  );
  const session = world.start(issuer);
  const act = (action: GameAction) => {
    const answer = session.act(action);
    expect(answer.refusal).toBeUndefined();
    return answer;
  };
  const journal = () => session.snapshot().journal;
  /** What the last action's journal entry recorded as appearing, moving or leaving. */
  const matter = () => {
    const last = journal().findLast((entry) => entry.kind === "action");
    return last?.kind === "action" ? last.matter : undefined;
  };
  return { world, issuer, session, act, journal, matter };
}

/** The states an answer tells of one thing: wetness, heat and contents, with their words. */
function states(answer: GameAnswer, subject: ObjectId) {
  return (answer.facts ?? [])
    .filter((fact) => fact.subject === subject && ["wetness", "heat", "holds"].includes(fact.fact))
    .map((fact) => `${fact.fact} ${fact.value}: ${fact.words}`);
}

const lit = (act: (action: GameAction) => GameAnswer) => {
  act({ kind: "pickup", objectId: lantern });
  return act({ kind: "light", target: lantern });
};

it("rain, wading, pouring, sun and a nearby fire move things, by material", async () => {
  const { act, session, matter, world } = await play(
    [
      ["tower", "sky", "rain"],
      ["tower", "water", "shallow"],
      ["gallery", "sky", "sun"],
      ["axe-01", "material", "linen"],
      ["glass", "material", "clay"],
      ["glass", "capacity", 4],
      ["glass", "holds", "water"],
      ["glass", "amount", 3],
      ["chair", "material", "pine"],
      ["larder", "material", "beeswax"],
      ["larder", "heat", "frozen"],
      ["hammer", "material", "brass"],
    ],
    { fire: true },
  );
  const start = session.read();
  expect(states(start, seal)).toEqual(["wetness dry: It feels dry.", "heat frozen: It is frozen."]);
  expect(states(start, rag)).toEqual([]);
  expect(states(start, jug)).toEqual(["holds water: It holds 3 measures of water."]);
  for (const thing of [rag, jug]) act({ kind: "pickup", objectId: thing });

  // The sun warms what it reaches, a step a turn.
  expect(states(act({ kind: "move", exit: "north" }), rag)).toEqual([
    "wetness dry: It feels dry.",
    "heat warm: It feels warm.",
  ]);
  // Rain soaks linen and dampens clay; the shallow water wets carried clay no further.
  const tower = act({ kind: "move", exit: "up" });
  expect(
    tower.facts?.filter(({ subject }) => subject === "here").map(({ words }) => words),
  ).toEqual(expect.arrayContaining(["Rain falls here.", "Shallow water covers the ground here."]));
  expect(states(tower, rag)[0]).toBe("wetness soaked: It is soaked through.");
  expect(states(tower, jug)[0]).toBe("wetness damp: It feels damp.");
  // Back in the sun, linen dries a step a turn and clay sheds its water at once.
  const sunlit = act({ kind: "move", exit: "down" });
  expect(states(sunlit, rag)[0]).toBe("wetness damp: It feels damp.");
  expect(states(sunlit, jug)[0]).toBe("wetness dry: It feels dry.");
  expect(states(act({ kind: "wait" }), rag)[0]).toBe("wetness dry: It feels dry.");
  expect(session.act({ kind: "wait" }).refusal?.code).toBe("policy-denied");

  // Pouring the jug's water over the stool soaks it, every measure recorded where it went.
  act({ kind: "move", exit: "south" });
  const poured = act({ kind: "pour", objectId: jug, into: stool });
  expect(matter()).toEqual([
    {
      kind: "spilled",
      from: "beacon.glass",
      onto: "beacon.chair",
      spaceId: "beacon.hall",
      substance: "water",
      amount: 3,
      soaked: true,
    },
  ]);
  expect(states(poured, stool)).toEqual([
    "wetness soaked: It is soaked through.",
    "heat cold: It feels cold.",
  ]);
  expect(states(poured, jug)).toContain("holds nothing: It is empty.");

  // A fire in the hall dries and warms what is near it, a step a turn.
  lit(act);
  act({ kind: "drop", objectId: rag });
  const caught = act({ kind: "hold", objectId: lantern, targetId: rag });
  expect(matter()).toEqual([{ kind: "caught", objectId: "beacon.axe-01" }]);
  expect(states(caught, rag)).toEqual([
    "wetness dry: It feels dry.",
    "heat burning: It is burning.",
  ]);
  const near = act({ kind: "wait" });
  expect(states(near, stool)).toEqual([
    "wetness damp: It feels damp.",
    "heat warm: It feels warm.",
  ]);
  expect(states(near, seal)).toEqual(["wetness dry: It feels dry.", "heat cold: It feels cold."]);
  const later = act({ kind: "wait" });
  expect(states(later, stool)[0]).toBe("wetness dry: It feels dry.");
  expect(states(later, seal)[1]).toBe("heat warm: It feels warm.");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("fire spreads to what touches it, burns and is dry, leaves ash, and water and rain stop it", async () => {
  const { act, session, matter, world } = await play(
    [
      ["gallery", "sky", "rain"],
      ["chest", "material", "pine"],
      ["chair", "material", "pine"],
      ["chair", "mass", 2000],
      ["axe-01", "material", "linen"],
      ["desk", "material", "oak"],
      ["desk", "wetness", "soaked"],
      ["glass", "material", "clay"],
      ["glass", "capacity", 4],
      ["glass", "holds", "water"],
      ["glass", "amount", 4],
      ["hammer", "material", "brass"],
    ],
    { fire: true },
  );
  lit(act);
  // Wet wood does not catch: the flame only dries it a step and makes it hot.
  const wet = act({ kind: "hold", objectId: lantern, targetId: desk });
  expect(matter()).toBeUndefined();
  expect(states(wet, desk)).toEqual([
    "wetness damp: It feels damp.",
    "heat hot: It is hot to the touch.",
  ]);
  // Carried out into the rain, a burning rag goes out.
  act({ kind: "pickup", objectId: rag });
  act({ kind: "hold", objectId: lantern, targetId: rag });
  expect(matter()).toEqual([{ kind: "caught", objectId: "beacon.axe-01" }]);
  const rained = act({ kind: "move", exit: "north" });
  expect(matter()).toEqual([{ kind: "put-out", objectId: "beacon.axe-01", by: "rain" }]);
  expect(states(rained, rag)).toEqual([
    "wetness soaked: It is soaked through.",
    "heat charred: It is charred.",
  ]);
  act({ kind: "move", exit: "south" });
  // The crate holding the burning stool catches on the next turn.
  act({ kind: "pickup", objectId: stool });
  act({ kind: "put", objectId: stool, containerId: crate });
  act({ kind: "hold", objectId: lantern, targetId: stool });
  expect(matter()).toEqual([{ kind: "caught", objectId: "beacon.chair" }]);
  act({ kind: "pickup", objectId: jug });
  expect(matter()).toEqual([{ kind: "caught", objectId: "beacon.chest" }]);
  // Water puts the crate out.
  const doused = act({ kind: "pour", objectId: jug, into: crate });
  expect(matter()).toEqual([
    {
      kind: "spilled",
      from: "beacon.glass",
      onto: "beacon.chest",
      spaceId: "beacon.hall",
      substance: "water",
      amount: 4,
      soaked: true,
    },
    { kind: "put-out", objectId: "beacon.chest", by: "water" },
  ]);
  // The stool still burning inside dries it a step at once.
  expect(states(doused, crate)).toEqual([
    "wetness damp: It feels damp.",
    "heat charred: It is charred.",
  ]);
  // Pine burns through in three turns: a hundredth of it stays as ash, the rest is recorded leaving.
  const ash = act({ kind: "wait" });
  expect(matter()).toEqual([
    { kind: "burned", objectId: "beacon.chair", ashGrams: 20, goneGrams: 1980 },
  ]);
  expect(states(ash, stool)).toContain("heat charred: It has burned to ash.");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("fire is off unless the author turns it on", async () => {
  const facts: Fact[] = [
    ["axe-01", "material", "linen"],
    ["desk", "material", "oak"],
    ["desk", "heat", "burning"],
    ["hammer", "material", "brass"],
  ];
  await expect(play(facts, { fire: false })).rejects.toThrow(
    '"path":"manifest.policies[5].game.fire","message":"expected true; omit fire to leave it off"',
  );
  const { act, session, journal } = await play(facts);
  // A fire the author declared is only hot while fire is off.
  expect(states(session.read(), desk)).toEqual([
    "wetness dry: It feels dry.",
    "heat hot: It is hot to the touch.",
  ]);
  lit(act);
  act({ kind: "pickup", objectId: rag });
  const held = act({ kind: "hold", objectId: lantern, targetId: rag });
  expect(states(held, rag)).toEqual([
    "wetness dry: It feels dry.",
    "heat hot: It is hot to the touch.",
  ]);
  expect(states(act({ kind: "wait" }), rag)[1]).toBe("heat warm: It feels warm.");
  expect(session.act({ kind: "wait" }).refusal?.code).toBe("policy-denied");
  expect(JSON.stringify(journal())).not.toMatch(/"matter"|"fire"/);
});

it("water, oil and grain pour between holders and spill, and every measure is accounted for", async () => {
  const { act, session, matter, world } = await play(
    [
      ["glass", "material", "clay"],
      ["glass", "capacity", 4],
      ["glass", "holds", "water"],
      ["glass", "amount", 3],
      ["cistern", "material", "tin"],
      ["cistern", "capacity", 2],
      ["chair", "material", "glass"],
      ["chair", "capacity", 2],
      ["chair", "holds", "oil"],
      ["chair", "amount", 2],
      ["axe-01", "material", "hemp"],
      ["axe-01", "capacity", 3],
      ["axe-01", "holds", "grain"],
      ["axe-01", "amount", 3],
      ["desk", "material", "oak"],
    ],
    {},
    { "beacon.chair": "Flask", "beacon.axe-01": "Sack" },
  );
  const [flask, sack] = [stool, rag];
  act({ kind: "pickup", objectId: jug });
  act({ kind: "pour", objectId: jug, into: bucket });
  expect(matter()).toEqual([
    { kind: "poured", from: "beacon.glass", into: "beacon.cistern", substance: "water", amount: 2 },
    {
      kind: "spilled",
      from: "beacon.glass",
      onto: "ground",
      spaceId: "beacon.hall",
      substance: "water",
      amount: 1,
      soaked: true,
    },
  ]);
  const before = session.snapshot().journal;
  expect(session.act({ kind: "pour", objectId: jug, into: bucket }).refusal).toEqual({
    code: "empty",
    reason: "The Jug is empty.",
  });
  expect(session.act({ kind: "pour", objectId: flask }).refusal?.code).toBe("not-carried");
  act({ kind: "pickup", objectId: flask });
  expect(session.act({ kind: "pour", objectId: flask, into: bucket }).refusal).toEqual({
    code: "mixed",
    reason: "The Bucket holds something else; they would mix.",
  });
  expect(
    session
      .snapshot()
      .journal.slice(before.length)
      .map(({ kind }) => kind),
  ).toEqual(["action"]);
  act({ kind: "pour", objectId: flask, into: desk });
  expect(matter()).toEqual([
    {
      kind: "spilled",
      from: "beacon.chair",
      onto: "beacon.desk",
      spaceId: "beacon.hall",
      substance: "oil",
      amount: 2,
      soaked: true,
    },
  ]);
  act({ kind: "pickup", objectId: sack });
  const last = act({ kind: "pour", objectId: sack });
  expect(matter()).toEqual([
    {
      kind: "spilled",
      from: "beacon.axe-01",
      onto: "ground",
      spaceId: "beacon.hall",
      substance: "grain",
      amount: 3,
      soaked: false,
    },
  ]);
  // Nothing appeared or vanished: the measures held now and those recorded spilled make the start.
  const amounts = Object.fromEntries(
    (last.facts ?? []).filter(({ fact }) => fact === "amount").map((f) => [f.subject, f.value]),
  );
  expect(amounts).toEqual({ [jug]: 0, [bucket]: 2, [flask]: 0, [sack]: 0 });
  expect(states(last, bucket)).toEqual(["holds water: It holds 2 measures of water."]);
  const spilled = session
    .snapshot()
    .journal.flatMap((entry) => (entry.kind === "action" ? (entry.matter ?? []) : []))
    .flatMap((change) => (change.kind === "spilled" ? [[change.substance, change.amount]] : []));
  expect(spilled).toEqual([
    ["water", 1],
    ["oil", 2],
    ["grain", 3],
  ]);
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("a lit lantern softens wax it is held to, with nothing written for the seal", async () => {
  const { act, session, journal } = await play([
    ["larder", "material", "beeswax"],
    ["hammer", "material", "brass"],
  ]);
  expect(states(session.read(), seal)).toEqual([]);
  act({ kind: "pickup", objectId: lantern });
  const before = journal();
  expect(session.act({ kind: "hold", objectId: lantern, targetId: seal }).refusal).toEqual({
    code: "no-effect",
    reason: "Holding the Lantern to the Seal changes nothing.",
  });
  expect(journal()).toEqual(before);
  act({ kind: "light", target: lantern });
  const soft = act({ kind: "hold", objectId: lantern, targetId: seal });
  expect(soft.facts?.filter(({ subject }) => subject === seal)).toContainEqual({
    subject: seal,
    fact: "heat",
    senses: ["sight", "touch"],
    value: "hot",
    words: "It is hot and has gone soft.",
  });
  // With nothing keeping it hot, the wax cools and firms on the next turn.
  expect(states(act({ kind: "drop", objectId: lantern }), seal)[1]).toBe(
    "heat warm: It feels warm.",
  );
});

it("a burning place sends its light, smoke and sound to those who could perceive them", async () => {
  const { act, session, issuer, world } = await play(
    [
      ["axe-01", "material", "linen"],
      ["hammer", "material", "brass"],
      ["visitor", "senses", ["sight", "touch", "hearing"]],
    ],
    { fire: true, visitors: { maximum: 3 } },
  );
  lit(act);
  const near = world.join(issuer, session, { name: "Bo" });
  const far = world.join(issuer, session, { name: "Cal" });
  if (!near.ok || !far.ok) throw new Error("join refused");
  near.session.act({ kind: "move", exit: "north" });
  far.session.act({ kind: "move", exit: "north" });
  far.session.act({ kind: "move", exit: "up" });
  act({ kind: "pickup", objectId: rag });
  act({ kind: "drop", objectId: rag });
  const fire = (feed: ReturnType<typeof session.perceptions>) =>
    feed.flatMap(({ perception }) => (perception.kind === "fire" ? [perception] : []));
  act({ kind: "hold", objectId: lantern, targetId: rag });
  // No body here can smell: the smoke reaches nobody.
  expect(fire(session.perceptions())).toEqual([
    { kind: "fire", sense: "sight", text: "A fire burns here." },
    { kind: "fire", sense: "hearing", text: "You hear a fire crackle." },
  ]);
  expect(fire(near.session.perceptions())).toEqual([
    { kind: "fire", sense: "sight", text: "Firelight flickers through the way to the south." },
    { kind: "fire", sense: "hearing", text: "You hear a fire crackle beyond the south." },
  ]);
  expect(fire(far.session.perceptions())).toEqual([]);
  // Coming down to the gallery brings the glow and the crackle to the far visitor.
  far.session.act({ kind: "move", exit: "down" });
  expect(fire(far.session.perceptions()).map(({ sense }) => sense)).toEqual(["sight", "hearing"]);
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});
