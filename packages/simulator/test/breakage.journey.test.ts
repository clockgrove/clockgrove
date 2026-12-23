import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  buildWorldPack,
  decodeResource,
  type PlainFactRecord,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { derivePieces, shares } from "../src/breakage.js";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  type GameAnswer,
  type PlayableGameSession,
  seedGenesis,
} from "../src/index.js";
import { type GameSnapshot, ordinarySnapshot } from "../src/private-game.js";
import { witnessNamed } from "../src/private-game-feed.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const id = (value: string) => decodeOpaqueId(value, "ObjectId");
const fact = (subject: string, name: string, value: PlainFactRecord["value"]) =>
  ({ subject, fact: name, status: "confirmed", value }) as PlainFactRecord;

// A hammer of iron, a wicker chest, an oak settle, a pine desk already cracked, a glass, and a
// heavy load of grain, which is loose matter. Visitors know how to mend wood.
const FACTS: PlainFactRecord[] = [
  fact("beacon.axe-01", "mass", 21000),
  fact("beacon.axe-01", "material", "grain"),
  fact("beacon.chair", "mass", 6000),
  fact("beacon.chair", "material", "oak"),
  fact("beacon.chair", "size", "two-person"),
  fact("beacon.chest", "mass", 2000),
  fact("beacon.chest", "material", "wicker"),
  fact("beacon.chest", "size", "two-person"),
  fact("beacon.desk", "condition", "cracked"),
  fact("beacon.desk", "mass", 30000),
  fact("beacon.desk", "material", "pine"),
  fact("beacon.glass", "mass", 200),
  fact("beacon.glass", "material", "glass"),
  fact("beacon.hammer", "mass", 3000),
  fact("beacon.hammer", "material", "ash and iron"),
  fact("visitor", "mends", ["wood"]),
];

type WorldEntity = WorldState["entities"][number];

type Entity = Parameters<Parameters<typeof lighthouseSource>[0]>[0]["entities"][number];

/** The lighthouse with FACTS, each `facts` entry in place of FACTS' own for that subject and fact. */
async function world(
  game: Record<string, unknown>,
  facts: readonly PlainFactRecord[] = [],
  edit = (entity: Entity) => entity,
  carrying = false,
  place = (entity: WorldEntity) => entity,
  open: readonly string[] = [],
) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    ...(carrying && { carrying: true as const }),
    entities: policy.entities.map(edit),
    game,
    mobility: {
      ...policy.mobility!,
      archetypes: [
        ...policy.mobility!.archetypes.map((kind) =>
          open.includes(kind.id) ? { ...kind, container: { open: true } } : kind,
        ),
        { id: "beacon.glass-kind", mobility: "world" as const },
      ],
    },
  }));
  const replaced = (entry: PlainFactRecord) =>
    facts.some(({ subject, fact }) => subject === entry.subject && fact === entry.fact);
  const key = ({ subject, fact }: PlainFactRecord) => `${subject}\u0000${fact}`;
  source.manifest.facts = [...FACTS.filter((entry) => !replaced(entry)), ...facts]
    .filter((entry) => entry.value !== undefined)
    .sort((a, b) => (key(a) < key(b) ? -1 : 1));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  let serial = 0;
  const issuer = {
    issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }),
  };
  const { state } = seeded.value.bundle;
  const definition = {
    state: { ...state, entities: state.entities.map(place) },
    policy: {
      ...policy,
      spaceDefinitions: validated.value.spaces,
      ...(validated.value.facts ? { facts: validated.value.facts } : {}),
    },
  };
  return { world: createPrivateGameWorld(definition, issuer), issuer };
}

function play(session: PlayableGameSession, action: GameAction) {
  const answer = session.act(action);
  if (answer.refusal) throw new Error(`${action.kind}: ${answer.refusal.reason}`);
  return answer;
}

const told = (answer: GameAnswer, subject: string, name: string) =>
  answer.facts?.find((known) => known.subject === subject && known.fact === name);
const here = (answer: GameAnswer) =>
  answer.look.ok ? answer.look.entities.map((entity) => entity.id as string) : [];

