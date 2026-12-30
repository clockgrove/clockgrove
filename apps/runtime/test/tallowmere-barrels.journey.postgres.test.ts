// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: A guest sets oak aside in Tallowmere and hears why barrels cost more, earns wages, sells, pays rent and buys at a fresh quote.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { journalOf } from "./guest-shared-world.js";
import { serving } from "./wickerfold-world.js";

it("hears the cooper blame oak and the sawyer blame the cooper", { timeout: 300_000 }, async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "tallowmere-barrels-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const worker = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(
      fixture,
      worker,
      path.resolve(import.meta.dirname, "../../../worlds/tallowmere"),
      path.join(directory, "games"),
    );
    await serve("provision", async (world, call) => {
      const { token } = (await call("shared_join")).value;
      const look = async () => (await call("shared_look", { token })).value;
      const quotes = async () => (await look()).quotes;
      const square = await look();
      expect(square.quotes).toBeUndefined();
      expect(square.shopOffers).toBeUndefined();
      await call("shared_go", { token, exit: "yard" });
      const stock = { stockId: "tallowmere.barrels", money: "coin", stockTag: expect.any(String) };
      expect(await quotes()).toEqual([
        {
          ...stock,
          unitPrice: 6,
          speakers: [
            { id: "tallowmere.cooper", reason: "I have enough supplies at the usual price." },
          ],
        },
      ]);
      const purseId = "tallowmere.purse",
        hamper = "tallowmere.hamper";
      const pickup = async (thingId: string) => {
        const { outcome } = (await call("shared_carry", { token, act: "pickup", thingId })).value;
        expect(outcome, outcome?.reason).toMatchObject({ status: "committed" });
      };
      await pickup(purseId);
      await pickup(hamper);
      const buy = (quote: { stockId: string; unitPrice: number; stockTag: string }) => {
        const { stockId, unitPrice, stockTag } = quote;
        return { kind: "shop-buy", purseId, goodsId: hamper, stockId, unitPrice, stockTag };
      };
      const cheap = buy((await call("play_look", { token })).value.look.quotes[0]);
      expect(cheap.stockTag).not.toBe(
        createHash("sha256")
          .update(canonicalBytes([cheap.stockId, 2]))
          .digest("hex"),
      );
      const divided = (
        await call("shared_commons", {
          token,
          kind: "amount-divide",
          objectId: "tallowmere.oak",
          quantity: 2,
        })
      ).value.outcome;
      expect(divided).toMatchObject({ status: "committed" });
      expect(await quotes()).toEqual([
        {
          ...stock,
          unitPrice: 9,
          speakers: [
            {
              id: "tallowmere.cooper",
              reason:
                "It's the oak. I've barely a log left, and I doubt the next raft will come this week.",
            },
            {
              id: "tallowmere.sawyer",
              reason:
                "It's the cooper. He knows the raft is due at dawn, but he wants another coin.",
            },
          ],
        },
      ]);
      const pay = async (action: object, coins: number, barrels: number, status = "committed") => {
        const { value } = await call("play_act", { token, action });
        expect(value.outcome, value.outcome?.reason).toMatchObject({ status });
        expect(value.look.counted).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: purseId, count: coins }),
            expect.objectContaining({ id: hamper, count: barrels }),
          ]),
        );
        expect(JSON.stringify(value)).not.toMatch(/tallowmere\.(till|store)\b/);
        return value;
      };
      expect((await pay(cheap, 10, 0, "refused")).outcome.reason).toContain("9 coin");
      const goodsId = divided.thingId;
      await pickup(goodsId);
      const posted = await look();
      expect(posted.shopOffers).toEqual([
        {
          residentId: "tallowmere.cooper",
          offerId: "cut",
          purpose: "wages",
          name: "Cut oak for staves",
          goods: "oak",
          unitPrice: 6,
          money: "coin",
        },
        {
          residentId: "tallowmere.cooper",
          offerId: "log",
          purpose: "purchase",
          name: "Oak log",
          goods: "oak",
          unitPrice: 5,
          money: "coin",
        },
        {
          residentId: "tallowmere.cooper",
          offerId: "loft",
          purpose: "rent",
          name: "Loft rent",
          unitPrice: 3,
          money: "coin",
        },
      ]);
      await pay(
        { kind: "shop-work", offerId: "log", purseId, goodsId, unitPrice: 5 },
        10,
        0,
        "refused",
      );
      await pay({ kind: "shop-work", offerId: "cut", purseId, goodsId, unitPrice: 6 }, 16, 0);
      await pay({ kind: "shop-sell", offerId: "log", purseId, goodsId, unitPrice: 5 }, 21, 0);
      expect((await look()).saleStories).toEqual([
        { id: "tallowmere.cooper", words: "I bought one oak log for 5 coins." },
      ]);
      const rent = await pay({ kind: "shop-rent", offerId: "loft", purseId, unitPrice: 3 }, 18, 0);
      const dear = buy(rent.look.quotes[0]);
      const first = await pay(dear, 9, 1);
      expect((await pay(dear, 9, 1, "refused")).outcome.reason).toContain("9 coin");
      await pay(buy(first.look.quotes[0]), 0, 2);
      const soldOut = await look();
      expect(soldOut.quotes).toBeUndefined();
      expect(soldOut.saleStories).toEqual([
        { id: "tallowmere.cooper", words: "I sold one barrel for 9 coins." },
      ]);
      const other = (await call("shared_join")).value;
      await call("shared_go", { token: other.token, exit: "yard" });
      for (const thingId of [purseId, hamper]) {
        expect(
          (await call("shared_carry", { token, act: "drop", thingId })).value.outcome,
        ).toMatchObject({ status: "committed" });
        expect(
          (
            await call("shared_commons", {
              token: other.token,
              kind: "own-claim",
              objectId: thingId,
            })
          ).value.outcome,
        ).toMatchObject({ status: "refused", code: "not-yours" });
      }
      const journal = journalOf({ world, fixture: undefined });
      const sql = async (query: string) =>
        JSON.parse(await database.psqlQuery(fixture.tools, fixture.environment, query));
      const payments = await sql(`SELECT jsonb_agg(payload->'fact' ORDER BY journal_position)
         FROM clockgrove.events WHERE event_type='visitor.commons' AND payload->'fact'->>'action' LIKE 'shop-%'`);
      const piles =
        (await sql(`SELECT jsonb_object_agg(row_key,value) FROM clockgrove.partition_state_rows
         WHERE collection='thing' AND row_key IN ('tallowmere.till','tallowmere.store','tallowmere.barrels')`)) as Record<
          string,
          unknown
        >;
      expect(
        Object.fromEntries(
          Object.entries(piles).map(([id, row]) => [id, decodeCanonicalNode(row)]),
        ),
      ).toMatchObject({
        "tallowmere.till": { resource: { quantity: 25 } },
        "tallowmere.store": { resource: { quantity: 2 } },
        "tallowmere.barrels": { resource: { quantity: 0 } },
      });
      expect(payments).toMatchObject([
        { action: "shop-work", unitPrice: 6, goodsId, receipt: { objectId: purseId, by: "trade" } },
        { action: "shop-sell", unitPrice: 5, goodsId },
        { action: "shop-rent", unitPrice: 3 },
        ...Array(2).fill({
          action: "shop-buy",
          unitPrice: 9,
          purseId,
          tillId: "tallowmere.till",
          goodsId: hamper,
          residentGoodsId: "tallowmere.barrels",
        }),
      ]);
      await journal.replays();
      // Perception catch-up follows the command. Count both residents, including the nearby sawyer.
      await expect
        .poll(() =>
          sql(`SELECT coalesce(jsonb_agg(c.actor_id),'[]') FROM clockgrove.cognitive_events c
        JOIN clockgrove.events e ON e.event_id=c.payload->>'sourceEventId'
        WHERE c.event_type='EpisodeRecorded' AND e.payload->'fact'->>'action' IN ('shop-buy','shop-sell')`),
        )
        .toEqual(["tallowmere.cooper", "tallowmere.cooper", "tallowmere.cooper"]);
    });
  });
});
