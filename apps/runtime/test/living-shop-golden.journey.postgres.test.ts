// test-tier: 1
// test-seconds: 28
// test-claim: Selling split oak and buying a barrel with a salted quote replay as a win in another private world.
// test-reason: Runs the recorded and replayed games through guest MCP with PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { eventClient, guestWorlds } from "./guest-shared-world.js";
import { packWith } from "./private-world-undo-fixture.js";

const { goldenSteps, play } = await import(
  new URL("../../../packages/world-toolchain/src/golden.mjs", import.meta.url).href
);

it("replays a sale and a quoted purchase in a fresh world", async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "shop-win-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const purseId = "tallowmere.purse";
  const hamper = "tallowmere.hamper";
  const pack = await packWith(join(import.meta.dirname, "../../../worlds/tallowmere"), directory, {
    clock: (clock) => {
      clock.time = "play";
    },
    visitors: (policy) => {
      policy.games = [
        {
          id: "market",
          name: "Market",
          about: "Buy a barrel.",
          players: { min: 1, max: 1 },
          start: { on: "world" },
          endings: [
            {
              id: "paid",
              name: "Paid",
              how: "Pay the cooper.",
              says: "Sold.",
              result: "win",
              when: { is: "amount", thing: hamper, atLeast: 1 },
            },
          ],
        },
      ];
    },
  });
  const start = await guestWorlds(onTestFinished);
  const { world, call } = await start("market", true, pack);
  const calls: object[] = [];
  async function run(name: string, input: Record<string, unknown>) {
    const { error, value } = await call(name, input);
    expect(error, JSON.stringify(value.error)).toBe(false);
    calls.push({ name, input, answer: value });
    return value;
  }
  const { token } = await run("play_start", { entry: "one", time: "play" });
  async function act(action: object) {
    const value = await run("play_act", { token, action });
    expect(value.outcome, value.outcome?.reason).toMatchObject({ status: "committed" });
    return value;
  }
  await act({ kind: "go", exit: "yard" });
  const { outcome } = await act({ kind: "amount-divide", objectId: "tallowmere.oak", quantity: 2 });
  for (const thingId of [purseId, hamper, outcome.thingId])
    await act({ kind: "carry", act: "pickup", thingId });
  await act({ kind: "shop-sell", offerId: "log", unitPrice: 5, purseId, goodsId: outcome.thingId });
  const { may } = await run("play_look", { token });
  const purchase = may.act.find(
    (a: { kind: string; goodsId: string }) => a.kind === "shop-buy" && a.goodsId === hamper,
  );
  expect(purchase).toMatchObject({ stockTag: expect.any(String), purseId });
  await act(purchase);
  expect((await run("play_games", { token })).ended[0].players[0].result).toBe("win");
  const saved = JSON.stringify(goldenSteps({ calls }));
  expect(saved).not.toContain(purchase.stockTag);
  const { client } = eventClient("guest");
  await client.connect(new StreamableHTTPClientTransport(new URL(world.origin + "/mcp")));
  try {
    const tags = new Set<string>();
    const result = await play(
      client,
      JSON.parse(saved),
      undefined,
      (answer: { look?: { quotes?: { stockTag: string }[] } }) => {
        for (const quote of answer.look?.quotes ?? []) tags.add(quote.stockTag);
      },
    );
    expect(result.failure).toBeUndefined();
    expect(result.ending.players[0].result).toBe("win");
    expect(tags.size).toBeGreaterThan(0);
    expect(tags.has(purchase.stockTag)).toBe(false);
  } finally {
    await client.close();
  }
});
