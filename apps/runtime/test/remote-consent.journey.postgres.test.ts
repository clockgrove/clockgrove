// test-tier: 1
// test-seconds: 7.1
// test-claim: A visible owner can authorize a mark from another room.
// test-reason: Visitor admission, refusal text and replay cross the running world's PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("grants permission across rooms after a visible owner's refusal", async ({ onTestFinished }) => {
  const world = await (await guestWorlds(onTestFinished))("remote-consent", true, undefined, {
    time: "play",
  });
  const { call } = world;
  const owner = (await call("shared_join")).value;
  const player = (await call("shared_join")).value;
  const objectId = "beacon.desk";
  const own = async (kind: string, args = {}) =>
    (await call("shared_commons", { token: owner.token, kind, objectId, ...args })).value.outcome;
  const hit = async () =>
    (
      await call("shared_use", {
        token: player.token,
        toolId: "beacon.hammer",
        targetId: objectId,
        use: "strike",
      })
    ).value.outcome;
  expect(await own("own-claim")).toMatchObject({ status: "committed" });
  await call("shared_look", { token: player.token });
  const name =
    "Guest " + owner.personaId.slice("persona-guest-".length, "persona-guest-".length + 6);
  expect(await hit()).toMatchObject({
    status: "refused",
    code: "not-yours",
    reason: `The desk belongs to ${name}, who has not said you may. Ask them to use own-allow for you on this thing. ${name} claims Desk.`,
  });
  expect(
    (await call("shared_go", { token: owner.token, exit: "north" })).value.outcome.status,
  ).toBe("committed");
  expect(await own("own-allow", { to: player.personaId })).toMatchObject({ status: "committed" });
  expect(await hit()).toMatchObject({ status: "committed" });
  await journalOf(world).replays();
});
