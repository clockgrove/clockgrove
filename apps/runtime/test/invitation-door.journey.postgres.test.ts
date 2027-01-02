// test-tier: 1
// test-seconds: 24
// test-claim: Living invitations expire, admit only their recipients and leave no rights on refusal. Full and stopped worlds explain their limits.
// test-reason: The real MCP guest binding, command receipt and PostgreSQL membership must agree.
import { expect, it } from "vitest";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

it("checks open invitations and settles membership only for a successful join", async ({
  onTestFinished,
}) => {
  const { call, world, fixture } = await (await guestWorlds(onTestFinished))(
    "door",
    true,
    undefined,
    { policy: { maximumPlayers: 3 } },
  );
  const sql = truthOf(fixture as never);
  const ok = async (tool: string, args: Record<string, unknown>) => {
    const { error, value } = await call(tool, args);
    expect(error, JSON.stringify([tool, value.error, value.reason])).toBe(false);
    return value;
  };
  const host = await ok("play_start", { name: "Ada" });
  const { token } = host;
  const id = host.world.worldId;
  const where = `where world_id='${id}'`;
  const members = () => sql(`select count(*) from clockgrove.world_memberships ${where}`);
  const initial = await members();
  const issued = Number(
    await sql(
      `select extract(epoch from issued_at)*1000 from clockgrove_birth.world_invitations ${where}`,
    ),
  );
  expect(Date.parse(host.validUntil)).toBe(issued + 86400000);
  await sql(
    `update clockgrove_birth.world_invitations set issued_at=clock_timestamp()-interval '24 hours' ${where}`,
  );
  const why = async (invitation: string) => {
    const { value } = await call("play_join", { invitation });
    expect(value).toMatchObject({ error: "not-invited", reason: expect.any(String) });
    return value.why;
  };
  expect(await why(host.invitation)).toBe("lapsed");
  expect(await why("nonsense")).toBe("unknown");
  const everyone = await ok("play_invite", { token });
  const once = await ok("play_invite", { token, singleUse: true });
  const refused = async (invitation: string, name: string, code: string) => {
    const result = await call("play_join", { invitation, name });
    expect(result).toMatchObject({ error: true, value: { error: code } });
    expect((await guestScope(world.origin, result.value.token)).worldId).toBe(world.scope.worldId);
    expect((await call("play_join", { token: result.value.token, worldId: id })).value.error).toBe(
      "not-invited",
    );
  };
  await refused(once.invitation, "4111 1111 1111 1111", "sensitive-text");
  expect(await members()).toBe(initial);
  await refused(once.invitation, "Ada", "name-taken");
  expect(await members()).toBe(initial);
  // Ben's first try is cut off between entering and joining. Only he may finish it.
  const { token: bens } = await ok("play_join", {});
  const cut = { version: 1, ...world.scope, invitation: once.invitation };
  const entered = await poster(world.origin)("/v1/runtime/private-worlds/enter", cut, bens);
  expect(entered.status).toBe(200);
  expect(await why(once.invitation)).toBe("used");
  const ben = await ok("play_join", { token: bens, invitation: once.invitation, name: "Ben" });
  expect(await why(once.invitation)).toBe("used");
  const cam = await ok("play_join", { invitation: everyone.invitation, name: "Cam" });
  expect((await call("play_invite", { token })).value).toMatchObject({
    error: "world-full",
    reason: "This world has no room for another player.",
  });
  const full = await members();
  await refused(everyone.invitation, "Dee", "world-full");
  expect(await members()).toBe(full);
  await ok("play_leave", { token: cam.token });
  await ok("play_join", { invitation: everyone.invitation, name: "Dee" });
  await ok("play_remove", { token, personId: ben.personaId });
  expect(await why(everyone.invitation)).toBe("cancelled");
  const general = await ok("play_invite", { token });
  const targeted = await ok("play_invite", { token, personId: ben.personaId });
  for (const way of [
    { token: ben.token, invitation: general.invitation },
    { token: ben.token, invitation: everyone.invitation },
    { invitation: targeted.invitation },
  ])
    expect((await call("play_join", way)).error).toBe(true);
  expect(await why(targeted.invitation)).toBe("addressed");
  // A refusal while attempting reinstatement must leave the removal in force.
  const replacement = await ok("play_join", { invitation: general.invitation, name: "Eve" });
  expect(
    (await call("play_join", { token: ben.token, invitation: targeted.invitation })).value.error,
  ).toBe("world-full");
  await ok("play_leave", { token: replacement.token });
  expect((await call("play_join", { token: ben.token, worldId: id })).value.error).toBe(
    "player-removed",
  );
  expect(
    (await call("play_join", { token: ben.token, invitation: general.invitation })).value.error,
  ).toBe("player-removed");
  expect(
    (await ok("play_join", { token: ben.token, invitation: targeted.invitation })).personaId,
  ).toBe(ben.personaId);
});

it("refuses new invitations when play stops and tells a late arrival", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("ended", true, undefined, {
    time: "play",
    policy: {
      games: [
        {
          id: "limit",
          name: "Five minutes",
          about: "It stops.",
          players: { min: 1, max: 1 },
          start: { on: "world" },
          endings: [
            {
              id: "late",
              name: "Over",
              says: "Time is up.",
              result: "neither",
              others: "neither",
              how: "Five minutes pass.",
              when: { is: "elapsed", ms: 300000 },
              world: "stops",
            },
          ],
        },
      ],
    },
  });
  const { token, invitation } = (await call("play_start", {})).value;
  expect((await call("sleep", { token, minutes: 5, key: "nap" })).value.outcome.status).toBe(
    "committed",
  );
  expect((await call("play_invite", { token })).value).toMatchObject({
    error: "world-over",
    reason: "This world's game has ended, and the world with it.",
  });
  expect(await call("play_join", { invitation })).toMatchObject({
    error: false,
    value: {
      title: "Five minutes",
      over: "game-1",
      gameOver: "This world’s game has ended.",
      howTo: "This world’s game has ended.",
    },
  });
});
