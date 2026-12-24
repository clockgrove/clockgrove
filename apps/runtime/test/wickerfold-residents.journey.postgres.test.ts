// test-tier: 1
// test-seconds: 60
// test-claim: over /mcp, a visitor to Wickerfold finds a plot its grower watered that morning, is
//  helped by a willing grower, has its offers taken or declined, and takes one a grower made
// test-reason: a village of growers working a real day to one o'clock takes about a minute to pass
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { HOUR, STILE, serving, wickerfold } from "./wickerfold-world.js";

it("answers a visitor to Wickerfold: growers who tended their plots unasked help, trade and offer by their own interests", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-residents-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, wickerfold, path.join(directory, "games"));
    await serve("provision", async (world, call) => {
      // A busy morning takes more than one call to pass.
      const advance = async (throughMs: number): Promise<void> => {
        const response = await fetch(world.clock.advance, {
          method: "POST",
          headers: {
            authorization: `Bearer ${world.owner.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...world.scope, throughMs }),
        });
        const { complete } = (await response.json()) as { complete: boolean };
        if (!complete) return advance(throughMs);
      };
      const { token, personaId } = (await call("shared_join")).value;
      const commons = async (args: Record<string, unknown>) =>
        (await call("shared_commons", { token, ...args })).value.outcome;
      const read = async (args: Record<string, unknown> = {}) =>
        (await call("shared_plot", { token, ...args })).value;
      const done = { status: "committed", placeId: "wick.village", text: "Done." };

      expect((await read()).growers[0]).toEqual({
        id: "wick.plot-ansel",
        name: "Ansel's moonmarrow plot on Millbrook Row",
        placeId: "wick.village",
        growerId: "wick.ansel",
      });
      expect(await commons({ kind: "plot-claim", plotId: STILE })).toEqual(done);
      expect(await commons({ kind: "plot-water", plotId: STILE, quantity: 10 })).toEqual(done);
      const allow = (id: string, uses: string[]) =>
        commons({ kind: "plot-allow", plotId: STILE, personaId: id, uses });
      // A grower helps only as it is willing to.
      expect(await allow("wick.dellis", ["water"])).toMatchObject({ code: "unwilling" });
      expect(await allow("wick.corwin", ["harvest"])).toMatchObject({
        code: "unwilling",
        reason: "They will help you only to water.",
      });
      expect(await allow("wick.tamsin", ["harvest", "water"])).toEqual(done);

      await advance(7 * HOUR);
      expect(await read({ plotId: "wick.plot-bettany" })).toMatchObject({
        plot: { grower: { name: "Bettany Crake" }, crop: { stage: "seed", food: 0 } },
        report: {
          lines: ["Day 1 06:00 Bettany Crake watered Bettany's quickcress plot with 10 water."],
        },
      });

      // By one o'clock its helper has picked the ripe bed into the visitor's own basket, and a
      // grower short of food has made the visitor an offer.
      await advance(13 * HOUR);
      const noon = await read();
      expect(noon.plot).toMatchObject({
        water: 0,
        food: 3,
        seeds: 4,
        helpers: [{ id: "wick.tamsin", name: "Tamsin Rook", uses: ["harvest", "water"] }],
      });
      expect(noon.offers).toMatchObject([
        {
          from: { id: "wick.sorrel", name: "Sorrel Vane" },
          to: { id: personaId },
          give: { kind: "water", quantity: 3 },
          want: { kind: "food", quantity: 1 },
        },
      ]);
      const offer = (to: string, wantQuantity: number) =>
        commons({
          kind: "trade-offer",
          to,
          give: "food",
          giveQuantity: 1,
          want: "water",
          wantQuantity,
        });
      expect(await offer("wick.corwin", 3)).toEqual(done);
      expect(await offer("wick.dellis", 9)).toEqual(done);
      await advance(13.25 * HOUR);
      expect(await commons({ kind: "trade-accept", tradeId: noon.offers[0].id })).toEqual(done);
      const answered = await read();
      expect(answered.plot).toMatchObject({ water: 6, food: 1 });
      expect(answered.offers).toEqual([]);
      expect(answered.report.lines).toEqual([
        "Day 1 08:00 the Stile bed reached sprout.",
        "Day 1 12:00 the Stile bed ripened, yielding 3 food.",
        "Day 1 12:25 3 food moved from the Stile bed to the Stile bed basket.",
        "Day 1 12:25 Tamsin Rook gathered 3 seed from the Stile bed.",
        "Day 1 12:40 Sorrel Vane offered you 3 water for 1 food.",
        "Day 1 13:10 Dellis Marhew declined a trade offered by you.",
        "Day 1 13:10 1 food moved from the Stile bed basket to a store out of sight.",
        "Day 1 13:10 3 water moved from a store out of sight to the Stile bed watering can.",
        "Day 1 13:10 Corwin Ashby traded with you.",
        "Day 1 13:15 3 water moved from a store out of sight to the Stile bed watering can.",
        "Day 1 13:15 1 food moved from the Stile bed basket to a store out of sight.",
        "Day 1 13:15 You traded with Sorrel Vane.",
      ]);
    });
  });
});
