// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: A visitor must refresh a quote after a change and reversal in price or stock.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { journalOf } from "./guest-shared-world.js";
import { packWith } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";

it("refuses restored prices and stock before moving either payment leg", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "quote-history-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  // Let a visitor split and rejoin the posted pile as well as the cooper's supplies.
  const pack = await packWith(
    path.resolve(import.meta.dirname, "../../../worlds/tallowmere"),
    directory,
    {
      visitors: ({ mobility }) => {
        mobility.bindings = mobility.bindings.filter(
          ({ scopeId }: { scopeId: string }) => scopeId !== "tallowmere.barrels",
        );
      },
    },
  );
  const worker = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, path.join(directory, "games"));
    await serve("provision", async (world, call) => {
      const { token } = (await call("shared_join")).value;
      await call("shared_go", { token, exit: "yard" });
      const purseId = "tallowmere.purse",
        goodsId = "tallowmere.hamper";
      const look = async () => (await call("play_look", { token })).value;
      const original = (await look()).look.quotes[0];
      for (const thingId of [purseId, goodsId]) {
        expect(
          (await call("shared_carry", { token, act: "pickup", thingId })).value.outcome.status,
        ).toBe("committed");
      }
      const offer = async () => {
        const { look: scene, may } = await look();
        const { stockId, stockTag, unitPrice } = scene.quotes[0];
        const action = { kind: "shop-buy", stockId, stockTag, unitPrice, purseId, goodsId };
        expect(may.act).toContainEqual(action);
        return action;
      };
      const first = await offer();
      expect(first).toMatchObject({ stockTag: original.stockTag, unitPrice: 6 });
      const attempt = async (action: typeof first, price?: number) => {
        const { value } = await call("play_act", { token, action });
        if (price)
          expect(value.outcome).toMatchObject({
            status: "refused",
            reason: `The stock or price changed. The posted price is now ${price} coin.`,
          });
        else expect(value.outcome).toMatchObject({ status: "committed" });
        expect(value.look.counted).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: purseId, count: price ? 10 : 4 }),
            expect.objectContaining({ id: goodsId, count: price ? 0 : 1 }),
          ]),
        );
      };
      for (const [objectId, quantity, price] of [
        ["tallowmere.oak", 2, 9],
        ["tallowmere.barrels", 1, 6],
      ] as const) {
        const stale = await offer();
        const split = (
          await call("shared_commons", { token, kind: "amount-divide", objectId, quantity })
        ).value.outcome;
        expect(split, split.reason).toMatchObject({ status: "committed" });
        await attempt(stale, price);
        const joined = (
          await call("shared_commons", {
            token,
            kind: "amount-join",
            objectId: split.thingId,
            withObjectId: objectId,
          })
        ).value.outcome;
        expect(joined, joined.reason).toMatchObject({ status: "committed" });
        await attempt(stale, 6);
        const fresh = await offer();
        expect(fresh.unitPrice).toBe(6);
        expect(fresh.stockTag).not.toBe(stale.stockTag);
      }
      await attempt(await offer());
      await journalOf({ world, fixture: undefined }).replays();
    });
  });
});
