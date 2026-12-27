// test-tier: 0
// test-seconds: 12
// test-claim: A guest sets oak aside in Tallowmere and hears why barrels cost more, earns wages, sells, pays rent and buys at a fresh quote.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode } from "@clockgrove/contracts";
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
      expect(await quotes()).toBeUndefined();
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
      const pickup=async(thingId:string)=>{
        const {outcome}=(await call("shared_carry",{token,act:"pickup",thingId})).value;
        expect(outcome,outcome?.reason).toMatchObject({status:"committed"});
      };
      await pickup(purseId);
      await pickup(hamper);
      const buy = async () => {
        const [{ stockId, unitPrice, stockTag }] = await quotes();
        return { kind: "shop-buy", purseId, goodsId: hamper, stockId, unitPrice, stockTag };
      };
      const cheap = await buy();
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
      const pay = async (action: object, status = "committed") => {
        const { value } = await call("play_act", { token, action });
        expect(value.outcome,value.outcome?.reason).toMatchObject({ status });
        return value.outcome;
      };
      const balance = async (coins: number, barrels: number) => {
        expect((await look()).counted).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: purseId, count: coins }),
            expect.objectContaining({ id: hamper, count: barrels }),
          ]),
        );
      };
      expect((await pay(cheap, "refused")).reason).toContain("9 coin");
      await balance(10, 0);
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
      await pay({ kind: "shop-work", offerId: "cut", purseId, goodsId, unitPrice: 6 });
      await balance(16, 0);
      await pay({ kind: "shop-sell", offerId: "log", purseId, goodsId, unitPrice: 5 });
      await balance(21, 0);
      expect((await look()).saleStories).toEqual([
        { id: "tallowmere.cooper", words: "I bought one oak for 5 coin." },
      ]);
      await pay({ kind: "shop-rent", offerId: "loft", purseId, unitPrice: 3 });
      await balance(18, 0);
      const dear = await buy();
      await pay(dear);
      await balance(9, 1);
      expect((await pay(dear, "refused")).reason).toContain("9 coin");
      await balance(9, 1);
      await pay(await buy());
      await balance(0, 2);
      expect(await quotes()).toBeUndefined();
      expect((await look()).saleStories).toEqual([
        { id: "tallowmere.cooper", words: "I sold one barrel for 9 coin." },
      ]);
      const journal = journalOf({ world, fixture: undefined });
      const sql = async (query: string) =>
        JSON.parse(await database.psqlQuery(fixture.tools, fixture.environment, query));
      const payments = await sql(`SELECT jsonb_agg(payload->'fact' ORDER BY journal_position)
         FROM clockgrove.events WHERE event_type='visitor.commons' AND payload->'fact'->>'action' LIKE 'shop-%'`);
      const piles =
        (await sql(`SELECT jsonb_object_agg(row_key,value) FROM clockgrove.partition_state_rows
         WHERE collection='thing' AND row_key IN ('tallowmere.till','tallowmere.store','tallowmere.barrels')`)) as Record<
          string,
          never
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
        { action: "shop-work", unitPrice: 6, goodsId },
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
    });
  });
});
