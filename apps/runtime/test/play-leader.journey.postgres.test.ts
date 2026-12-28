// test-tier: 1
// test-seconds: 25
// test-claim: Only the earliest remaining player leads after a leave, while the starter keeps the world.
// test-reason: Concurrent departures, membership checks and player notices cross MCP and PostgreSQL.

import { expect, it, onTestFinished } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("passes both group powers in order of uninterrupted stays", async () => {
  const { call, world } = await (await guestWorlds(onTestFinished))("town", true, undefined, {
    time: "either",
    policy: { maximumPlayers: 6, steppedOutBody: "out" },
  });
  const play = async (tool: string, args: Record<string, unknown>) => {
    const { error, text, value } = await call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const town = await play("play_join", {});
  const key = { token: town.token, key: "ours", time: "play" };
  const start = await play("play_start", { ...key, name: "Ada" });
  const join = (name: string) => play("play_join", { name, invitation: start.invitation });
  const removed = await join("Lee");
  const ben = await join("Ben");
  const cy = await join("Cy");
  const di = await join("Di");
  const eve = await join("Eve");
  const leave = async (token: string, stepOut = false) => {
    expect((await play("play_leave", { token, stepOut })).outcome.status).toBe("committed");
  };
  const leader = async (token: string) => (await play("play_look", { token })).look.leader;
  const remove = (token: string, personId: string) => play("play_remove", { token, personId });
  await remove(start.token, removed.personaId);
  await leave(ben.token, true);
  await leave(start.token);
  const next = { id: ben.personaId, name: "Ben" };
  expect(await leader(cy.token)).toEqual(next);
  await play("play_act", { token: ben.token, action: { kind: "say", text: "Back." } });
  expect(await leader(ben.token)).toEqual({
    ...next,
    notice: "You lead this world. You can invite and remove players.",
  });
  await remove(ben.token, eve.personaId);
  const watch = await play("play_invite", { token: ben.token, kind: "watch" });
  const watcher = await play("play_join", { invitation: watch.invitation });
  expect(watcher.look).not.toHaveProperty("leader");
  const { invitation } = await play("play_invite", { token: ben.token });
  const back = await play("play_join", { token: start.token, invitation });
  expect(back.personaId).toBe(start.personaId);
  expect(await play("play_start", key)).not.toHaveProperty("invitation");
  const denial = {
    error: true,
    value: { reason: `Only Ben (${ben.personaId}) can invite or remove players.` },
  };
  expect(await call("play_invite", { token: back.token })).toMatchObject(denial);
  expect(await call("play_remove", { token: back.token, personId: cy.personaId })).toMatchObject(
    denial,
  );
  for (const [token, keeper] of [
    [back.token, true],
    [ben.token, false],
  ] as const)
    expect((await play("play_worlds", { token })).worlds).toMatchObject([
      { worldId: start.world.worldId, keeper },
      ...(keeper ? [{ worldId: world.scope.worldId, keeper: false }] : []),
    ]);
  await leave(ben.token);
  expect(await leader(back.token)).toEqual({ id: cy.personaId, name: "Cy" });
  const later = await play("play_join", { invitation, name: "Fox" });
  await Promise.all([leave(cy.token), leave(di.token)]);
  expect(await leader(later.token)).toEqual({ id: back.personaId, name: "Ada" });
  expect((await call("play_invite", { token: later.token })).value.error).toBe("not-yours");
  expect((await play("play_invite", { token: back.token })).invitation).toBeTruthy();
});