it("breaks things by blow, load, fall and wear into pieces that add up, mends with them and cites every act", async () => {
  const { world: game, issuer } = await world({});
  const session = game.start(issuer);
  const hammer = id("beacon.hammer");
  play(session, { kind: "pickup", objectId: hammer });

  // A blow moves the settle by the hammer's mass and hardness against oak: two steps, then broken.
  play(session, { kind: "hit", toolId: hammer, targetId: "beacon.chair" });
  expect(told(session.read(), "beacon.chair", "condition")?.words).toBe("It is cracked.");
  const broke = play(session, {
    kind: "hit",
    toolId: hammer,
    targetId: "beacon.chair",
  });
  expect(here(broke)).not.toContain("beacon.chair");
  expect(here(broke)).toEqual(
    expect.arrayContaining(["beacon.chair.piece-1", "beacon.chair.piece-2", "beacon.chair.heap"]),
  );
  expect(
    ["beacon.chair.piece-1", "beacon.chair.piece-2", "beacon.chair.heap"].map(
      (piece) => broke.look.ok && broke.look.entities.find((entity) => entity.id === piece)?.name,
    ),
  ).toEqual(["board", "board", "splinters"]);
  // The masses add up to the settle's 6 kg: 2.4 kg, 2.4 kg and 1.2 kg, told as they feel.
  expect(
    ["beacon.chair.piece-1", "beacon.chair.piece-2", "beacon.chair.heap"].map((piece) =>
      told(broke, piece, "mass"),
    ),
  ).toEqual([
    expect.objectContaining({ value: "weighty" }),
    expect.objectContaining({ value: "weighty" }),
    expect.objectContaining({ value: "weighty" }),
  ]);

  // A board is an ordinary thing: carried, laid across the chest it bars it, taken up it frees it.
  const board = id("beacon.chair.piece-1");
  const glass = id("beacon.glass");
  play(session, { kind: "pickup", objectId: board });
  play(session, { kind: "pickup", objectId: glass });
  play(session, { kind: "bar", objectId: board, targetId: id("beacon.chest") });
  expect(
    session.act({
      kind: "put",
      objectId: glass,
      containerId: id("beacon.chest"),
    }).refusal,
  ).toEqual({ code: "barred", reason: "The Chest is barred by the board." });
  play(session, { kind: "pickup", objectId: board });
  play(session, {
    kind: "put",
    objectId: glass,
    containerId: id("beacon.chest"),
  });

  // A blow cracks the wicker chest; the heavy axe's load breaks it, and what it held spills.
  play(session, { kind: "hit", toolId: hammer, targetId: "beacon.chest" });
  play(session, { kind: "pickup", objectId: id("beacon.axe-01") });
  const spilled = play(session, {
    kind: "put",
    objectId: id("beacon.axe-01"),
    containerId: id("beacon.chest"),
  });
  expect(here(spilled)).toEqual(
    expect.arrayContaining(["beacon.glass", "beacon.axe-01", "beacon.chest.piece-1"]),
  );
  expect(here(spilled)).not.toContain("beacon.chest");

  // Loose matter breaks into one heap of all of it.
  const grain = play(session, {
    kind: "hit",
    toolId: hammer,
    targetId: "beacon.axe-01",
  });
  expect(here(grain).filter((thing) => thing.startsWith("beacon.axe-01"))).toEqual([
    "beacon.axe-01.heap",
  ]);
  expect(told(grain, "beacon.axe-01.heap", "mass")?.words).toBe("It is heavy.");

  // The other board mends the cracked desk: the hammer is the tool, visitors know wood.
  const mended = play(session, {
    kind: "mend",
    targetId: id("beacon.desk"),
    materialId: id("beacon.chair.piece-2"),
    toolId: hammer,
  });
  expect(told(mended, "beacon.desk", "condition")?.words).toBe("It is mended.");
  expect(here(mended)).not.toContain("beacon.chair.piece-2");
  expect(
    session.act({
      kind: "mend",
      targetId: id("beacon.desk"),
      materialId: id("beacon.chest.piece-1"),
      toolId: hammer,
    }).refusal?.code,
  ).toBe("not-damaged");
  expect(
    session.act({
      kind: "mend",
      targetId: id("beacon.chest.piece-2"),
      materialId: glass,
      toolId: hammer,
    }).refusal?.code,
  ).toBe("not-damaged");

  // Wear: eight blows with a light wicker board leave the pine desk as it was and mark the board.
  const lath = id("beacon.chest.piece-1");
  play(session, { kind: "pickup", objectId: lath });
  for (let blow = 0; blow < 7; blow++)
    play(session, { kind: "hit", toolId: lath, targetId: "beacon.desk" });
  expect(told(session.read(), lath, "condition")?.words).toBe("It is whole.");
  const worn = play(session, {
    kind: "hit",
    toolId: lath,
    targetId: "beacon.desk",
  });
  expect(told(worn, lath, "condition")?.words).toBe("It is marked.");
  expect(told(worn, "beacon.desk", "condition")?.words).toBe("It is mended.");

  // A fall breaks the glass into two shards and grit.
  play(session, { kind: "pickup", objectId: glass });
  const fell = play(session, { kind: "drop", objectId: glass });
  expect(here(fell)).toEqual(
    expect.arrayContaining(["beacon.glass.piece-1", "beacon.glass.piece-2", "beacon.glass.heap"]),
  );

  // Each change cites its act; the starter walks a board of the chest back to the blow and load.
  const { journal } = session.snapshot();
  const history = session.thingHistory!("beacon.chest.piece-1");
  expect(
    history.changes.map(({ thing, act, how, from, to }) => [thing, act, how, from, to]),
  ).toEqual([
    ["beacon.chest", "hit", "blow", "whole", "cracked"],
    ["beacon.chest", "put", "load", "cracked", "broken"],
    ["beacon.chest.piece-1", "hit", "wear", "whole", "marked"],
  ]);
  expect(history.changes[1]).toMatchObject({
    pieces: ["beacon.chest.piece-1", "beacon.chest.piece-2", "beacon.chest.heap"],
    spilled: ["beacon.axe-01", "beacon.glass"],
  });
  for (const change of history.changes) {
    const entry = journal[change.cause - 1];
    expect(entry?.kind).toBe("action");
    expect(entry?.kind === "action" && entry.action.kind).toBe(change.act);
  }
  expect(history.shows).toBe("It is marked.");
  const all = session.thingHistory!();
  expect(all.changes.map(({ thing, how, to }) => `${thing} ${how} ${to}`)).toEqual([
    "beacon.chair blow cracked",
    "beacon.chair blow broken",
    "beacon.chest blow cracked",
    "beacon.chest load broken",
    "beacon.axe-01 blow broken",
    "beacon.desk mend whole",
    "beacon.chest.piece-1 wear marked",
    "beacon.glass fall broken",
  ]);
  expect(all.changes.find(({ how }) => how === "mend")?.used).toBe("beacon.chair.piece-2");

  // Replay rebuilds the same world from the journal.
  expect(game.replay(journal)).toEqual(session.snapshot());
});

it("keeps masses whole and splits by material", async () => {
  const { piecesOf, blowSteps, fallSteps, loadSteps } = await import("../src/index.js");
  const door = {
    id: "door",
    name: "Door",
    mass: 30001,
    material: "oak planks",
    size: "fixed" as const,
  };
  const pieces = piecesOf(door, 0);
  expect(pieces.map(({ name, mass, size }) => [name, mass, size])).toEqual([
    ["board", 12001, "armful"],
    ["board", 12000, "armful"],
    ["splinters", 6000, "armful"],
  ]);
  expect(pieces.reduce((sum, piece) => sum + piece.mass, 0)).toBe(30001);
  expect(
    piecesOf({ id: "pot", name: "Pot", mass: 999, material: "clay" }, 0).map((p) => p.mass),
  ).toEqual([300, 300, 300, 99]);
  expect(piecesOf({ id: "sand", name: "Sand", mass: 700, material: "sand" }, 0)).toEqual([
    expect.objectContaining({
      id: "sand.heap",
      name: "heap",
      mass: 700,
      heap: true,
    }),
  ]);
  const hammer = { mass: 3000, material: "ash and iron" };
  expect(blowSteps(hammer, { mass: 30000, material: "oak" })).toBe(2);
  expect(blowSteps({ mass: 500, material: "willow" }, { mass: 30000, material: "oak" })).toBe(0);
  expect(blowSteps(hammer, { mass: 300, material: "glass" })).toBe(3);
  expect(blowSteps(hammer, { mass: 300, material: "granite" })).toBe(1);
  expect(fallSteps({ mass: 300, material: "glass" })).toBe(3);
  expect(fallSteps({ mass: 300, material: "clay" })).toBe(2);
  expect(fallSteps({ mass: 300, material: "oak" })).toBe(0);
  expect(loadSteps({ mass: 2000, material: "wicker" }, 20000)).toBe(0);
  expect(loadSteps({ mass: 2000, material: "wicker" }, 20001)).toBe(1);
  expect(loadSteps({ mass: 2000, material: "wicker" }, 80001)).toBe(3);
  // A mended thing's pieces share its live mass in the same proportions.
  expect(shares(36000, [2400, 2400, 1200])).toEqual([14400, 14400, 7200]);
  expect(shares(1001, [1, 1])).toEqual([501, 500]);
  // A pack's own id never collides with a piece, and a piece keeps its whole's secrets.
  const { added, records } = derivePieces(
    [
      { id: "jar", name: "Jar" },
      { id: "jar.piece-1", name: "Lid" },
    ],
    [
      fact("jar", "mass", 600),
      { ...fact("jar", "material", "glass"), secret: true },
    ] as PlainFactRecord[],
  );
  expect(
    added.map((piece) => piece.id).filter((piece) => !piece.startsWith("jar.broken-2.")),
  ).toEqual([]);
  expect(added.map((piece) => piece.id)).toEqual(
    expect.arrayContaining(["jar.broken-2.piece-1", "jar.broken-2.piece-2", "jar.broken-2.heap"]),
  );
  expect(records.filter((record) => record.fact === "material")).toEqual(
    added.map(({ id }) => expect.objectContaining({ subject: id, secret: true })),
  );
  expect(records.filter((record) => record.fact === "mass" && "secret" in record)).toEqual([]);
});

