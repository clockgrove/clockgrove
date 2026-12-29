// test-tier: 1
// test-seconds: 10
// test-claim: Withdrawal ends only one kind of invitation. Permanent departure requires a later play invitation even in an open world.
// test-reason: The MCP tools, place journal and PostgreSQL membership transaction must agree on re-entry.
import { expect, it } from "vitest";
import { member } from "./account-tools.js";
import { guestWorlds } from "./guest-shared-world.js";

it("withdraws one invitation and requires a new one after leaving an open world for good", async ({
  onTestFinished,
}) => {
  const { call, world } = await (await guestWorlds(onTestFinished))("town", true);
  const ok = async (tool: string, args: Record<string, unknown>) => {
    const { error, value } = await call(tool, args);
    expect(error, tool).toBe(false);
    return value;
  };
  const solo = await ok("play_start", { entry: "one" });
  expect(
    (await call("play_leave", { token: solo.token, permanent: true })).value.outcome.status,
  ).toBe("refused");
  await ok("play_look", { token: solo.token });

  const validUntil =
    "No time limit. It ends when replaced or withdrawn, when a player is removed, or when this world ends.";
  const host = await ok("play_start", { entry: "anyone" });
  expect(host.validUntil).toBe(validUntil);
  const leader = { token: host.token };
  const watch = await ok("play_invite", { ...leader, kind: "watch" });
  expect(watch.validUntil).toBe(validUntil);
  const friend = await ok("play_join", { invitation: host.invitation });
  const token = friend.token;
  expect((await call("play_invite", { token, withdraw: true })).value.error).toBe("not-yours");
  const withdrawn = await ok("play_invite", { ...leader, withdraw: true });
  expect(withdrawn).toMatchObject({ kind: "play", withdrawn: true });
  expect(withdrawn).not.toHaveProperty("invitation");
  expect((await call("play_join", { invitation: host.invitation })).value.error).toBe(
    "not-invited",
  );
  expect((await ok("play_join", { invitation: watch.invitation })).as).toBe("watch");
  const before = await ok("play_invite", leader);
  expect((await ok("play_leave", { token, permanent: true })).outcome.status).toBe("committed");
  expect((await call("play_leave", { ...leader, permanent: true })).value.outcome.status).toBe(
    "refused",
  );
  for (const way of [
    {},
    { worldId: host.world.worldId },
    { invitation: before.invitation },
    { invitation: watch.invitation },
  ])
    expect((await call("play_join", { token, ...way })).error).toBe(true);
  expect((await ok("play_join", { invitation: before.invitation })).as).toBe("play");
  const after = await ok("play_invite", leader);
  const returned = await ok("play_join", { token, invitation: after.invitation });
  expect(returned.personaId).toBe(friend.personaId);
  expect(returned.token !== token).toBe(true);

  const account = await member(world.origin, world.player.credential);
  const signed = await account("play_join", { invitation: after.invitation });
  expect(signed.as).toBe("play");
  const destination = { token: signed.token };
  expect((await account("play_leave", { ...destination, permanent: true })).outcome.status).toBe(
    "committed",
  );
  expect((await account("play_join", destination)).error).toBeTruthy();
  expect((await account("play_join", { ...destination, invitation: after.invitation })).error).toBe(
    "not-invited",
  );
  const fresh = await ok("play_invite", leader);
  expect(
    (await account("play_join", { ...destination, invitation: fresh.invitation })).personaId,
  ).toBe(signed.personaId);
});
