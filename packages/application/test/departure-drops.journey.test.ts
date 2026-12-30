// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: A resident passes over a departure drop until a player moves it, and a lone player's claim until allowed.
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { living, PLAYERS } from "./living-lighthouse.js";

const keeper = "beacon.master";
const hall = "beacon.hall";
const hammer = "beacon.hammer";
async function onRounds() {
  const source = await buildVisitorWorldSource();
  const path = "policies/clock.json";
  const clock = decodeResource(source.resources[path]!, path) as object;
  source.resources[path] = encodeResource({ ...clock, time: "play" });
  source.manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(
    source.resources[path],
  );
  // Keep the keeper on rounds instead of switching to a food search.
  for (const seed of source.manifest.cognitiveSeeds) delete source.resources[seed.path];
  source.manifest.cognitiveSeeds = [];
  const archetype = "archetypes/keeper.json";
  const actor = decodeResource(source.resources[archetype]!, archetype) as object;
  source.resources[archetype] = encodeResource({ ...actor, traits: [] });
  source.manifest.archetypes.find((a: Json) => a.path === archetype).sha256 = await sha256Hex(
    source.resources[archetype],
  );
  return living(
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      livingOnly: true,
      carrying: true,
      residentRounds: [
        {
          actorId: keeper,
          startSpaceId: hall,
          intervalMs: 1000,
          repeat: true,
          steps: [{ kind: "take", objectId: hammer }],
        },
      ],
    })),
  );
}

it("leaves a lone player's claimed hammer until allowed to take it", async () => {
  const world = await onRounds();
  await world.join("ada");
  const round = () =>
    world.act("ada", "world.advance", {
      targetTime: world.now() + 1000n,
      maxInputs: 64,
      maxEvents: 1024,
    });
  const claim = { kind: "own-claim", objectId: hammer };
  expect((await world.act("ada", "visitor.commons", { action: claim })).refusal).toBeUndefined();
  expect((await round()).types).toContain("resident.stepped");
  expect(world.thing(hammer)?.heldBy).toBeUndefined();
  const allow = { kind: "own-allow", objectId: hammer, to: keeper };
  expect((await world.act("ada", "visitor.commons", { action: allow })).refusal).toBeUndefined();
  expect((await round()).types).toContain("resident.took");
  expect(world.thing(hammer)?.heldBy).toEqual({ kind: "character", objectId: keeper });
});

it("leaves a departing player's hammer alone until someone moves it", async () => {
  const world = await onRounds();
  await world.join("ada");
  await world.join("bo");
  const move = (who: "ada" | "bo", kind: "pickup" | "drop") =>
    world.act(who, "visitor.mobility", { action: { kind, objectId: hammer } });
  const round = () =>
    world.act("bo", "world.advance", {
      targetTime: world.now() + 1000n,
      maxInputs: 64,
      maxEvents: 1024,
    });
  expect((await move("ada", "pickup")).refusal).toBeUndefined();
  expect(world.thing(hammer)?.heldBy).toEqual({ kind: "persona", personaId: PLAYERS.ada });
  expect((await world.act("ada", "visitor.leave", {})).refusal).toBeUndefined();
  expect((await round()).types).toContain("resident.stepped");
  expect(world.thing(hammer)?.heldBy).toBeUndefined();
  expect((await move("bo", "pickup")).refusal).toBeUndefined();
  expect((await move("bo", "drop")).refusal).toBeUndefined();
  expect((await round()).types).toContain("resident.took");
  expect(world.thing(hammer)?.heldBy).toEqual({ kind: "character", objectId: keeper });
});
