// test-tier: 1
// test-seconds: 45
// test-claim: A losing seller explains the change, buyers pay the voted rate within quota.
// test-reason: The play tools share a Worker clock and journal with resident decisions.
import { expect, it, onTestFinished } from "vitest";
import { market } from "./shared-world.js";

it.each([true, false])(
  "settles the community price and accounts for sales (station %s)",
  async (station) => {
    const { play, act, token, invitation, goodsId, purseId } = await market(
      station,
      onTestFinished,
    );
    const join = (name: string) => play("play_join", { invitation, name });
    const ben = await join("Ben");
    const cara = await join("Cara");
    for (const thingId of [goodsId, purseId]) await act({ kind: "carry", act: "pickup", thingId });
    const buy = async (price: number, remaining: number) => {
      const { look } = await play("play_look", { token });
      const quote = look.quotes?.find((q: { stockId: string }) => q.stockId === "beacon.stock");
      expect(quote, JSON.stringify(look.quotes)).toMatchObject({ unitPrice: price, remaining });
      const { stockId, unitPrice, stockTag } = quote;
      return play("play_act", {
        token,
        action: { kind: "shop-buy", stockId, unitPrice, stockTag, goodsId, purseId },
      });
    };
    const proposal = (await act({ kind: "propose", settingId: "rate", optionId: "low" })).look
      .proposals[0];
    expect(proposal).toMatchObject({ closesAt: "340000", needed: 2, eligible: true });
    await act({ kind: "vote", proposalId: proposal.id, choice: "yes" }, ben.token);
    await play("play_leave", { token: cara.token });
    await play("play_leave", { token: ben.token });
    await act({ kind: "sleep", minutes: 1 });
    expect((await play("play_look", { token })).look.proposals).toEqual([
      { ...proposal, yes: 2, no: 1 },
    ]);
    expect((await buy(4, 2)).look.counted).toContainEqual(
      expect.objectContaining({ id: purseId, count: 8 }),
    );
    await act({ kind: "sleep", minutes: 3 });
    expect((await buy(2, 1)).look.counted).toContainEqual(
      expect.objectContaining({ id: purseId, count: 6 }),
    );
    expect((await buy(3, 0)).outcome).toMatchObject({
      status: "refused",
      reason: "Your limit renews at 3600000 world milliseconds.",
    });
    expect(
      (await act({ kind: "talk", personId: "beacon.master", text: "Why has the price gone up?" }))
        .outcome.reply.text,
    ).toBe("I have to pay more to replace my supplies.");
    expect(
      (await act({ kind: "talk", personId: "beacon.master", text: "How did you vote and why?" }))
        .outcome.reply.text,
    ).toBe(
      "I voted no on Price — Lower. " +
        (station ? "I lose two ration credits per filter." : "I lose two pennies per candle."),
    );
  },
);
