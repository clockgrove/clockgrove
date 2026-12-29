// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: The seller explains a quote driven by supply, cost and its own effective belief.
import { expect, it } from "vitest";
import { shopPrice } from "../src/index.js";
import { shop } from "./shop.scenario.js";

it("quotes replacement cost and the cooper's belief only when oak is scarce", async () => {
  async function quote(options: Parameters<typeof shop>[0]) {
    const { template, state } = await shop(options);
    return shopPrice(template.pack.pack.policy, state, "stock");
  }
  expect(await quote({ supply: 2 })).toMatchObject({ unitPrice: 6, cost: 0, premium: 0 });
  expect(await quote({ beliefAt: 1n })).toMatchObject({ unitPrice: 8, cost: 2, premium: 0 });
  expect(await quote({ cost: 4 })).toMatchObject({ unitPrice: 11, cost: 4, premium: 1 });
  expect(await quote({})).toEqual({
    actorId: "cooper",
    stockId: "stock",
    available: 3,
    unitPrice: 9,
    cost: 2,
    premium: 1,
    beliefRef: "scripted:oak",
    reason: "I doubt I can replace this oak.",
  });
});
