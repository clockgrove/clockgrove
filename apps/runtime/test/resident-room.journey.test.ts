// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: A resident inside a player-built room sees and can cite its current description.
import { CAPABILITY_REGISTRY } from "@clockgrove/application";
import { expect, it } from "vitest";
import { living, PLAYERS } from "../../../packages/application/test/living-lighthouse.js";
import { actorSystem, describeScene } from "../src/actor-model.js";
import { livingSceneOf } from "../src/observation.js";
import { sayableRecords } from "../src/reply-claims.js";

it("gives the pilot the built loft as evidence after climbing the ladder", async () => {
  const lot = "beacon.store";
  const actorId = "beacon.pilot";
  const world = await living(
    (policy) => ({
      ...policy,
      spaces: policy.spaces.map((room) => ({
        ...room,
        exits: room.id === lot ? [] : room.exits.filter((exit) => exit.to !== lot),
      })),
      entities: policy.entities.map((one) =>
        one.id === actorId ? { ...one, manner: { heeds: ["go"] } } : one,
      ),
      commons: {
        builderRoles: ["builder"],
        residentRoles: ["builder"],
        claimable: ["beacon.gallery"],
        lots: [lot],
        materials: [],
        recipes: [],
        settings: [],
        quorum: 2,
      },
    }),
    [],
    { [PLAYERS.ada]: ["builder"] },
  );
  await world.join("ada");
  await world.act("ada", "visitor.move", { exit: "north" });
  const build = (action: object) => world.act("ada", "visitor.commons", { action });
  await build({ kind: "claim" });
  const description = "Canvas covers the rafters.";
  await build({
    kind: "build",
    name: "Sail Loft",
    description,
    exit: "ladder",
    returnExit: "down",
  });
  await world.act("ada", "visitor.ask", {
    characterId: actorId,
    action: { kind: "go", exit: "ladder" },
  });
  const spaceId = world.thing(actorId)!.spaceId;
  expect(spaceId).toBe(lot);
  await build({ kind: "access", spaceId: lot, entry: "invited" });
  const state = world.state();
  expect(state.commons?.rooms[0]?.entry).toBe("invited");
  const scene = describeScene(livingSceneOf({ ...state, spaceId }, state), state, {
    actorId,
    visitors: world.policy,
  });
  const prompt = actorSystem(CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe"]), scene);
  expect(prompt).toContain("It is light here.");
  expect(prompt).toContain(description);
  const records = sayableRecords({
    memories: [],
    said: [],
    scene,
    spaceId,
    personaId: PLAYERS.ada,
    toolCalls: [],
  });
  expect(records.find(({ key }) => key === "scene")?.text).toContain(description);
});
