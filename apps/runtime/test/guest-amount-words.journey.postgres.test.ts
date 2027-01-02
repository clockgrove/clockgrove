// test-tier: 1
// test-seconds: 46
// test-claim: Play resolves omitted amounts by act, reports the quantity and honours numbers and all.
// test-reason: Read the can, crop and journal through the Wickerfold runtime with PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { act, blanks, digits } from "./guest-word-case.js";
import { STILE, wickerfold } from "./wickerfold-world.js";

const bed = { plotId: STILE };
const water = (amount: number) => act("plot-water", bed, blanks(digits(0, amount, 2)));

it("resolves omitted amounts through play and reports what was used", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const world = await start("garden", true, wickerfold, {
    refereeScript: {
      "water the bed": act("plot-water", bed, { first: "none", a0_1: "none" }),
      "Bettany, my water for four cress?": act(
        "trade-offer",
        { to: "wick.bettany", give: "water", want: "food" },
        { first: "none", a0_1: "none", ...digits(1, 4, String(Number.MAX_SAFE_INTEGER).length) },
      ),
    },
  });
  const { call } = world;
  const { token } = (await call("play_join")).value;
  await call("plot-claim", { token, ...bed });
  const plot = async () => (await call("plot", { token })).value.plot;
  expect(await plot()).toMatchObject({ water: 10, crop: { wetness: 0 } });
  const { head } = journalOf(world);
  const before = await head();
  const trade = await call("play_act", { token, words: "Bettany, my water for four cress?" });
  expect(trade.value.outcome).toMatchObject({
    status: "refused",
    code: "no-effect",
    reason: expect.stringContaining("how many units of water to give"),
  });
  expect(await head()).toEqual(before);
  const poured = await call("play_act", { token, words: "water the bed" });
  expect(poured.value.outcome).toMatchObject({
    status: "committed",
    text: "You watered the Stile bed with 10 water.",
    ruling: { act: { kind: "plot-water", quantity: 10 } },
  });
  expect(await plot()).toMatchObject({ water: 0, crop: { wetness: 5000 } });
});

it("keeps explicit amounts and all of the remaining water", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("green", true, wickerfold, {
    refereeScript: {
      "water the bed with two": water(2),
      "pour all the water on the bed": act("plot-water", bed, { first: "8" }),
    },
  });
  const { token } = (await call("play_join")).value;
  await call("plot-claim", { token, ...bed });
  for (const [words, quantity] of [
    ["water the bed with two", 2],
    ["pour all the water on the bed", 8],
  ] as const) {
    expect((await call("play_act", { token, words })).value.outcome).toMatchObject({
      status: "committed",
      ruling: { act: { kind: "plot-water", quantity } },
    });
  }
  expect((await call("plot", { token })).value.plot.water).toBe(0);
});