it("guards claimed things in a shared game, keeps every break on record and lets the starter put it back", async () => {
  const { world: game, issuer } = await world({ visitors: { maximum: 3 } });
  const owner = game.start(issuer, { name: "Ada" });
  const joined = game.join(issuer, owner, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const other = joined.session;
  const hammer = id("beacon.hammer");
  const chair = "beacon.chair";

  play(owner, { kind: "claim", objectId: id(chair) });
  play(other, { kind: "pickup", objectId: hammer });
  expect(other.act({ kind: "hit", toolId: hammer, targetId: chair }).refusal).toEqual({
    code: "not-yours",
    reason: "The Chair is Ada's; they have not let you damage it.",
  });
  // Nobody's body is harmed: this pack never declared harm.
  expect(other.act({ kind: "hit", toolId: hammer, targetId: "visitor-person-1" }).refusal).toEqual({
    code: "no-harm",
    reason: "Nobody's body can be harmed in this game.",
  });
  expect(owner.read().hurt).toBeUndefined();
  expect(
    owner.act({
      kind: "allow",
      objectId: id(chair),
      personId: "visitor-person-2",
    }).refusal,
  ).toBeUndefined();
  play(other, { kind: "hit", toolId: hammer, targetId: chair });
  expect(
    owner.perceptions().map(({ perception }) => "text" in perception && perception.text),
  ).toContain("Bo hit the Chair with the Hammer. The Chair cracked.");

  // The owner steps away; Bo breaks the settle, and its boards stay Ada's.
  play(owner, { kind: "move", exit: "north" });
  play(other, { kind: "hit", toolId: hammer, targetId: chair });
  expect(other.act({ kind: "claim", objectId: id("beacon.chair.piece-1") }).refusal?.reason).toBe(
    "The board is already Ada's.",
  );
  const late = game.join(issuer, owner, { name: "Cy" });
  if (!late.ok) throw new Error(late.refusal.reason);
  const visitor = late.session;

  // Ada started the game and owns the chair: she reads every change, though she saw only the first.
  expect(owner.thingHistory!("beacon.chair.piece-1").changes.map(({ to, by }) => [to, by])).toEqual(
    [
      ["cracked", "visitor-person-2"],
      ["broken", "visitor-person-2"],
    ],
  );
  // Bo knows what Bo did; Cy, who came later, learns only what the board shows.
  expect(other.thingHistory!("beacon.chair.piece-1").changes).toHaveLength(2);
  expect(visitor.thingHistory!("beacon.chair.piece-1")).toEqual({
    changes: [],
    shows: "It is whole.",
  });
  expect(JSON.stringify(visitor.perceptions())).not.toContain("broke");

  // Only the starter puts a broken thing back; it returns as it was, its pieces gone.
  expect(other.act({ kind: "restore", objectId: chair }).refusal?.code).toBe("not-owner");
  play(owner, { kind: "move", exit: "south" });
  const restored = play(owner, { kind: "restore", objectId: chair });
  expect(here(restored)).toContain(chair);
  expect(here(restored).filter((thing) => thing.startsWith("beacon.chair."))).toEqual([]);
  expect(told(restored, chair, "condition")?.words).toBe("It is cracked.");
  expect(owner.thingHistory!(chair).changes.map(({ how, to }) => `${how} ${to}`)).toEqual([
    "blow cracked",
    "blow broken",
    "restore cracked",
  ]);
  expect(game.replay(owner.snapshot().journal)).toEqual(owner.snapshot());

  // No game rule turns the record or the guard off: an unknown rule is refused.
  await expect(
    lighthouseSource((policy) => ({
      ...policy,
      game: { visitors: { maximum: 2 }, record: false },
    })),
  ).rejects.toThrow("UNKNOWN_FIELD");
});

it("harms a body only where the author declared it and every player agreed on joining", async () => {
  const { world: game, issuer } = await world({
    visitors: { maximum: 2 },
    harm: true,
  });
  expect(game.agreementRefusal()).toEqual({
    code: "harm-not-agreed",
    reason: "Bodies can be harmed in this game; agree to that to join it.",
  });
  expect(() => game.start(issuer)).toThrow("agree to that");
  const first = game.start(issuer, { agree: ["harm"] });
  const refused = game.join(issuer, first, { name: "Bo" });
  expect(refused.ok || refused.refusal.code).toBe("harm-not-agreed");
  const joined = game.join(issuer, first, { name: "Bo", agree: ["harm"] });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const second = joined.session;
  const hammer = id("beacon.hammer") as ObjectId;
  play(second, { kind: "pickup", objectId: hammer });
  play(second, { kind: "hit", toolId: hammer, targetId: "visitor-person-1" });
  expect(first.read().hurt).toBe("bruised");
  play(second, { kind: "hit", toolId: hammer, targetId: "visitor-person-1" });
  expect(first.read().hurt).toBe("hurt");
  expect(second.read().hurt).toBeUndefined();
  const { journal } = first.snapshot();
  expect(journal.slice(0, 2)).toEqual([
    expect.objectContaining({ kind: "started", agreed: ["harm"] }),
    expect.objectContaining({ kind: "joined", agreed: ["harm"] }),
  ]);
  expect(game.replay(journal)).toEqual(first.snapshot());
});

const KEEPER = {
  id: "beacon.master",
  placeId: "beacon.hall",
  persona: "The lighthouse keeper.",
  speech: "Plain.",
  unavailable: "The Keeper only nods.",
};

it("weighs a mend into the pieces, loads any mass, keeps seals, secrets and contents, bars what a chest holds and spares characters", async () => {
  const { world: game, issuer } = await world({ characters: [KEEPER] }, [
    { ...fact("beacon.chair", "condition", "cracked"), secret: true },
    { ...fact("beacon.desk", "condition", "cracked"), status: "sealed" },
    { subject: "beacon.axe-01", fact: "material" } as PlainFactRecord,
    fact("beacon.master", "mass", 70000),
    fact("beacon.master", "material", "bone"),
  ]);
  const session = game.start(issuer);
  const [hammer, chest, glass, chair, desk, axe] = [
    "beacon.hammer",
    "beacon.chest",
    "beacon.glass",
    "beacon.chair",
    "beacon.desk",
    "beacon.axe-01",
  ].map(id);
  play(session, { kind: "pickup", objectId: hammer! });

  // A character is a body, never a thing: no blow breaks it into pieces.
  const keeper = session.act({
    kind: "hit",
    toolId: hammer!,
    targetId: "beacon.master",
  });
  expect(keeper.refusal?.code).toBe("no-harm");
  expect(here(session.read())).toContain("beacon.master");

  // A load is its mass, though nothing says what the axe is made of: 21 kg strains the chest.
  play(session, { kind: "pickup", objectId: axe! });
  const loaded = play(session, {
    kind: "put",
    objectId: axe!,
    containerId: chest!,
  });
  expect(told(loaded, "beacon.chest", "condition")?.words).toBe("It is marked.");

  // What holds things is emptied before it is used up in a mend.
  play(session, { kind: "pickup", objectId: glass! });
  play(session, { kind: "put", objectId: glass!, containerId: chest! });
  expect(
    session.act({
      kind: "mend",
      targetId: chair!,
      materialId: chest!,
      toolId: hammer!,
    }).refusal?.code,
  ).toBe("not-empty");

  // Barred, the chest keeps the glass from every blow, claim and mend.
  play(session, { kind: "bar", objectId: chair!, targetId: chest! });
  const reaching: GameAction[] = [
    { kind: "hit", toolId: hammer!, targetId: "beacon.glass" },
    { kind: "claim", objectId: glass! },
    { kind: "mend", targetId: desk!, materialId: glass!, toolId: hammer! },
  ];
  for (const action of reaching) expect(session.act(action).refusal?.code).toBe("barred");

  // The author sealed the desk's condition: no mend changes it.
  expect(
    session.act({
      kind: "mend",
      targetId: desk!,
      materialId: chair!,
      toolId: hammer!,
    }).refusal?.code,
  ).toBe("sealed");

  // The 30 kg desk mends the 6 kg chair; lifted, it tells its secret condition as it is now.
  play(session, {
    kind: "mend",
    targetId: chair!,
    materialId: desk!,
    toolId: hammer!,
  });
  const lifted = play(session, { kind: "pickup", objectId: chair! });
  expect(told(lifted, "beacon.chair", "condition")?.words).toBe("It is mended.");
  const fell = play(session, { kind: "drop", objectId: chair! });
  // Its condition stays secret until it is lifted again.
  expect(told(fell, "beacon.chair", "condition")).toBeUndefined();

  // At 36 kg the fall marks it, and a blow breaks it. Its pieces share the 36 kg: two 14.4 kg
  // boards and 7.2 kg of splinters.
  const broke = play(session, {
    kind: "hit",
    toolId: hammer!,
    targetId: "beacon.chair",
  });
  expect(
    ["beacon.chair.piece-1", "beacon.chair.piece-2", "beacon.chair.heap"].map(
      (piece) => told(broke, piece, "mass")?.words,
    ),
  ).toEqual(["It is heavy.", "It is heavy.", "It is heavy."]);
  expect(game.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("weighs what a visitor carries as it is now: a mended thing's pieces load by their live mass", async () => {
  const { world: game, issuer } = await world(
    {},
    [fact("beacon.chair", "condition", "cracked")],
    undefined,
    true,
  );
  const session = game.start(issuer);
  const [hammer, chair, desk] = ["beacon.hammer", "beacon.chair", "beacon.desk"].map(id);
  play(session, { kind: "pickup", objectId: hammer! });
  // The 30 kg desk mends the 6 kg chair to 36 kg; broken, each board weighs 14.4 kg, not 2.4 kg.
  play(session, {
    kind: "mend",
    targetId: chair!,
    materialId: desk!,
    toolId: hammer!,
  });
  let answer = session.read();
  for (let blow = 0; blow < 4 && here(answer).includes("beacon.chair"); blow += 1)
    answer = play(session, {
      kind: "hit",
      toolId: hammer!,
      targetId: "beacon.chair",
    });
  expect(here(answer)).toContain("beacon.chair.piece-1");
  play(session, { kind: "drop", objectId: hammer! });
  const lifted = play(session, {
    kind: "pickup",
    objectId: id("beacon.chair.piece-1"),
  });
  expect(lifted.load?.band).toBe("heavy");
  expect(game.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("lets go of a held thing that a mend made heavier by its weight now", async () => {
  const { world: game, issuer } = await world(
    { visitors: { maximum: 2 } },
    [
      fact("beacon.axe-01", "mass", 12000),
      fact("beacon.chair", "condition", "cracked"),
      fact("beacon.chair", "size", "hand"),
      fact("beacon.desk", "mass", 12000),
    ],
    undefined,
    true,
  );
  const ada = game.start(issuer, { name: "Ada" });
  const joined = game.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const [axe, chair, desk, hammer] = [
    "beacon.axe-01",
    "beacon.chair",
    "beacon.desk",
    "beacon.hammer",
  ].map(id);
  // Ada hands Bo the 6 kg chair to hold and takes up the 12 kg axe.
  play(ada, { kind: "pickup", objectId: chair! });
  play(ada, { kind: "hold", objectId: chair!, personId: "visitor-person-2" });
  play(bo, {
    kind: "accept",
    personId: "visitor-person-1",
    help: "hold",
    objectId: chair!,
  });
  play(ada, { kind: "pickup", objectId: axe! });
  // Bo mends it with the 12 kg desk: 18 kg now, and with the axe too much for Ada.
  play(bo, { kind: "pickup", objectId: hammer! });
  play(bo, {
    kind: "mend",
    targetId: chair!,
    materialId: desk!,
    toolId: hammer!,
  });
  play(bo, { kind: "let-go" });
  expect(ada.read().inventory.map(({ id }) => id)).toEqual([axe]);
  expect(ada.read().load?.band).not.toBe("too-much");
  expect(here(bo.read())).toContain("beacon.chair");
});

it("guards a pack's own strikes, keeps a claim through a break and back, and puts a thing back only where there is room", async () => {
  const { world: game, issuer } = await world({ visitors: { maximum: 3 } });
  const ada = game.start(issuer, { name: "Ada" });
  const [bo, cy] = ["Bo", "Cy"].map((name) => {
    const joined = game.join(issuer, ada, { name });
    if (!joined.ok) throw new Error(joined.refusal.reason);
    return joined.session;
  });
  const [hammer, chest, glass, chair] = [
    "beacon.hammer",
    "beacon.chest",
    "beacon.glass",
    "beacon.chair",
  ].map(id);
  const strike = {
    kind: "use",
    toolId: hammer!,
    targetId: glass!,
    use: "strike",
  } as const;

  // A pack's own strike on a thing another claimed needs their yes, like a blow.
  play(ada, { kind: "claim", objectId: glass! });
  play(bo!, { kind: "pickup", objectId: hammer! });
  expect(bo!.act(strike).refusal?.code).toBe("not-yours");

  // Bo claims the chair and lets Cy break it, then steps away; Bo still reads its whole record.
  play(bo!, { kind: "claim", objectId: chair! });
  play(bo!, { kind: "allow", objectId: chair!, personId: "visitor-person-3" });
  play(bo!, { kind: "drop", objectId: hammer! });
  play(cy!, { kind: "pickup", objectId: hammer! });
  play(bo!, { kind: "move", exit: "north" });
  play(cy!, { kind: "hit", toolId: hammer!, targetId: "beacon.chair" });
  play(cy!, { kind: "hit", toolId: hammer!, targetId: "beacon.chair" });
  expect(bo!.thingHistory!("beacon.chair").changes.map(({ to }) => to)).toEqual([
    "cracked",
    "broken",
  ]);

  // The chair's three pieces and the glass fill the chest's four places; Cy breaks the glass
  // there, and the hammer takes its place.
  for (const piece of ["beacon.chair.piece-1", "beacon.chair.piece-2", "beacon.chair.heap"]) {
    play(cy!, { kind: "pickup", objectId: id(piece) });
    play(cy!, { kind: "put", objectId: id(piece), containerId: chest! });
  }
  play(ada, { kind: "pickup", objectId: glass! });
  play(ada, { kind: "put", objectId: glass!, containerId: chest! });
  play(ada, { kind: "allow", objectId: glass!, personId: "visitor-person-3" });
  play(cy!, { kind: "hit", toolId: hammer!, targetId: "beacon.glass" });
  play(cy!, { kind: "put", objectId: hammer!, containerId: chest! });

  // Put back, the glass finds the chest full and lies loose.
  play(ada, { kind: "restore", objectId: "beacon.glass" });
  const inside = (snapshot: GameSnapshot) =>
    snapshot.state.entities.filter((entity) => entity.containment?.containerId === chest);
  expect(inside(ordinarySnapshot(ada.snapshot())).map(({ objectId }) => objectId)).not.toContain(
    glass,
  );
  expect(inside(ordinarySnapshot(ada.snapshot()))).toHaveLength(4);

  // Put back, the chair is Bo's again: Ada, whom Bo never allowed, may not damage it.
  play(ada, { kind: "restore", objectId: "beacon.chair" });
  play(ada, { kind: "pickup", objectId: hammer! });
  expect(ada.act({ kind: "hit", toolId: hammer!, targetId: "beacon.chair" }).refusal?.code).toBe(
    "not-yours",
  );

  // Ada's own strike breaks her glass: it is on record, and she puts it back.
  play(ada, strike);
  play(ada, { kind: "restore", objectId: "beacon.glass" });
  expect(
    ada.thingHistory!("beacon.glass")
      .changes.map(({ act, how, to }) => `${act} ${how} ${to}`)
      .slice(-2),
  ).toEqual(["use blow broken", "restore restore whole"]);
  expect(game.replay(ada.snapshot().journal)).toEqual(ada.snapshot());
});

it("tells a visitor of a change only on a thing they can name", async () => {
  const { world: game, issuer } = await world({ visitors: { maximum: 2 } }, [], (entity) =>
    entity.id === "beacon.chair" ? { ...entity, discoverBy: "touch" } : entity,
  );
  const ada = game.start(issuer, { name: "Ada" });
  const joined = game.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const hammer = id("beacon.hammer");
  const found = play(ada, { kind: "touch" }).found?.[0]?.id;
  play(ada, { kind: "pickup", objectId: hammer });
  play(ada, { kind: "hit", toolId: hammer, targetId: found! });
  expect(JSON.stringify(bo.perceptions())).toContain("Something cracked.");
  expect(bo.thingHistory!().changes).toEqual([]);
  expect(bo.thingHistory!("beacon.chair").changes).toEqual([]);
  expect(ada.thingHistory!("beacon.chair").changes.map(({ to }) => to)).toEqual(["cracked"]);
  // Finding the chair by touch afterwards tells Bo what it shows now, never the crack Bo heard.
  expect(play(bo, { kind: "touch" }).found).toHaveLength(1);
  const later = bo.thingHistory!("beacon.chair");
  expect(later.changes).toEqual([]);
  expect(later.shows).toBe("It is cracked.");
  expect(bo.thingHistory!().changes).toEqual([]);
});

it("tells a visitor who saw a named thing crack of the change, with both conditions", async () => {
  const { world: game, issuer } = await world({ visitors: { maximum: 2 } });
  const ada = game.start(issuer, { name: "Ada" });
  const joined = game.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const hammer = id("beacon.hammer");
  play(ada, { kind: "pickup", objectId: hammer });
  play(ada, { kind: "hit", toolId: hammer, targetId: "beacon.chair" });
  expect(JSON.stringify(bo.perceptions())).toContain("Chair cracked.");
  expect(bo.thingHistory!("beacon.chair").changes).toEqual([
    expect.objectContaining({
      thing: "beacon.chair",
      from: "whole",
      to: "cracked",
    }),
  ]);
});

it("breaks a claimed thing by a pack's own strike only with the claimer's yes, into pieces she can put back", async () => {
  const { world: game, issuer } = await world(
    { visitors: { maximum: 2 } },
    [fact("beacon.desk", "condition", "marked")],
    undefined,
    false,
    (entity) =>
      entity.objectId === "beacon.desk" ? { ...entity, useCondition: { mark: 1 } } : entity,
  );
  const ada = game.start(issuer, { name: "Ada" });
  const joined = game.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const [hammer, glass, desk] = ["beacon.hammer", "beacon.glass", "beacon.desk"].map(id);
  play(ada, { kind: "claim", objectId: glass! });
  play(ada, { kind: "claim", objectId: desk! });
  play(bo, { kind: "pickup", objectId: hammer! });

  // Bo's strike on Ada's glass is refused; with her yes it leaves pieces whose masses add up.
  const strike = {
    kind: "use",
    toolId: hammer!,
    targetId: glass!,
    use: "strike",
  } as const;
  expect(bo.act(strike).refusal?.code).toBe("not-yours");
  play(ada, { kind: "allow", objectId: glass!, personId: "visitor-person-2" });
  const struck = play(bo, strike);
  const { records } = derivePieces(
    [{ id: "beacon.glass", name: "Glass" }],
    [fact("beacon.glass", "mass", 200), fact("beacon.glass", "material", "glass")],
  );
  // The glass's own pieces, not the pieces each of them would break into in turn.
  const pieces = records.filter(
    ({ subject, fact }) => fact === "mass" && /^beacon\.glass\.[^.]+$/.test(subject),
  );
  expect(here(struck)).not.toContain("beacon.glass");
  expect(here(struck)).toEqual(expect.arrayContaining(pieces.map(({ subject }) => subject)));
  expect(pieces.reduce((sum, { value }) => sum + (value as number), 0)).toBe(200);
  const broke = ada.thingHistory!("beacon.glass").changes.at(-1);
  expect(broke).toEqual(
    expect.objectContaining({
      act: "use",
      how: "blow",
      to: "broken",
      by: "visitor-person-2",
    }),
  );
  expect(broke?.pieces).toEqual(pieces.map(({ subject }) => subject));
  play(ada, { kind: "restore", objectId: "beacon.glass" });
  expect(here(ada.read())).toContain("beacon.glass");
  expect(here(ada.read())).not.toContain(pieces[0]!.subject);

  // A stronger mark on Ada's marked desk is damage: refused without her yes, recorded with it.
  const mark = {
    kind: "use",
    toolId: hammer!,
    targetId: desk!,
    use: "strike",
  } as const;
  expect(bo.act(mark).refusal?.code).toBe("not-yours");
  play(ada, { kind: "allow", objectId: desk!, personId: "visitor-person-2" });
  play(bo, mark);
  expect(ada.thingHistory!("beacon.desk").changes).toEqual([
    expect.objectContaining({
      act: "use",
      how: "blow",
      from: "marked",
      to: "marked",
    }),
  ]);
  expect(game.replay(ada.snapshot().journal)).toEqual(ada.snapshot());
});

it("refuses a pack's own strike on a thing whose condition the author sealed, changing nothing", async () => {
  const { world: game, issuer } = await world({}, [
    { ...fact("beacon.glass", "condition", "whole"), status: "sealed" },
  ]);
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, glass] = ["beacon.hammer", "beacon.glass"].map(id);
  play(ada, { kind: "pickup", objectId: hammer! });
  const before = ada.snapshot();
  const struck = ada.act({
    kind: "use",
    toolId: hammer!,
    targetId: glass!,
    use: "strike",
  });
  expect(struck.refusal?.code).toBe("sealed");
  expect(ada.snapshot()).toEqual(before);
  expect(here(ada.read())).toContain("beacon.glass");
  expect(ada.thingHistory!("beacon.glass").changes).toEqual([]);
});

it("keeps a pack's mark on the condition that mending and blows read", async () => {
  const { world: game, issuer } = await world({}, [fact("beacon.desk", "condition", "whole")]);
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, desk, chair] = ["beacon.hammer", "beacon.desk", "beacon.chair"].map(id);
  play(ada, { kind: "pickup", objectId: hammer! });
  const marked = play(ada, {
    kind: "use",
    toolId: hammer!,
    targetId: desk!,
    use: "strike",
  });
  expect(told(marked, "beacon.desk", "condition")?.words).toBe("It is marked.");
  const mended = play(ada, {
    kind: "mend",
    targetId: desk!,
    materialId: chair!,
    toolId: hammer!,
  });
  expect(told(mended, "beacon.desk", "condition")?.words).toBe("It is mended.");
  expect(ada.thingHistory!("beacon.desk").changes.map(({ from, to }) => `${from} ${to}`)).toEqual([
    "whole marked",
    "marked whole",
  ]);
  expect(game.replay(ada.snapshot().journal)).toEqual(ada.snapshot());
});

it("puts a broken thing back into what held it only where it still bears the weight", async () => {
  const { world: game, issuer } = await world(
    {},
    [fact("beacon.chest", "bears", 3000)],
    undefined,
    true,
  );
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, chest, glass] = ["beacon.hammer", "beacon.chest", "beacon.glass"].map(id);
  play(ada, { kind: "pickup", objectId: glass! });
  play(ada, { kind: "put", objectId: glass!, containerId: chest! });
  play(ada, { kind: "pickup", objectId: hammer! });
  const present = (thing: string) =>
    ordinarySnapshot(ada.snapshot()).state.entities.some(({ objectId }) => objectId === thing);
  for (let blow = 0; blow < 4 && present("beacon.glass"); blow += 1)
    play(ada, { kind: "hit", toolId: hammer!, targetId: "beacon.glass" });
  expect(present("beacon.glass")).toBe(false);
  play(ada, { kind: "put", objectId: hammer!, containerId: chest! });
  play(ada, { kind: "restore", objectId: "beacon.glass" });
  const inside = ordinarySnapshot(ada.snapshot())
    .state.entities.filter((entity) => entity.containment?.containerId === chest)
    .map(({ objectId }) => objectId);
  expect(inside).toEqual([hammer]);
  expect(here(ada.read())).toContain("beacon.glass");
});

it("refuses a mend that would make a held or contained thing too heavy", async () => {
  const { world: game, issuer } = await world(
    {},
    [
      fact("beacon.chair", "condition", "cracked"),
      fact("beacon.chair", "size", "hand"),
      fact("beacon.chest", "bears", 6000),
    ],
    undefined,
    true,
  );
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, chest, chair, desk] = [
    "beacon.hammer",
    "beacon.chest",
    "beacon.chair",
    "beacon.desk",
  ].map(id);
  const mend = {
    kind: "mend",
    targetId: chair!,
    materialId: desk!,
    toolId: hammer!,
  } as const;
  play(ada, { kind: "pickup", objectId: hammer! });
  play(ada, { kind: "pickup", objectId: chair! });
  expect(ada.act(mend).refusal?.code).toBe("too-much");
  play(ada, { kind: "put", objectId: chair!, containerId: chest! });
  expect(ada.act(mend).refusal?.code).toBe("does-not-fit");
  expect(here(ada.read())).toContain("beacon.desk");
  expect(ada.thingHistory!("beacon.chair").changes).toEqual([]);
});

it("keeps no grouped thing's own id in what a visitor saw", async () => {
  const { world: game, issuer } = await world(
    { visitors: { maximum: 2 } },
    [],
    (entity) => (entity.id === "beacon.glass" ? { ...entity, group: "baubles" } : entity),
    false,
    (entity) =>
      entity.objectId === "beacon.glass"
        ? {
            ...entity,
            containment: {
              ...(entity.containment ?? {
                kind: "object" as const,
                capacity: 1,
              }),
              containerId: id("beacon.chest"),
            },
          }
        : entity,
  );
  const ada = game.start(issuer, { name: "Ada" });
  const joined = game.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const hammer = id("beacon.hammer");
  play(ada, { kind: "pickup", objectId: hammer });
  let answer = ada.read();
  for (let blow = 0; blow < 4 && here(answer).includes("beacon.chest"); blow += 1)
    answer = play(ada, {
      kind: "hit",
      toolId: hammer,
      targetId: "beacon.chest",
    });
  expect(here(answer)).not.toContain("beacon.chest");
  // Bo saw the chest break and names it, but cannot tell which bauble spilled.
  const broke = bo.thingHistory!("beacon.chest").changes.at(-1);
  expect(broke).toEqual(expect.objectContaining({ to: "broken" }));
  expect(broke?.spilled ?? []).not.toContain("beacon.glass");
  expect(ada.thingHistory!("beacon.chest").changes.at(-1)?.spilled).toContain("beacon.glass");
});

it("names no grouped thing seen cracking in the light", () => {
  const policy = {
    spaces: [{ id: "hall", exits: [] }],
    entities: [
      { id: "coin-1", name: "Coin", description: "A coin.", group: "coins" },
      { id: "coin-2", name: "Coin", description: "A coin.", group: "coins" },
      { id: "hammer", name: "Hammer", description: "A hammer." },
    ],
  } as unknown as Parameters<typeof witnessNamed>[0];
  const world = {
    state: { entities: [] } as unknown as WorldState,
    senses: { discoveries: [] } as unknown as Parameters<typeof witnessNamed>[2]["after"]["senses"],
  };
  const space = decodeOpaqueId("hall", "SpaceId");
  const seen = witnessNamed(
    policy,
    {
      personaId: decodeOpaqueId("bo", "WorldPersonaId"),
      spaceId: space,
      id: "bo",
    },
    {
      person: { id: "ada", name: "Ada", kind: "visitor" },
      from: space,
      to: space,
      deed: { kind: "hit", toolId: "hammer", targetId: "coin-1" },
      changed: [{ objectId: "coin-1", step: "cracked" }],
      before: world,
      after: world,
    },
  );
  expect(JSON.stringify(seen.map(({ perception }) => perception))).toContain("coins");
  expect(seen.flatMap(({ named }) => named ?? [])).toEqual(["hammer"]);
});

it("tells fastening deeds through the named feed: a forced way names no thing, a brace its thing", () => {
  const policy = {
    spaces: [{ id: "hall", exits: [] }],
    entities: [{ id: "chair", name: "Chair", description: "A chair." }],
  } as unknown as Parameters<typeof witnessNamed>[0];
  const world = {
    state: { entities: [] } as unknown as WorldState,
    senses: { discoveries: [] } as unknown as Parameters<typeof witnessNamed>[2]["after"]["senses"],
  };
  const space = decodeOpaqueId("hall", "SpaceId");
  const seen = (deed: Parameters<typeof witnessNamed>[2]["deed"]) =>
    witnessNamed(
      policy,
      {
        personaId: decodeOpaqueId("bo", "WorldPersonaId"),
        spaceId: space,
        id: "bo",
      },
      {
        person: { id: "ada", name: "Ada", kind: "visitor" },
        from: space,
        to: space,
        deed,
        before: world,
        after: world,
      },
    );
  const forced = seen({ kind: "force", subject: "the way north" });
  expect(forced.map(({ perception }) => perception)).toEqual([
    expect.objectContaining({
      kind: "act",
      text: "Ada forced the way north open.",
    }),
  ]);
  expect(forced.flatMap(({ named }) => named ?? [])).toEqual([]);
  const braced = seen({ kind: "brace", objectId: "chair", exit: "north" });
  expect(braced.map(({ perception }) => perception)).toEqual([
    expect.objectContaining({
      kind: "act",
      text: "Ada set the Chair against the way north.",
    }),
  ]);
  expect(braced.flatMap(({ named }) => named ?? [])).toEqual(["chair"]);
});

it("repairs a pack's mark when mending, so the next strike marks it again", async () => {
  const { world: game, issuer } = await world({}, [fact("beacon.desk", "condition", "whole")]);
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, desk, chair] = ["beacon.hammer", "beacon.desk", "beacon.chair"].map(id);
  const strike = {
    kind: "use",
    toolId: hammer!,
    targetId: desk!,
    use: "strike",
  } as const;
  play(ada, { kind: "pickup", objectId: hammer! });
  play(ada, strike);
  play(ada, {
    kind: "mend",
    targetId: desk!,
    materialId: chair!,
    toolId: hammer!,
  });
  const desk_ = ordinarySnapshot(ada.snapshot()).state.entities.find(
    ({ objectId }) => objectId === desk,
  );
  expect(desk_?.useCondition?.mark).toBeUndefined();
  expect(desk_?.useCondition?.damageEventId).toBeUndefined();
  const again = play(ada, strike);
  expect(told(again, "beacon.desk", "condition")?.words).not.toBe("It is mended.");
  expect(ada.thingHistory!("beacon.desk").changes.map(({ from, to }) => `${from} ${to}`)).toEqual([
    "whole marked",
    "marked whole",
    "whole marked",
  ]);
  expect(game.replay(ada.snapshot().journal)).toEqual(ada.snapshot());
});

it("never names an undiscovered holder when refusing a mend", async () => {
  const { world: game, issuer } = await world(
    {},
    [
      fact("beacon.chair", "condition", "cracked"),
      fact("beacon.chair", "size", "hand"),
      fact("beacon.chest", "bears", 6000),
    ],
    (entity) => (entity.id === "beacon.chest" ? { ...entity, discoverBy: "touch" } : entity),
    true,
    (entity) =>
      entity.objectId === "beacon.chair"
        ? {
            ...entity,
            containment: {
              ...(entity.containment ?? {
                kind: "object" as const,
                capacity: 1,
              }),
              containerId: id("beacon.chest"),
            },
          }
        : entity,
  );
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, chair, desk] = ["beacon.hammer", "beacon.chair", "beacon.desk"].map(id);
  play(ada, { kind: "pickup", objectId: hammer! });
  const mended = ada.act({
    kind: "mend",
    targetId: chair!,
    materialId: desk!,
    toolId: hammer!,
  });
  expect(mended.refusal?.code).toBe("does-not-fit");
  expect(mended.refusal?.reason.toLowerCase()).not.toContain("chest");
});

it("restores a broken thing loose when anything around what held it is carried", async () => {
  const inside = (entity: WorldEntity, containerId?: string) => ({
    ...entity,
    containment: {
      kind: "object" as const,
      capacity: 2,
      ...(containerId && { containerId: id(containerId) }),
    },
  });
  // The glass lies in the axe's box, and the box in the chair, both open.
  const { world: game, issuer } = await world(
    {},
    [
      fact("beacon.axe-01", "mass", 1000),
      fact("beacon.axe-01", "bears", 100000),
      fact("beacon.chair", "bears", 100000),
      fact("beacon.chair", "size", "hand"),
    ],
    undefined,
    true,
    (entity) =>
      entity.objectId === "beacon.glass"
        ? inside(entity, "beacon.axe-01")
        : entity.objectId === "beacon.axe-01"
          ? inside(entity, "beacon.chair")
          : entity.objectId === "beacon.chair"
            ? inside(entity)
            : entity,
    ["beacon.chair-kind", "beacon.axe-01-kind"],
  );
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, chair, glass] = ["beacon.hammer", "beacon.chair", "beacon.glass"].map(id);
  play(ada, { kind: "pickup", objectId: hammer! });
  const present = (thing: string) =>
    ordinarySnapshot(ada.snapshot()).state.entities.some(({ objectId }) => objectId === thing);
  for (let blow = 0; blow < 4 && present("beacon.glass"); blow += 1)
    play(ada, { kind: "hit", toolId: hammer!, targetId: "beacon.glass" });
  expect(present("beacon.glass")).toBe(false);
  // Ada carries the chair, and the box in it; put back, the glass lies loose.
  play(ada, { kind: "pickup", objectId: chair! });
  play(ada, { kind: "restore", objectId: "beacon.glass" });
  const restored = ordinarySnapshot(ada.snapshot()).state.entities.find(
    ({ objectId }) => objectId === glass,
  );
  expect(restored).toBeDefined();
  expect(restored?.containment?.containerId).toBeUndefined();
});

