// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A visitor spends the offered quote without a listed till and the seller receives the coins.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { packWith } from "./private-world-undo-fixture.js";
import { serving } from "./wickerfold-world.js";

it("pays the seller from a visitor quote without a listed till", async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "till-free-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const pack = await packWith(join(import.meta.dirname, "../../../worlds/tallowmere"), directory, {
    behavior: ({ policy }) => {
      const listing = policy.shops.listings[0];
      delete listing.tillId;
      policy.ownership = {
        schemaVersion: 1,
        belongings: [
          {
            objectId: "tallowmere.till",
            owner: { kind: "character", objectId: "tallowmere.cooper" },
          },
        ],
      };
    },
  });
  const worker = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(directory, "games"));
    await serve("provision", async (_world, call) => {
      const { token } = (await call("shared_join")).value;
      await call("shared_go", { token, exit: "yard" });
      const purseId = "tallowmere.purse",
        goodsId = "tallowmere.hamper";
      for (const thingId of [purseId, goodsId]) {
        const { outcome } = (await call("shared_carry", { token, act: "pickup", thingId })).value;
        expect(outcome).toMatchObject({ status: "committed" });
      }
      const { look, may } = (await call("play_look", { token })).value;
      expect(look.quotes).toMatchObject([
        { stockId: "tallowmere.barrels", unitPrice: 6, stockTag: expect.any(String) },
      ]);
      const { stockId, unitPrice, stockTag } = look.quotes[0];
      const action = { kind: "shop-buy", stockId, unitPrice, stockTag, purseId, goodsId };
      expect(may.act).toContainEqual(action);
      const { value } = await call("play_act", { token, action });
      expect(value.outcome, value.outcome?.reason).toMatchObject({ status: "committed" });
      expect(value.look.counted).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: purseId, count: 4 }),
          expect.objectContaining({ id: goodsId, count: 1 }),
        ]),
      );
      const row = await database.psqlQuery(
        fixture.tools,
        fixture.environment,
        `SELECT value FROM clockgrove.partition_state_rows WHERE collection='thing' AND row_key='tallowmere.till'`,
      );
      expect(decodeCanonicalNode(JSON.parse(row))).toMatchObject({
        resource: { kind: "coin", quantity: 21 },
      });
    });
  });
});
