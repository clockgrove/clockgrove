// test-tier: 1
// test-seconds: 15
// test-claim: Current players alone see join order, only the leader sees and removes watchers, and players transfer their stay, with one owner receipt per transfer.
// test-reason: Multiple real guests cross MCP, the pass store and PostgreSQL membership and inspection.
import { expect, it, onTestFinished } from "vitest";

import { adminSql } from "./admin-sql.js";
import { guestWorlds, poster } from "./guest-shared-world.js";

it("limits the roster and passes to current stays and records successful carry-on", async () => {
  const { call, world, fixture } = await (await guestWorlds(onTestFinished))(
    "town",
    true,
    undefined,
    {
      time: "either",
      policy: { maximumPlayers: 6, steppedOutBody: "out" },
    },
  );
  const play = async (name: string, args: Record<string, unknown>) => {
    const { error, text, value } = await call(name, args);
    expect(error, text).toBe(false);
    return value;
  };
  const start = await play("play_start", { name: "Zoe", time: "play" });
  const join = (name: string) => play("play_join", { name, invitation: start.invitation });
  const ada = await join("Ada");
  const ben = await join("Ben");
  const roster = async (token: string) => (await play("play_look", { token, roster: true })).roster;
  const leader = { id: start.personaId, name: "Zoe", leader: true };
  const second = { id: ada.personaId, name: "Ada", leader: false };
  const third = { id: ben.personaId, name: "Ben", leader: false };
  await play("play_leave", { token: ada.token, stepOut: true });
  expect(await roster(ben.token)).toEqual([leader, second, third]);
  const watch = await play("play_invite", { token: start.token, kind: "watch" });
  const watcher = await play("play_join", { invitation: watch.invitation });
  const noRoster = async (token: string) => {
    const answer = await call("play_look", { token, roster: true });
    expect(answer.error).toBe(true);
    expect(answer.value).not.toHaveProperty("roster");
  };
  const outside = async (token: string) => {
    await noRoster(token);
    expect((await call("make_pass", { token })).value).toMatchObject({
      status: 403,
      error: "pass-refused",
    });
  };
  const sql = (query: string) => adminSql(fixture!.environment, query);
  await noRoster(watcher.token);
  expect(
    await sql(
      "SELECT count(*) FROM clockgrove.inspection_outcomes WHERE operation='private-worlds/roster' AND status=403",
    ),
  ).toBe("1");
  // Only the leader learns who watches, and can end it.
  const [, , , seen, ...others] = await roster(start.token);
  expect(others).toEqual([]);
  expect(seen).toMatchObject({ leader: false, watching: true });
  expect(await roster(ben.token)).toEqual([leader, second, third]);
  const remove = (token: string) => call("play_remove", { token, personId: seen.id });
  expect((await remove(ben.token)).value.error).toBe("removal-refused");
  expect((await remove(start.token)).value).toMatchObject({ removed: true });
  expect((await call("play_look", { token: watcher.token })).value.error).toBe("player-removed");
  expect(await roster(start.token)).toEqual([leader, second, third]);
  start.invitation = (await play("play_invite", { token: start.token })).invitation;
  const town = await play("play_join", { name: "Pat" });
  expect(await roster(town.token)).toEqual([{ id: town.personaId, name: "Pat", leader: false }]);
  const bound = await poster(world.origin)("/v1/guests/guest", { world: start.world }, town.token);
  await outside(((await bound.json()) as { token: string }).token);
  const issue = async (token: string) => (await play("make_pass", { token })).pass;
  const refuse = async (pass: string) =>
    expect((await call("use_pass", { pass, endOld: true })).value).toEqual({
      ok: false,
      status: 403,
      error: "pass-refused",
      reason: "This pass can't be used.",
    });
  const old = await issue(start.token);
  await play("play_leave", { token: start.token });
  await outside(start.token);
  await refuse(old);
  expect(await roster(ben.token)).toEqual([{ ...second, leader: true }, third]);
  const back = await play("play_join", { token: start.token, invitation: start.invitation });
  await refuse(old);
  expect(await roster(back.token)).toEqual([
    { ...second, leader: true },
    third,
    { ...leader, leader: false },
  ]);
  const removed = await issue(ben.token);
  await play("play_remove", { token: ada.token, personId: ben.personaId });
  await outside(ben.token);
  await refuse(removed);
  const failed = await issue(back.token);
  await sql(
    "ALTER TABLE clockgrove.living_reports ADD CONSTRAINT reject_transfer CHECK (operation <> 'carried-on')",
  );
  try {
    const refusal = await fetch(world.origin + "/v1/guests/carry-on", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pass: failed, endOld: true }),
    });
    expect(refusal.ok).toBe(false);
  } finally {
    await sql("ALTER TABLE clockgrove.living_reports DROP CONSTRAINT reject_transfer");
  }
  await refuse(failed);
  const pass = await issue(back.token);
  const carried = await play("use_pass", { pass });
  expect(carried.personaId).toBe(start.personaId);
  await refuse(pass);
  const search = (credential: string) =>
    poster(world.origin)(
      "/v1/runtime/model-calls/search",
      { version: 1, ...start.world, clientReports: {}, limit: 10 },
      credential,
    );
  expect((await search(carried.token)).status).toBe(403);
  const page = await search(world.owner.credential);
  expect(page.status).toBe(200);
  expect(await page.json()).toMatchObject({
    clientReports: {
      reports: [{ operation: "carried-on", reportedBy: "runtime", personaId: start.personaId }],
      nextBefore: null,
    },
  });
});
