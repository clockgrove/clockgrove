// test-tier: 1
// test-seconds: 10
// test-claim: A guest and a member see each other's local ids in town and in a world they start.
// test-reason: Guest admission, copied memberships and the public roster meet across MCP and PostgreSQL.
import { expect, it } from "vitest";
import { member } from "./account-tools.js";
import { guestWorlds } from "./guest-shared-world.js";

import { truthOf } from "./world-fixture.js";

it("keeps a player's public id within one world across visits", async ({ onTestFinished }) => {
  const { call, world, fixture } = await (await guestWorlds(onTestFinished))("town", true);
  const account = await member(world.origin, world.player.credential);
  const guest = async (tool: string, args: Record<string, unknown>) => {
    const { error, text, value } = await call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const town = await guest("play_join", { name: "Ada" });
  const friend = await account("play_join", { name: "Ben" });
  const home = await guest("play_start", { token: town.token, key: "ours", name: "Ada" });
  const invited = await account("play_join", { invitation: home.invitation, name: "Ben" });
  for (const [ada, ben] of [
    [town, friend],
    [home, invited],
  ]) {
    expect(ada.personaId).toMatch(/^persona-guest-[a-f0-9]+$/u);
    expect(ben.look.people).toEqual([{ kind: "visitor", id: ada.personaId, name: "Ada" }]);
    const seen = await guest("play_look", { token: ada.token });
    expect(seen.look.people).toEqual([{ kind: "visitor", id: ben.personaId, name: "Ben" }]);
    expect((await guest("play_join", { token: ada.token })).personaId).toBe(ada.personaId);
  }
  // A different guest would also give two different ids.
  const sql = truthOf(fixture as never);
  expect(
    await sql(`SELECT count(DISTINCT principal_id), count(DISTINCT world_id)
    FROM clockgrove.world_memberships WHERE persona_id IN ('${town.personaId}', '${home.personaId}')`),
  ).toBe("1|2");
  expect(home.personaId).not.toBe(town.personaId);
  expect(invited.personaId).not.toBe(friend.personaId);
});
