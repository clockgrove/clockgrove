// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 17
// test-claim: In a town and in a private world alike, a player gives a character a thing it wants, feeds a dog and leads it through a door but not up a ladder, and asks a character to go, which it does at once or later as the world's clock runs; no model is called, and replaying the journal gives the same world.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodeVisitorReceipt } from "../../../packages/client/src/index.js";
import { PERSON, privateWorld, startPrivateWorld } from "./private-world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { type NativeWorldOwner, runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const KEEPER = "beacon.master";
const DOG = "beacon.pilot";
const [AXE, ROPE, HAM] = ["beacon.axe-01", "beacon.hammer", "beacon.glass"] as const;

/** Plays one visit in `world`, a town or a private one, and replays it from its journal. */
async function visit(town: NativeWorldOwner, world: Awaited<ReturnType<typeof privateWorld>>) {
  const { scope, post, command } = world;
  const here = `world_id='${scope.worldId}'`;
  const act = async (type: string, payload: object, status = 200) => {
    const { body } = await command(type, payload, PERSON, status);
    return (decodeCanonicalNode(body) as { value: Record<string, unknown> }).value;
  };
  const move = (action: object, status?: number) => act("visitor.mobility", { action }, status);
  const use = (toolId: string, how: string, status?: number) =>
    act("visitor.use", { toolId, targetId: DOG, use: how }, status);
  const ask = (action: object, status?: number) =>
    act("visitor.ask", { characterId: KEEPER, action }, status);
  const advance = (targetTime: bigint) =>
    command("world.advance", { targetTime, maxInputs: 256, maxEvents: 4096 });
  const look = async () =>
    (await post("visitors/look", {}, PERSON)).body as {
      entities: { id: string }[];
      inventory: string[];
    };
  const seen = async () => (await look()).entities.map(({ id }) => id);
  const held = async () => [...(await look()).inventory].sort();

  // Time passes, so the dog is hungry and the keeper is about its own needs.
  await advance(450_000n);
  await act("visitor.join", {});
  for (const objectId of [AXE, ROPE, HAM]) await move({ kind: "pickup", objectId });
  const recipient = { kind: "character", objectId: KEEPER };
  expect(await move({ kind: "give", objectId: ROPE, recipient }, 409)).toMatchObject({
    refusal: { code: "gift-refused", reason: "The keeper does not want the rope." },
  });
  await move({ kind: "give", objectId: AXE, recipient });
  expect(await held()).toEqual([ROPE, HAM].sort());

  await act("visitor.move", { exit: "north" });
  const feed = { toolId: HAM, targetId: DOG, use: "feed" };
  const warning = decodeCanonicalNode((await command("visitor.use", feed, PERSON, 409)).body) as {
    commandId: string;
  };
  expect(warning).toMatchObject({ value: { refusal: { code: "confirmation-required" } } });
  await act("visitor.use", { ...feed, confirmCommandId: warning.commandId });
  expect(await use(HAM, "feed", 409)).toMatchObject({ refusal: { code: "unusable" } });
  await use(ROPE, "lead");
  // A receipt says nothing of the lead itself, which another visitor may never have found.
  const shown = await command("visitor.use", { toolId: HAM, targetId: DOG, use: "show" }, PERSON);
  expect(JSON.stringify(shown.body)).toContain(HAM);
  expect(JSON.stringify(shown.body)).not.toContain(ROPE);
  expect(await act("visitor.move", { exit: "up" }, 409)).toMatchObject({
    refusal: {
      code: "will-not-climb",
      reason: expect.stringContaining("The dog has no hands to climb up with."),
    },
  });
  await act("visitor.move", { exit: "south" });
  expect(await seen()).toContain(DOG);
  await use(ROPE, "unlead");

  // The keeper goes when it has done what it is about, by the world's own clock.
  const go = { characterId: KEEPER, action: { kind: "go", exit: "north" } };
  const { body } = await command("visitor.ask", go, PERSON);
  expect(decodeVisitorReceipt(body).answer).toEqual({
    characterId: KEEPER,
    outcome: "later",
    reason: "The keeper is looking for water, and will go after that.",
    at: "750000",
  });
  expect(await seen()).toContain(KEEPER);
  await advance(1_300_000n);
  expect(await seen()).not.toContain(KEEPER);
  await act("visitor.move", { exit: "north" });
  expect(await seen()).toContain(KEEPER);
  // What it holds it brought with it, and gives back when asked.
  const { personaId } = JSON.parse(
    await town.sql(
      `SELECT json_build_object('personaId', persona_id) FROM clockgrove.world_memberships WHERE ${here} AND principal_id='principal-outsider' LIMIT 1`,
    ),
  ) as { personaId: string };
  const asker = { kind: "persona", personaId };
  expect((await ask({ kind: "give", objectId: AXE, recipient: asker })).answer).toMatchObject({
    outcome: "done",
  });
  expect(await held()).toContain(AXE);
  expect(await ask({ kind: "take", objectId: AXE }, 409)).toMatchObject({
    refusal: { code: "declined", reason: "The keeper will not do that when asked." },
  });

  const calls = async () =>
    Number(
      await town.sql("SELECT count(*) FROM clockgrove.usage_events WHERE category='model_call'"),
    );
  expect(await calls()).toBe(0);
  const replayed = await expectHistoryReplayInert({ ...town, scope }, calls);
  expect(replayed.eventsApplied).toBeGreaterThan(10);
}

it("puts characters on the other end of a player's acts in a town and a private world", async () => {
  await runNativeWorldOwnerJourney("fixture+characters", async (town) => {
    const { scope } = await startPrivateWorld(town, true);
    await visit(town, await privateWorld(town, scope));
    await visit(town, await privateWorld(town, town.scope));
  });
}, 60_000);
