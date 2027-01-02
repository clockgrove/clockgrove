// test-tier: 1
// test-seconds: 11
// test-claim: Only the starter can remove a player, who drops their inventory and needs a fresh invitation.
// test-reason: The MCP answers depend on the same PostgreSQL transaction as the visitor transition.

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { eventClient, guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("removes a player through play tools and admits them again only by fresh invitation", async ({
  onTestFinished,
}) => {
  const { call, world, fixture } = await (await guestWorlds(onTestFinished))("town", true);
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
  const { client } = eventClient("owner");
  onTestFinished(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", world.origin), {
      requestInit: { headers: { authorization: `Bearer ${world.owner.credential}` } },
    }),
  );
  const asOwner = async (scope: object, personId: string) => {
    const { content } = await client.callTool({
      name: "play_remove",
      arguments: { version: 1, ...scope, personId },
    });
    return JSON.parse((content as { text: string }[])[0]!.text);
  };
  const watch = await ok("play_invite", { token: own.token, kind: "watch" });
  // Give this body the town persona recorded by admissions before the database upgrade.
  const sql = truthOf(fixture as never);
  await sql(`
    CREATE FUNCTION clockgrove.record_town_persona() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.persona_id := '${other.personaId}';
      RETURN NEW;
    END $$;
    CREATE TRIGGER record_town_persona BEFORE INSERT ON clockgrove.world_memberships
      FOR EACH ROW WHEN (NEW.world_id = '${own.world.worldId}')
      EXECUTE FUNCTION clockgrove.record_town_persona();
  `);
  const friend = await ok("play_join", { token: other.token, invitation: own.invitation });
  await sql("DROP FUNCTION clockgrove.record_town_persona() CASCADE");
  const { token, personaId } = friend;
  expect(personaId).toBe(other.personaId);
  expect(await asOwner(own.world, personaId)).toMatchObject({
    ok: false,
    code: "authorization_refused",
  });
  expect(await remove(own.token, "persona-owner")).toMatchObject(denied);
  const thingId = "beacon.hammer";
  const pickup = { kind: "carry", act: "pickup", thingId };
  const take = { token, action: pickup, key: "pick" };
  expect((await ok("play_act", take)).outcome.status).toBe("committed");
  for (const caller of [token, token, own.token])
    expect(await remove(caller, own.personaId)).toMatchObject(denied);
  expect((await ok("play_look", { token })).look.inventory).toEqual([thingId]);
  expect((await ok("play_join", { token, invitation: own.invitation })).personaId).toBe(personaId);
  const seen = await ok("play_look", { token: own.token });
  expect(seen.look.people).toContainEqual(expect.objectContaining({ id: personaId }));
  const go = { kind: "go", exit: "north" };
  expect((await ok("play_act", { token, action: go })).look.place.id).toBe("beacon.gallery");
  expect(await remove(own.token, personaId)).toMatchObject({
    error: false,
    value: { removed: true },
  });
  expect(await remove(own.token, personaId)).toMatchObject(denied);
  const directory = await call("play_worlds", { token });
  expect(directory.value).toMatchObject({
    private: true,
    worlds: [{ worldId: world.scope.worldId }],
  });
  for (const result of [
    directory,
    await call("play_join", { token: other.token, worldId: own.world.worldId }),
    await call("play_why", { token, damage: true, thing: "hammer" }),
    await call("play_recap", { token }),
    await call("play_look", { token }),
    await call("play_act", take),
    await call("play_join", { token }),
    await call("play_join", { token, invitation: own.invitation }),
    await call("play_join", { token, worldId: own.world.worldId }),
  ])
    expect(result).toMatchObject({
      error: true,
      value: { error: "player-removed", reason: "You were removed from this world." },
    });
  expect((await ok("play_act", { token: own.token, action: go })).look.place.id).toBe(
    "beacon.gallery",
  );
  expect((await ok("play_act", { token: own.token, action: pickup })).outcome.status).toBe(
    "committed",
  );
  expect((await call("play_join", { invitation: own.invitation })).value.error).toBe("not-invited");
  expect((await call("play_join", { invitation: watch.invitation })).value.error).toBe(
    "not-invited",
  );
  const { invitation } = await ok("play_invite", { token: own.token, personId: personaId });
  expect((await ok("play_join", { token, invitation })).personaId).toBe(personaId);
  await ok("play_leave", { token });
  expect((await ok("play_remove", { token: own.token, personId: personaId })).removed).toBe(true);
  expect((await call("play_join", { token })).value.error).toBe("player-removed");
  const limit = await poster(world.origin)(
    "/v1/runtime/private-worlds/rule",
    { version: 1, ...world.scope, worldsPerPerson: 1, guestIdleDays: 1, guestLimit: 4 },
    world.owner.credential,
  );
  expect(limit.status).toBe(200);
  expect(await asOwner(world.scope, other.personaId)).toMatchObject({
    ok: true,
    value: { removed: true },
  });
  expect((await call("play_look", { token: other.token })).value.error).toBe("player-removed");
  await ok("play_join");
  expect((await call("play_join")).value.error).toBe("world-full");
  expect((await call("play_join", { token: other.token })).value).toMatchObject({
    error: "player-removed",
    reason: "You were removed from this world.",
  });
});
