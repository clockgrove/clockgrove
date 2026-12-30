// test-tier: 1
// test-seconds: 20
// test-claim: Private-only guests can restart with friends' consent and reuse a surrendered world's slot.
// test-reason: Living guest tokens and keeper identity cross MCP, the Worker and PostgreSQL.
import { expect, it, onTestFinished } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";

async function privateTown() {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("private", true, undefined, {
    policy: { sharedGuests: false, privateGuests: true, livingOnly: true, maximumPlayers: 2 },
  });
  const sql = (query: string) => adminSql(fixture!.environment, query);
  const play = async (args: Record<string, unknown> = {}) => (await call("play_start", args)).value;
  async function giveUp(token: string, privateWorldId: string) {
    const give = { token, privateWorldId, operation: "give-up" };
    const { confirmation } = await play(give);
    expect(confirmation).toBeTruthy();
    expect((await play({ ...give, confirmation })).status).toBe("given-up");
  }
  return { call, sql, play, giveUp };
}

it("restarts with consent and gives up the replacement while town is closed", async () => {
  const { call, play, giveUp } = await privateTown();
  expect((await call("play_join")).value.error).toBe("guests-not-shared");
  const first = await play();
  const privateWorldId = first.world.worldId;
  const friend = (await call("play_join", { invitation: first.invitation })).value;
  expect(friend.world).toEqual(first.world);
  const restart = { token: first.token, privateWorldId, operation: "restart" };
  const vote = { ...restart, token: friend.token };
  expect((await play(vote)).error).toBe("change-refused");
  const { confirmation } = await play(restart);
  expect(confirmation).toBeTruthy();
  const yes = { ...restart, confirmation };
  expect((await play(yes)).status).toBe("waiting");
  const asked = async (token: string) => (await call("play_look", { token })).value.look.restart;
  expect(await asked(first.token)).toBeUndefined();
  expect(await asked(friend.token)).toMatchObject({ askedBy: expect.any(String), privateWorldId });
  const { invitation } = (await call("play_invite", { token: first.token, kind: "watch" })).value;
  const watcher = (await call("play_join", { invitation })).value;
  expect(await asked(watcher.token)).toBeUndefined();
  const ticket = (await play(vote)).confirmation;
  expect(ticket).toBeTruthy();
  expect(ticket).not.toBe(confirmation);
  expect((await play({ ...vote, confirmation: ticket })).status).toBe("agreed");
  expect(await asked(friend.token)).toBeUndefined();
  const fresh = await play(yes);
  expect(fresh.world.worldId).not.toBe(privateWorldId);
  expect((await play(yes)).world).toEqual(fresh.world);
  await giveUp(fresh.token, fresh.world.worldId);
});

it("reuses a released slot for the same private guest", async () => {
  const { play, sql, giveUp } = await privateTown();
  await sql("UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=1");
  const { token, world } = await play();
  expect((await play({ token })).error).toBe("world-limit-reached");
  await giveUp(token, world.worldId);
  const next = await play({ token });
  expect(next.world.worldId).not.toBe(world.worldId);
  expect(
    await sql(`SELECT count(*) FROM clockgrove_birth.kept_worlds old
    JOIN clockgrove_birth.kept_worlds fresh USING (tenant_id,person_id)
    WHERE old.world_id='${world.worldId}' AND old.surrendered
      AND fresh.world_id='${next.world.worldId}' AND NOT fresh.surrendered`),
  ).toBe("1");
});
