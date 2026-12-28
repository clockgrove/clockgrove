// test-tier: 1
// test-seconds: 18
// test-claim: Undo and restart keep the player's earlier rooms until seen again.
// test-reason: The guest changes histories across the Worker, PostgreSQL and a replacement membership.
import { decodeVisitorMap } from "@clockgrove/contracts/client";
import { expect, it, onTestFinished } from "vitest";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";

it("keeps earlier rooms through undo and restart until seen again", async () => {
  const start = await guestWorlds(onTestFinished);
  const { world, call } = await start("town", true, undefined, {
    time: "either",
    policy: ({ spaces }) => ({
      maximumPlayers: 2,
      spaces: spaces.map((room) =>
        room.id === "beacon.store"
          ? { id: room.id, name: room.name, description: room.description, exits: room.exits }
          : room,
      ),
    }),
  });
  const post = poster(world.origin);
  const map = async (token: string) => {
    const scope = await guestScope(world.origin, token);
    const response = await post("/v1/runtime/visitors/map", { version: 1, ...scope }, token);
    expect(response.status).toBe(200);
    return decodeVisitorMap(await response.json()).places;
  };
  const first = (await call("play_start", { time: "play" })).value;
  const { token } = first;
  const go = async (token: string, exit: string) => {
    expect((await call("shared_go", { token, exit })).value.outcome.status).toBe("committed");
  };
  const gallery = {
    spaceId: "beacon.gallery",
    name: "Chart gallery",
    light: "daylight",
    exits: [
      { name: "south", taken: false, to: "beacon.hall" },
      { name: "up", taken: false },
    ],
  };
  await go(token, "north");
  expect((await map(token))[1]).toEqual(gallery);
  expect((await call("shared_commons", { token, kind: "undo" })).value.outcome.undone.acts).toBe(1);
  const before = { ...gallery, fromBefore: true };
  expect(await map(token)).toEqual([expect.objectContaining({ name: "Lighthouse hall" }), before]);
  await go(token, "east");
  await go(token, "west");
  const restart = { token, operation: "restart", privateWorldId: first.world.worldId };
  const { confirmation } = (await call("play_start", restart)).value;
  const fresh = (await call("play_start", { ...restart, confirmation })).value;
  expect(fresh.world.worldId).not.toBe(first.world.worldId);
  expect(await map(fresh.token)).toEqual([
    expect.objectContaining({ name: "Lighthouse hall" }),
    before,
    {
      spaceId: "beacon.store",
      name: "Oil store",
      light: "daylight",
      fromBefore: true,
      exits: [{ name: "west", taken: true, to: "beacon.hall" }],
    },
  ]);
  const friend = (await call("play_join", { invitation: fresh.invitation })).value;
  expect(await map(friend.token)).toEqual([expect.objectContaining({ name: "Lighthouse hall" })]);
  await go(fresh.token, "north");
  expect((await map(fresh.token))[1]).toEqual(gallery);
});
