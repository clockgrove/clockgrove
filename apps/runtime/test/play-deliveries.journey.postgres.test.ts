// test-tier: 1
// test-seconds: 21
// test-claim: Players see private balances, the debtor's warning and the ending on recap.
// test-reason: Two guests agree through MCP and advance the play clock across both journal wakes.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("warns the debtor and recalls the ending after the balance disappears", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("deliveries", true, undefined, {
    time: "play",
    tellDeeds: true,
  });
  const ask = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args);
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const { token, invitation } = await ask("play_start", {});
  const other = await ask("play_join", { invitation });
  const witness = await ask("play_join", { invitation });
  const look = (token: string) => ask("play_look", { token });
  const promised = { kind: "water", quantity: 3 };
  const deadline = "300000";
  const offered = await ask("play_act", {
    token,
    action: {
      kind: "delivery-offer",
      role: "debtor",
      other: { kind: "persona", personaId: other.personaId },
      promised,
      deadline,
    },
  });
  expect(offered.outcome).toMatchObject({ status: "committed" });
  expect(offered.look.deliveries).toMatchObject([{ status: "offered", offeredBy: "debtor" }]);
  const [{ deliveryId }] = offered.look.deliveries;
  expect(offered.look.deliveries[0]).not.toHaveProperty("remaining");
  const accepted = await ask("play_act", {
    token: other.token,
    action: { kind: "delivery-accept", deliveryId },
  });
  const balance = {
    private: true,
    deliveryId,
    promised,
    deadline,
    status: "accepted",
    remaining: 3,
  };
  expect(accepted.look.deliveries).toMatchObject([{ ...balance, role: "creditor" }]);
  expect((await look(token)).look.deliveries).toMatchObject([{ ...balance, role: "debtor" }]);
  const present = await look(witness.token);
  expect(present.look.deliveries).toBeUndefined();
  expect(present.items).toContainEqual(
    expect.objectContaining({
      private: true,
      category: "delivery",
      text: expect.stringContaining("was promised at"),
    }),
  );
  const late = await ask("play_join", { invitation });
  expect(late.look.deliveries).toBeUndefined();
  await ask("play_leave", { token: late.token });
  await ask("play_leave", { token: witness.token });
  await ask("play_leave", { token: other.token });
  const sleep = await ask("sleep", { token, minutes: 2 });
  const warned = await look(token);
  expect(warned.look.deliveries).toMatchObject([{ ...balance, dueSoon: true }]);
  expect(sleep.items).toContainEqual(
    expect.objectContaining({
      private: true,
      category: "delivery",
      text: expect.stringContaining("is due soon. You still owe 3."),
    }),
  );
  expect(warned.items).not.toContainEqual(expect.objectContaining({ category: "delivery" }));
  await ask("sleep", { token, minutes: 2 });
  expect((await look(token)).look.deliveries).toBeUndefined();
  const recap = await ask("play_recap", { token });
  expect(recap.latest).toContainEqual(
    expect.objectContaining({
      private: true,
      category: "delivery",
      text: expect.stringContaining("was broken at 300000."),
    }),
  );
});