it("braces a door with a piece by the mass it has now, not the pack's", async () => {
  const door = {
    id: "beacon.blue-door",
    kind: "lock",
    on: { spaceId: "beacon.hall", exit: "north" },
    keyId: "beacon.hammer",
    withstands: 60,
    fastened: false,
  };
  const { world: game, issuer } = await world({ visitors: { maximum: 2 }, fastenings: [door] }, [
    fact("beacon.chair", "condition", "cracked"),
    fact("beacon.desk", "mass", 140000),
  ]);
  const ada = game.start(issuer, { name: "Ada" });
  const joined = game.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const [hammer, chair, desk] = ["beacon.hammer", "beacon.chair", "beacon.desk"].map(id);
  play(ada, { kind: "pickup", objectId: hammer! });
  // The 140 kg desk mends the 6 kg chair; broken, each board weighs 58.4 kg, not 2.4 kg.
  play(ada, {
    kind: "mend",
    targetId: chair!,
    materialId: desk!,
    toolId: hammer!,
  });
  let answer = ada.read();
  for (let blow = 0; blow < 4 && here(answer).includes("beacon.chair"); blow += 1)
    answer = play(ada, {
      kind: "hit",
      toolId: hammer!,
      targetId: "beacon.chair",
    });
  const board = id("beacon.chair.piece-1");
  play(bo, { kind: "move", exit: "north" });
  play(ada, { kind: "pickup", objectId: board });
  play(ada, { kind: "brace", objectId: board, exit: "north" });
  // 58.4 kg on firm ground holds 46.7 kgf: an ordinary push of 40 does not move it.
  expect(bo.act({ kind: "force", target: "south" }).refusal?.code).toBe("fastened");
});

