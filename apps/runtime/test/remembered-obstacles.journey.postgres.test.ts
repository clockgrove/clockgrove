// test-tier: 1
// test-seconds: 12
// test-claim: Looking preserves refusal causes including the loss of light, limited to witnesses.
// test-reason: Actions, guest checkpoints and historical trials share the real world journal.
import { expect, it } from "vitest";
import { guestScope, guestWorlds, poster, visitor } from "./guest-shared-world.js";

it("explains a refusal after looking and after the last light goes out", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const { call, world } = await (await guestWorlds(onTestFinished))("remember", true, undefined, {
    time: "play",
    policy: ({ entities, spaces }) => ({
      livingOnly: true,
      carrying: true,
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      spaces: spaces.map((room) => (room.id === "beacon.hall" ? { ...room, dark: true } : room)),
    }),
  });
  const join = async () => (await call("play_join")).value;
  const actor = await join(),
    friend = await join(),
    who = visitor(actor.personaId).name;
  const play = async (token: string, action: object, status = "committed") => {
    const { outcome } = (await call("play_act", { token, action })).value;
    expect(outcome, JSON.stringify([action, outcome])).toMatchObject({ status });
    return outcome.reason;
  };
  const look = async () => (await call("play_look", { token: friend.token })).value.perceived;
  await play(actor.token, { kind: "light", target: hammer });
  const take = { kind: "carry", act: "pickup", thingId: hammer };
  await play(actor.token, take);
  expect(await look()).toContain(who + " takes Hammer.");
  expect(await play(friend.token, take, "refused")).toContain(who + " takes Hammer.");
  const response = await poster(world.origin)(
    "/v1/runtime/visitors/state",
    {
      news: true,
      version: 1,
      ...(await guestScope(world.origin, friend.token)),
      changedThings: [hammer],
    },
    friend.token,
  );
  expect(await response.json()).toMatchObject({ change: who + " takes Hammer." });
  await play(actor.token, { kind: "extinguish", target: hammer });
  expect(await look()).toContain(who + " puts out Hammer. It is dark here now.");
  const go = { kind: "go", exit: "north" };
  expect(await play(friend.token, go, "refused")).toContain(who + " puts out Hammer.");
  expect(await play((await join()).token, go, "refused")).not.toContain(who);
});
