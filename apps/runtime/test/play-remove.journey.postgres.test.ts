// test-tier: 1
// test-seconds: 25
// test-claim: Only the starter can remove a player, who drops their inventory and needs a fresh invitation.
// test-reason: The MCP answers depend on the same PostgreSQL transaction as the visitor transition.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("removes a player through play tools and admits them again only by fresh invitation", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("town", true);
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const { error, text, value } = await call(name, args);
    expect(error, text).toBe(false);
    return value;
  };
  const town = await ok("play_join");
  const other = await ok("play_join");
  const remove = (token: string, personId: string) => call("play_remove", { token, personId });
  const denied = { error: true, value: { error: "removal-refused" } };
  expect(await remove(town.token, other.personaId)).toMatchObject(denied);
  const own = await ok("play_start", { token: town.token, key: "ours", entry: "anyone" });
  const friend = await ok("play_join", { token: other.token, invitation: own.invitation });
  const { token, personaId } = friend;
  const thingId = "beacon.hammer";
  const pickup = { kind: "carry", act: "pickup", thingId };
  expect((await ok("play_act", { token, action: pickup })).outcome.status).toBe("committed");
  for (const caller of [token, token, own.token])
    expect(await remove(caller, own.personaId)).toMatchObject(denied);
  expect((await ok("play_look", { token })).look.inventory).toEqual([thingId]);
  expect((await ok("play_join", { token, invitation: own.invitation })).personaId).toBe(personaId);
  const seen = await ok("play_look", { token: own.token });
  expect(seen.look.people).toContainEqual(expect.objectContaining({ id: personaId }));
  expect(await remove(own.token, personaId)).toMatchObject({
    error: false,
    value: { removed: true },
  });
  expect(await remove(own.token, personaId)).toMatchObject(denied);
  expect(await call("play_look", { token })).toMatchObject({
    error: true,
    value: { error: "player-removed", reason: "You were removed from this world." },
  });
  expect((await ok("play_act", { token: own.token, action: pickup })).outcome.status).toBe(
    "committed",
  );
  expect((await call("play_join", { invitation: own.invitation })).value.error).toBe("not-invited");
  expect((await call("play_join", { token, worldId: own.world.worldId })).error).toBe(true);
  const { invitation } = await ok("play_invite", { token: own.token });
  expect((await ok("play_join", { token, invitation })).personaId).toBe(personaId);
});
