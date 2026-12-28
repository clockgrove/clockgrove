// test-tier: 1
// test-seconds: 20
// test-claim: Identifies recipients, divided gifts and things taken from containers
// test-reason: The served guest tools resolve each witness against PostgreSQL history.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Identifies recipients, divided gifts and things taken from containers", {
  timeout: 60000,
}, async ({ onTestFinished }) => {
  const hammer = "beacon.hammer",
    chest = "beacon.chest";
  const { call } = await (await guestWorlds(onTestFinished))("gifts", true, undefined, {
    time: "play",

    stacks: { "axe-01": ["log", 20] },
  });
  const join = async () => (await call("shared_join")).value;
  const a = await join(),
    b = await join();
  const name = (p: typeof a) => "Guest " + p.personaId.slice(14, 20);
  const who = name(a);
  const act = async (action: object, p = a) => {
    const out = (await call("play_act", { token: p.token, action })).value.outcome;
    expect(out, JSON.stringify([action, out?.reason])).toMatchObject({ status: "committed" });
  };
  const objectId = "beacon.axe-01";
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  await act({ kind: "put", objectId: hammer, containerId: chest });
  await act({ kind: "take-out", objectId: hammer, containerId: chest });
  expect(
    (
      await call("shared_carry", {
        token: a.token,
        act: "give",
        thingId: hammer,
        toId: "beacon.master",
      })
    ).value.outcome.status,
  ).toBe("committed");
  await act({ kind: "carry", act: "pickup", thingId: objectId });
  await act({ kind: "amount-give", objectId, quantity: 3, to: b.personaId });
  const pending = (await call("shared_look", { token: b.token })).value;
  expect(pending.inventory).toBeUndefined();
  expect(pending.perceived).toEqual(
    expect.arrayContaining([
      `${who} takes Hammer from Chest.`,
      `${who} gives Hammer to Keeper.`,
      `${who} offers a few logs to ${name(b)}.`,
    ]),
  );

  const accepted = (
    await call("shared_carry", {
      token: b.token,
      act: "accept",
      thingId: pending.gifts[0].id,
    })
  ).value;
  expect(accepted.outcome.status).toBe("committed");
  expect(accepted.perceived).toContain(
    `${name(b)} accepts a few logs from ${who}. ${who} gives a few logs to ${name(b)}.`,
  );
  const received = accepted.look.inventory[0];
  for (let i = 0; i < 4; i++) {
    const { value } = await call("play_act", {
      token: a.token,
      action: { kind: "amount-divide", objectId, quantity: 2 },
    });
    const part = value.look.inventory.find((id: string) => id !== objectId);
    await act({ kind: "put", objectId: part, containerId: chest });
  }
  const { value } = await call("play_act", {
    token: b.token,
    action: { kind: "put", objectId: received, containerId: chest },
  });
  expect(value.outcome).toMatchObject({
    status: "refused",
    code: "full",
    reason: expect.stringContaining(who + " puts two logs in Chest."),
  });
});
