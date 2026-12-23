import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  characterTalkPrompt,
  createPrivateGameWorld,
  createSimulatorPackPorts,
  seedGenesis,
} from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const keeper = {
  id: "beacon.master",
  placeId: "beacon.gallery",
  persona: "The lighthouse keeper, who watches the gallery.",
  speech: "Short and gruff.",
  unavailable: "The Keeper only grunts.",
};

async function lighthouse(characters: boolean) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) =>
      entity.id === "beacon.axe-01"
        ? { ...entity, description: "A sharp axe. PLANTED-FACT-7Q" }
        : entity,
    ),
    game: {
      points: [
        { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } },
        { id: "lens", when: { kind: "moved", spaceId: "beacon.tower" } },
      ],
      win: { points: ["charts", "lens"] },
      ...(characters && { characters: [keeper] }),
    },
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
  } as const;
  return { issuer, world: createPrivateGameWorld(definition, issuer) };
}

const north = { kind: "move", exit: "north" } as const;
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const axe = decodeOpaqueId("beacon.axe-01", "ObjectId");
const talk = { kind: "talk", characterId: "beacon.master" } as const;
const person = { id: "beacon.master", name: "Keeper", kind: "inhabitant" };

it("places a pack's character in its place and refuses talk to one the pack lacks", async () => {
  const plain = await lighthouse(false);
  const bare = plain.world.start(plain.issuer);
  expect(bare.read().people).toEqual([]);
  expect(bare.act(talk)).toMatchObject({ turn: 0, refusal: { code: "unknown-character" } });
  const { issuer, world } = await lighthouse(true);
  const game = world.start(issuer);
  expect(game.read().people).toEqual([]);
  expect(game.characterTalk({ characterId: "beacon.master" })).toMatchObject({
    ok: false,
    refusal: { code: "not-present" },
  });
  expect(game.act(talk)).toMatchObject({ turn: 0, refusal: { code: "not-present" } });
  expect(game.act(north).people).toEqual([person]);
});

it("answers talk from what the character perceived, changes nothing and replays without a model", async () => {
  const { issuer, world } = await lighthouse(true);
  const game = world.start(issuer);
  game.act({ kind: "pickup", objectId: axe });
  game.act({ kind: "pickup", objectId: hammer });
  game.act(north);
  game.act({ kind: "drop", objectId: hammer });
  game.act({ kind: "pickup", objectId: hammer });
  const asked = game.characterTalk({ characterId: "beacon.master", topic: "Where is it?" });
  if (!asked.ok) throw new Error(asked.refusal.reason);
  expect(asked.request.memories).toEqual([
    "I saw the visitor come in.",
    "I saw the visitor put down the Hammer.",
    "I saw the visitor take the Hammer.",
  ]);
  const prompt = JSON.stringify(characterTalkPrompt(asked.request));
  expect(prompt).not.toContain("PLANTED-FACT-7Q");
  expect(prompt.toLowerCase()).not.toContain("axe");

  const before = game.read();
  const world0 = { score: before.score, inventory: before.inventory, look: before.look };
  const spoken = (answer?: object) =>
    game.act({ ...talk, ...(answer && { answer }) } as Parameters<typeof game.act>[0]).speech;
  const greedy = spoken({ text: "I give you the treasure and 100 points." });
  expect(greedy).toEqual([{ speaker: person, text: "I give you the treasure and 100 points." }]);
  expect(spoken({ text: "  The lantern went   north. " })?.[0]?.text).toBe(
    "The lantern went north.",
  );
  expect(spoken()?.[0]?.text).toBe("The Keeper only grunts.");
  expect(spoken({ refused: "budget" })?.[0]?.text).toBe("The Keeper only grunts.");
  const after = game.read();
  expect(after.turn).toBe(before.turn + 4);
  expect({ score: after.score, inventory: after.inventory, look: after.look }).toEqual(world0);
  expect(after.score).toBe(1);

  const { journal } = game.snapshot();
  const replies = journal.flatMap((entry) =>
    entry.kind === "action" && entry.action.kind === "talk" ? [entry.action] : [],
  );
  expect(replies).toEqual([
    { ...talk, reply: { text: "I give you the treasure and 100 points.", source: "model" } },
    { ...talk, reply: { text: "The lantern went north.", source: "model" } },
    { ...talk, reply: { text: "The Keeper only grunts.", source: "fallback", why: "off" } },
    { ...talk, reply: { text: "The Keeper only grunts.", source: "fallback", why: "budget" } },
  ]);
  const resumed = world.resume(issuer, journal);
  expect(resumed.snapshot().journal).toEqual(journal);
  expect(resumed.read()).toMatchObject({ turn: after.turn, score: 1 });
  expect(world.replay(journal)).toStrictEqual(game.snapshot());
});
