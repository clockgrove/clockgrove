import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createPrivateGameWorld, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { ordinarySnapshot } from "../src/private-game.js";
import { actions, shortestWalkthrough } from "../src/walkthrough.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const uses: Record<string, object> = {
  "beacon.hammer": { toolUses: ["strike", "open", "consume"] },
  "beacon.desk": { targetUses: ["strike", "open"], visitorUses: ["strike", "open"] },
  "beacon.glass": { targetUses: ["strike", "consume"], visitorUses: ["strike", "consume"] },
};
const locks = {
  id: "simple-locks",
  name: "picking a simple lock",
  opens: [{ use: "open", targetId: "beacon.desk" }],
  readIn: ["beacon.chest"],
};
const glass = {
  id: "glass-cutting",
  name: "breaking glass cleanly",
  opens: [{ use: "strike", targetId: "beacon.glass" }],
  workedOutBy: { kind: "use", use: "strike", targetId: "beacon.desk" },
};
const pilot = (knows?: object[]) => ({
  id: "beacon.pilot",
  placeId: "beacon.gallery",
  persona: "The harbour pilot.",
  speech: "Short.",
  unavailable: "The Pilot nods.",
  ...(knows && { knows }),
});

/** The lighthouse, its desk locked by a lock know-how opens, under `game` rules. */
async function lighthouse(game: object) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) => ({ ...entity, ...uses[entity.id] })),
    game,
  }));
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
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
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
  };
  return { issuer, definition, world: createPrivateGameWorld(definition, issuer) };
}

const id = (value: string) => decodeOpaqueId(value, "ObjectId");
const hammer = { kind: "pickup", objectId: id("beacon.hammer") } as const;
const tool = { kind: "use", toolId: id("beacon.hammer") } as const;
const pick = { ...tool, targetId: id("beacon.desk"), use: "open" } as const;
const strike = { ...tool, targetId: id("beacon.desk"), use: "strike" } as const;
const readChest = { kind: "read", objectId: id("beacon.chest") } as const;
const north = { kind: "move", exit: "north" } as const;
const lockRecord = (cause: object) => ({
  id: "simple-locks",
  name: "picking a simple lock",
  cause,
});
const glassRecord = (cause: object) => ({
  id: "glass-cutting",
  name: "breaking glass cleanly",
  cause,
});
const workedOut = {
  kind: "worked-out",
  by: { kind: "use", use: "strike", targetId: "beacon.desk" },
};

it("holds know-how as a named fact with its cause, which opens a lock, and never counts it up", async () => {
  const { issuer, world } = await lighthouse({
    knowHow: [locks, glass],
    characters: [pilot([{ knowHow: "simple-locks", cause: "worked-out" }])],
  });
  const game = world.start(issuer);
  expect(game.read().knowHow).toEqual([]);
  game.act(hammer);
  expect(game.act(pick).refusal).toEqual({
    code: "know-how",
    reason: "That takes know-how you lack: picking a simple lock.",
  });
  // Worked out by doing it once; doing it again adds nothing.
  expect(game.act(strike).knowHow).toEqual([glassRecord(workedOut)]);
  expect(game.act(strike).knowHow).toEqual([glassRecord(workedOut)]);
  const read = game.act(readChest);
  expect(read.knowHow).toEqual([
    glassRecord(workedOut),
    lockRecord({ kind: "read", thing: "beacon.chest" }),
  ]);
  expect(game.act(readChest).refusal?.code).toBe("already-known");
  expect(game.act(pick)).toMatchObject({ turn: 5 });
  expect(game.read().refusal).toBeUndefined();
  expect(world.replay(game.snapshot().journal).knowHow).toEqual(read.knowHow);
  game.undo();
  game.undo();
  expect(game.read().knowHow).toEqual([glassRecord(workedOut)]);
  // Taught by a character who knows it; one who does not cannot teach.
  game.startOver();
  game.act(north);
  // Only a thing in reach is read.
  expect(game.act(readChest).refusal?.code).toBe("unknown-target");
  expect(
    game.act({ kind: "learn", knowHow: "glass-cutting", from: "beacon.pilot" }).refusal,
  ).toEqual({ code: "not-known", reason: "The Pilot does not know that." });
  expect(
    game.act({ kind: "learn", knowHow: "simple-locks", from: "beacon.pilot" }).knowHow,
  ).toEqual([lockRecord({ kind: "taught", by: "beacon.pilot" })]);
});

