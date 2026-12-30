// test-tier: 1
// test-seconds: 9.2
// test-claim: A guest finds only their current worlds, chooses one by name and carries it between apps.
// test-reason: Real admission, visitor bodies, names, pass exchange and trusted program identity cross both stores.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestScope, guestWorlds } from "./guest-shared-world.js";

it("finds and carries only the player's worlds by name", async () => {
  const start = await guestWorlds(onTestFinished);
  const { call, world, fixture } = await start("town", true, undefined, {
    policy: { maximumPlayers: 3 },
  });
  const sql = (query: string) => adminSql(fixture!.environment, query);
  await sql("UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=2");
  const app = async (program?: string) => {
    const client = new Client({ name: "storyteller", version: "1.0.0" });
    onTestFinished(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL("/mcp", world.origin),
        program ? { requestInit: { headers: { "Clockgrove-Program": program } } } : {},
      ),
    );
    return async (name: string, args: Record<string, unknown>) => {
      const { content } = await client.callTool({ name, arguments: args });
      return JSON.parse((content as { text: string }[])[0]!.text);
    };
  };
  const play = async (name: string, args: Record<string, unknown>) =>
    (await call(name, args)).value;
  const first = await play("play_start", { name: "Ada" });
  const { token } = first;
  const second = await play("play_start", { token, entry: "one" });
  const text = await app(world.owner.credential);
  const guest = "reader";
  const friend = await text("play_join", { guest, invitation: first.invitation, name: "Ben" });
  const mine = async (token: string) => play("play_worlds", { token });
  // Whoever only watches finds the world too, until they leave it.
  const { invitation } = await play("play_invite", { token, kind: "watch" });
  const { token: watcher } = await play("play_join", { invitation });
  const watched = { worldId: first.world.worldId, keeper: false, watching: true };
  expect((await mine(watcher)).worlds).toMatchObject([watched]);
  expect((await play("play_leave", { token: watcher })).outcome.status).toBe("committed");
  expect((await mine(watcher)).worlds).toEqual([]);
  expect((await call("play_look", { token: watcher })).error).toBe(true);
  const listed = await mine(second.token);
  expect(listed).toMatchObject({
    private: true,
    worlds: [
      { worldId: second.world.worldId, keeper: true, people: ["Keeper"] },
      { worldId: first.world.worldId, keeper: true, people: ["Ben", "Keeper"] },
    ],
  });
  const [newer, older] = listed.worlds;
  expect(older.name).toMatch(/^[a-z]+ [a-z]+ [a-z]+$/u);
  expect(newer.name).not.toBe(older.name);
  expect(older.name).toBe(first.worldName);
  expect(newer.name).toBe(second.worldName);
  expect((await mine(friend.token)).worlds).toHaveLength(1);
  const last = await sql(
    `SELECT c.guest_seen_at FROM clockgrove.member_feed_cursors c JOIN clockgrove_birth.kept_worlds k USING(tenant_id,world_id) WHERE c.principal_id=k.person_id AND c.world_id='${first.world.worldId}'`,
  );
  expect(older.lastVisit).toBe(new Date(last).toISOString());
  const again = await app(world.owner.credential);
  expect(await again("play_worlds", { guest })).toMatchObject({
    worlds: [{ name: older.name, keeper: false, people: ["Ada", "Keeper"] }],
  });
  const resumed = await again("play_join", { guest, worldName: older.name });
  expect(resumed.personaId).toBe(friend.personaId);
  expect(resumed.world).toEqual(first.world);
  const picked = await play("play_join", { token: second.token, worldName: older.name });
  expect(picked.world).toEqual(first.world);
  const refused = await play("play_start", { token });
  expect(refused.error).toBe("world-limit-reached");
  for (const { name, worldId } of listed.worlds) {
    expect(refused.reason).toContain(name);
    expect(refused.worlds).toContainEqual({ name, worldId });
  }
  const { pass } = await again("make_pass", { token: resumed.token });
  const other = await app();
  const carried = await other("use_pass", { pass });
  expect(carried.personaId).toBe(friend.personaId);
  expect(await guestScope(world.origin, carried.token)).toEqual(first.world);
  expect((await mine(carried.token)).worlds).toHaveLength(1);
  const moved = await other("play_act", {
    token: carried.token,
    action: { kind: "go", exit: "north" },
  });
  expect(moved.look.place.id).toBe("beacon.gallery");
  expect(
    (await mine(token)).worlds.find((w: { name: string }) => w.name === older.name).people,
  ).toEqual(["Keeper"]);
  expect((await mine(carried.token)).worlds).toMatchObject([
    { name: older.name, people: ["Pilot"] },
  ]);
  expect((await play("play_leave", { token: carried.token })).outcome.status).toBe("committed");
  expect(await again("play_worlds", { guest })).toMatchObject({ worlds: [] });
  expect((await again("play_join", { guest, worldName: older.name })).error).toBe(
    "invalid_tool_input",
  );
  expect((await mine(carried.token)).worlds).toEqual([]);
  const returned = await again("play_join", { guest, worldId: first.world.worldId });
  expect((await play("play_remove", { token, personId: returned.personaId })).removed).toBe(true);
  expect(await again("play_worlds", { guest })).toMatchObject({ worlds: [] });
  expect((await mine(returned.token)).worlds).toEqual([]);
  expect(
    (await mine(token)).worlds.find((w: { name: string }) => w.name === older.name).people,
  ).toEqual(["Keeper"]);
});
