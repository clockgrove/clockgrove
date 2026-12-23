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
  type PlayableGameSession,
  seedGenesis,
} from "../src/index.js";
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

async function world(game: Record<string, unknown>) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    game,
    mobility: {
      ...policy.mobility!,
      archetypes: [
        ...policy.mobility!.archetypes,
        { id: "beacon.glass-kind", mobility: "world" as const },
      ],
    },
  }));
  source.manifest.facts = FACTS;
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const definition = {
    state: seeded.value.bundle.state,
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
  const broke = play(session, { kind: "hit", toolId: hammer, targetId: "beacon.chair" });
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
    session.act({ kind: "put", objectId: glass, containerId: id("beacon.chest") }).refusal,
  ).toEqual({ code: "barred", reason: "The Chest is barred by the board." });
  play(session, { kind: "pickup", objectId: board });
  play(session, { kind: "put", objectId: glass, containerId: id("beacon.chest") });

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
  const grain = play(session, { kind: "hit", toolId: hammer, targetId: "beacon.axe-01" });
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
  const worn = play(session, { kind: "hit", toolId: lath, targetId: "beacon.desk" });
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
    expect.objectContaining({ id: "sand.heap", name: "heap", mass: 700, heap: true }),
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
    owner.act({ kind: "allow", objectId: id(chair), personId: "visitor-person-2" }).refusal,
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
  const { world: game, issuer } = await world({ visitors: { maximum: 2 }, harm: true });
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