it("lets a visitor or a character who knows something teach another who is there", async () => {
  const { issuer, world } = await lighthouse({
    knowHow: [locks, glass],
    characters: [pilot()],
    visitors: { maximum: 2 },
  });
  const ana = world.start(issuer, { name: "Ana" });
  ana.act(readChest);
  ana.act(hammer);
  ana.act(strike);
  const joined = world.join(issuer, ana, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const toBo = { kind: "teach", knowHow: "simple-locks", to: "visitor-person-2" } as const;
  expect(
    bo.act({ kind: "teach", knowHow: "simple-locks", to: "visitor-person-1" }).refusal?.code,
  ).toBe("not-known");
  ana.act(toBo);
  expect(bo.read().knowHow).toEqual([lockRecord({ kind: "taught", by: "visitor-person-1" })]);
  expect(ana.act(toBo).refusal).toEqual({
    code: "already-known",
    reason: "They already know that.",
  });
  // A character is taught and teaches by the same rule, only where it stands.
  const toPilot = { kind: "teach", knowHow: "glass-cutting", to: "beacon.pilot" } as const;
  expect(ana.act(toPilot).refusal).toEqual({
    code: "not-present",
    reason: "The Pilot is not here.",
  });
  ana.act(north);
  bo.act(north);
  const fromPilot = { kind: "learn", knowHow: "glass-cutting", from: "beacon.pilot" } as const;
  expect(bo.act(fromPilot).refusal?.code).toBe("not-known");
  expect(ana.act(toPilot).refusal).toBeUndefined();
  expect(bo.act(fromPilot).knowHow).toEqual([
    lockRecord({ kind: "taught", by: "visitor-person-1" }),
    glassRecord({ kind: "taught", by: "beacon.pilot" }),
  ]);
});

it("tires with work, rests, warms and eats it off, and never stops walking, talking or looking", async () => {
  const { issuer, world } = await lighthouse({
    tiredness: { limit: 2, warm: ["beacon.gallery"] },
    characters: [pilot()],
  });
  const game = world.start(issuer);
  expect(game.read().tiredness).toEqual({ level: 0, limit: 2 });
  expect(game.act({ kind: "rest" }).refusal?.code).toBe("not-tired");
  game.act(hammer);
  expect(game.act(strike).tiredness).toEqual({ level: 2, limit: 2 });
  expect(game.act({ kind: "pickup", objectId: id("beacon.glass") }).refusal).toEqual({
    code: "tired",
    reason: "You are too tired for that work. Rest, warm yourself or eat first.",
  });
  const eat = { ...tool, targetId: id("beacon.glass"), use: "consume" } as const;
  expect(game.act(eat)).toMatchObject({ tiredness: { level: 1 } });
  expect(game.act({ kind: "rest" })).toMatchObject({ tiredness: { level: 0 } });
  game.act(strike);
  game.act(strike);
  expect(game.read().tiredness?.level).toBe(2);
  // Breaking, mending and blocking are work too.
  const desk = id("beacon.desk");
  for (const act of [
    { kind: "hit", toolId: id("beacon.hammer"), targetId: "beacon.desk" },
    { kind: "mend", targetId: desk, materialId: id("beacon.glass"), toolId: id("beacon.hammer") },
    { kind: "force", target: "north" },
    { kind: "brace", objectId: id("beacon.hammer"), exit: "north" },
    { kind: "bar", objectId: id("beacon.hammer"), targetId: desk },
  ] as const)
    expect(game.act(act).refusal?.code).toBe("tired");
  for (const act of [
    { kind: "touch" },
    north,
    { kind: "talk", characterId: "beacon.pilot" },
  ] as const)
    expect(game.act(act).refusal).toBeUndefined();
  expect(game.read().look.ok).toBe(true);
  // A warm place takes all of it in one rest.
  expect(game.act({ kind: "rest" })).toMatchObject({ tiredness: { level: 0 } });
});

it("finds the shortest win, reading the lock's know-how and eating off tiredness", async () => {
  const { issuer, definition, world } = await lighthouse({
    knowHow: [locks],
    tiredness: { limit: 1 },
    points: [
      { id: "mark", when: { kind: "use", use: "strike", targetId: "beacon.desk" } },
      { id: "open", when: { kind: "use", use: "open", targetId: "beacon.desk" } },
    ],
    win: { points: ["mark", "open"] },
  });
  expect(
    shortestWalkthrough(definition.policy, () => world.start(issuer, { search: true })),
  ).toEqual([strike, { ...tool, targetId: id("beacon.glass"), use: "consume" }, readChest, pick]);
});

it("takes every know-how that opens a use, and the same for a referee's mark", async () => {
  const keys = {
    id: "desk-keys",
    name: "the desk's keys",
    opens: [{ use: "open", targetId: "beacon.desk" }],
  };
  const { issuer, world } = await lighthouse({ knowHow: [locks, glass, keys] });
  const game = world.start(issuer);
  game.act(hammer);
  game.act(readChest);
  expect(game.act(pick).refusal).toEqual({
    code: "know-how",
    reason: "That takes know-how you lack: the desk's keys.",
  });
  const mark = {
    action: "crack the glass",
    toolId: id("beacon.hammer"),
    targetId: id("beacon.glass"),
  };
  expect(game.referee(mark)).toEqual({
    ok: false,
    refusal: { code: "know-how", reason: "That takes know-how you lack: breaking glass cleanly." },
  });
  expect(
    game.act({ kind: "referee", ...mark, ruling: { kind: "mark", grade: "scratch" } } as never)
      .refusal?.code,
  ).toBe("know-how");
});

it("seats whoever takes a freed seat fresh, without the departed visitor's know-how or tiredness", async () => {
  const { issuer, world } = await lighthouse({
    knowHow: [locks],
    tiredness: { limit: 1 },
    visitors: { maximum: 2 },
  });
  const play = world.sharedPlay(issuer);
  let position = play.join(play.initial("a"), "b");
  for (const action of [readChest, strike]) position = play.act(position, "a", action)!;
  expect(play.act(position, "a", readChest)).toBeUndefined();
  position = play.join(play.leave(position, "a"), "a");
  expect(play.act(position, "a", strike)).toBeDefined();
  expect(play.act(position, "a", readChest)).toBeDefined();
});

it("tries the senses that work know-how out when searching for a win", async () => {
  const { readIn: _readIn, ...unread } = locks;
  const { issuer, definition, world } = await lighthouse({
    knowHow: [{ ...unread, workedOutBy: { kind: "sensed", sense: "touch" } }],
    points: [{ id: "open", when: { kind: "use", use: "open", targetId: "beacon.desk" } }],
    win: { points: ["open"] },
  });
  expect(
    shortestWalkthrough(definition.policy, () => world.start(issuer, { search: true })),
  ).toEqual([{ kind: "touch" }, pick]);
});

it("a character teaches where its day puts it, in play and in the winnability searches alike", async () => {
  // Two turns in the gallery, then two in the hall.
  const rounds = [
    { placeId: "beacon.gallery", turns: 2 },
    { placeId: "beacon.hall", turns: 2 },
  ];
  const { issuer, definition, world } = await lighthouse({
    knowHow: [locks],
    characters: [{ ...pilot([{ knowHow: "simple-locks", cause: "worked-out" }]), rounds }],
    visitors: { maximum: 2 },
  });
  const learn = { kind: "learn", knowHow: "simple-locks", from: "beacon.pilot" } as const;
  const south = { kind: "move", exit: "south" } as const;
  const game = world.start(issuer);
  expect(game.act(learn).refusal?.code).toBe("not-present");
  game.act(north);
  game.act(south);
  expect([...actions(definition.policy, ordinarySnapshot(game.snapshot()))]).toContainEqual(learn);
  expect(game.act(learn).knowHow).toEqual([lockRecord({ kind: "taught", by: "beacon.pilot" })]);
  // The shared check keeps only its latest turn, yet the day goes on across its positions.
  const play = world.sharedPlay(issuer);
  let position = play.initial("guest-a");
  expect(play.act(position, "guest-a", learn)).toBeUndefined();
  for (const step of [north, south]) position = play.act(position, "guest-a", step)!;
  expect(play.act(position, "guest-a", learn)).toBeDefined();
});
