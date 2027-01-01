// test-tier: 1
// test-seconds: 10
// test-reason: Exercise separate installations of the same shop through the Worker and PostgreSQL.
// test-claim: Two worlds refuse each other's stock tags and accept their own at the same price.
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("keeps shop quotes private to each installation", async ({ onTestFinished }) => {
  const { call, world } = await (await guestWorlds(onTestFinished))(
    "quotes",
    true,
    resolve(import.meta.dirname, "../../../worlds/tallowmere"),
  );
  const town = (await call("play_join")).value;
  const own = (await call("play_start", { token: town.token, key: "other" })).value;
  expect(own.world.worldId).not.toBe(world.scope.worldId);
  const shop = async (token: string) => {
    await call("go", { token, exit: "yard" });
    const purseId = "tallowmere.purse",
      goodsId = "tallowmere.hamper";
    for (const thingId of [purseId, goodsId])
      expect((await call("carry", { token, act: "pickup", thingId })).value.outcome.status).toBe(
        "committed",
      );
    const { stockId, stockTag, unitPrice } = (await call("play_look", { token })).value.look
      .quotes[0];
    expect([stockId, unitPrice]).toEqual(["tallowmere.barrels", 6]);
    return {
      tag: stockTag as string,
      buy: async (tag: string) =>
        (
          await call("play_act", {
            token,
            action: { kind: "shop-buy", stockId, stockTag: tag, unitPrice, purseId, goodsId },
          })
        ).value.outcome,
    };
  };
  const first = await shop(town.token),
    second = await shop(own.token);
  expect(first.tag).not.toBe(second.tag);
  for (const [here, there] of [
    [first, second],
    [second, first],
  ] as const) {
    expect(await here.buy(there.tag)).toMatchObject({
      status: "refused",
      reason: "The stock or price changed. The posted price is now 6 coin.",
    });
    expect(await here.buy(here.tag)).toMatchObject({ status: "committed" });
  }
});
