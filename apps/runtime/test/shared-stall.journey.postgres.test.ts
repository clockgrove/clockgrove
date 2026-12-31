// test-tier: 1
// test-seconds: 45
// test-claim: An absent stallholder returns to proceeds.
// test-reason: The play tools share a Worker clock and journal with resident decisions.
import { expect, it, onTestFinished } from "vitest";
import { market } from "./shared-world.js";

it.each([true, false])("returns to a sale (station %s)", async (station) => {
  const { play, act, token, invitation, goodsId, purseId } = await market(station, onTestFinished);
  const ben = await play("play_join", { invitation, name: "Ben" });
  for (const thingId of [goodsId, purseId]) {
    await act({ kind: "carry", act: "pickup", thingId });
    await act({
      kind: "amount-give",
      objectId: thingId,
      quantity: thingId === goodsId ? 1 : 5,
      to: "beacon.master",
    });
    await act({ kind: "own-claim", objectId: thingId });
    await act({ kind: "carry", act: "drop", thingId });
  }
  await act({ kind: "stall-post", stockId: goodsId, tillId: purseId, unitPrice: 3 });
  await play("play_leave", { token });
  await act({ kind: "sleep", minutes: 20 }, ben.token);
  const back = await play("play_join", { token });
  expect(back.away?.lines).toContain(
    "Day 1 00:15 Your stall sold 1 " +
      (station ? "filter to Keeper for 3 ration credits." : "candle to Keeper for 3 pennies."),
  );
  expect(
    (await act({ kind: "carry", act: "pickup", thingId: purseId })).look.counted,
  ).toContainEqual(expect.objectContaining({ id: purseId, count: 10 }));
});