it("loosens a tie whose end breaks, and mends with nothing tied to another thing", async () => {
  const chain = {
    id: "beacon.chair-chain",
    kind: "chain",
    on: { entityId: "beacon.chair" },
    to: "beacon.axe-01",
    keyId: "beacon.glass",
    withstands: 50,
  };
  const { world: game, issuer } = await world({ fastenings: [chain] });
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, chair, desk, axe] = [
    "beacon.hammer",
    "beacon.chair",
    "beacon.desk",
    "beacon.axe-01",
  ].map(id);
  play(ada, { kind: "pickup", objectId: hammer! });
  // The chair chained to the axe is not used up in a mend: the chain would hold nothing.
  expect(
    ada.act({
      kind: "mend",
      targetId: desk!,
      materialId: chair!,
      toolId: hammer!,
    }).refusal?.code,
  ).toBe("fastened");
  expect(ada.act({ kind: "pickup", objectId: axe! }).refusal?.code).toBe("fastened");
  // Broken into pieces, the chair holds the axe no more.
  let answer = ada.read();
  for (let blow = 0; blow < 4 && here(answer).includes("beacon.chair"); blow += 1)
    answer = play(ada, {
      kind: "hit",
      toolId: hammer!,
      targetId: "beacon.chair",
    });
  expect(here(answer)).not.toContain("beacon.chair");
  play(ada, { kind: "pickup", objectId: axe! });
  expect(game.replay(ada.snapshot().journal)).toEqual(ada.snapshot());
});

it("tells of a bar only to a visitor beside it", async () => {
  const { world: game, issuer } = await world({ visitors: { maximum: 2 } });
  const ada = game.start(issuer, { name: "Ada" });
  const joined = game.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const [hammer, chest, glass, chair] = [
    "beacon.hammer",
    "beacon.chest",
    "beacon.glass",
    "beacon.chair",
  ].map(id);
  play(ada, { kind: "pickup", objectId: hammer! });
  play(ada, { kind: "put", objectId: hammer!, containerId: chest! });
  play(bo, { kind: "pickup", objectId: glass! });
  play(bo, { kind: "move", exit: "north" });
  play(ada, { kind: "bar", objectId: chair!, targetId: chest! });
  // Away in the gallery, Bo learns nothing of the bar in the hall.
  for (const action of [
    { kind: "put", objectId: glass!, containerId: chest! },
    { kind: "pickup", objectId: hammer! },
  ] as const) {
    const refusal = bo.act(action).refusal;
    expect(refusal?.code, action.kind).not.toBe("barred");
    expect(refusal?.reason, action.kind).not.toMatch(/barred/);
  }
});

it("keeps what lies in an open box inside a barred chest", async () => {
  const inside = (entity: WorldEntity, containerId?: string) => ({
    ...entity,
    containment: {
      kind: "object" as const,
      capacity: 2,
      ...(containerId && { containerId: id(containerId) }),
    },
  });
  // The hammer lies in the axe's open box, and the box in the chest.
  const { world: game, issuer } = await world(
    {},
    [],
    undefined,
    false,
    (entity) =>
      entity.objectId === "beacon.hammer"
        ? inside(entity, "beacon.axe-01")
        : entity.objectId === "beacon.axe-01"
          ? inside(entity, "beacon.chest")
          : entity,
    ["beacon.axe-01-kind"],
  );
  const ada = game.start(issuer, { name: "Ada" });
  const [hammer, chest, chair, axe, glass] = [
    "beacon.hammer",
    "beacon.chest",
    "beacon.chair",
    "beacon.axe-01",
    "beacon.glass",
  ].map(id);
  play(ada, { kind: "bar", objectId: chair!, targetId: chest! });
  expect(ada.act({ kind: "pickup", objectId: axe! }).refusal?.code).toBe("barred");
  expect(ada.act({ kind: "pickup", objectId: hammer! }).refusal?.code).toBe("barred");
  play(ada, { kind: "pickup", objectId: glass! });
  expect(ada.act({ kind: "put", objectId: glass!, containerId: axe! }).refusal?.code).toBe(
    "barred",
  );
});
