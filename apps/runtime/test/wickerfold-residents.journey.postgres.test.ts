// test-tier: 1
// test-seconds: 90
// test-claim: over /mcp, a visitor to Wickerfold finds a plot its grower watered that morning, is
//  helped by a willing grower asked in its own words, has its offers taken or declined, and takes
//  one a grower made in its own words
// test-reason: a village of growers working a real day to one o'clock takes about a minute to pass
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { HOUR, STILE, serving, wickerfold } from "./wickerfold-world.js";

// The guest's own words, and the act each becomes with the model stubbed; "*" is the first listed.
const ASK = "Tamsin, would you water and pick my bed?";
const PICK = "Corwin, would you pick my bed?";
const TAKE = "Done, Ansel: a bite of food for your three water.";
const refereeScript = {
  // Of clear, harvest, plant and water, all of which Tamsin is willing to do.
  [ASK]: {
    kind: "act",
    act: { kind: "plot-allow", plotId: STILE, personaId: "wick.tamsin" },
    answers: { first: "no", a0_1: "yes", a0_2: "no", a0_3: "yes" },
  },
  // Corwin is willing only to water, so that is all the words are asked about.
  [PICK]: {
    kind: "act",
    act: { kind: "plot-allow", plotId: STILE, personaId: "wick.corwin" },
    answers: { first: "no" },
  },
  [TAKE]: { kind: "act", act: { kind: "trade-accept", tradeId: "*" } },
} as const;

it("answers a visitor to Wickerfold: growers who tended their plots unasked help, trade and offer by their own interests", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-residents-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(
      fixture,
      workerScript,
      wickerfold,
      path.join(directory, "games"),
      undefined,
      refereeScript,
    );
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
      const { token, personaId } = (await call("play_join")).value;
      const commons = async (args: Record<string, unknown>) =>
        (await call("action", { token, ...args })).value.outcome;
      const read = async (args: Record<string, unknown> = {}) =>
        (await call("plot", { token, ...args })).value;
      const done = (text: string) => ({
        status: "committed",
        changeNumber: expect.any(String),
        revision: expect.any(String),
        placeId: "wick.village",
        text,
      });

      expect((await read()).growers[0]).toEqual({
        id: "wick.plot-ansel",
        name: "Ansel's moonmarrow plot on Millbrook Row",
        placeId: "wick.village",
        growerId: "wick.ansel",
      });
      expect(await commons({ kind: "plot-claim", plotId: STILE })).toEqual(
        done("You claimed the Stile bed."),
      );
      expect(await commons({ kind: "plot-water", plotId: STILE, quantity: 10 })).toEqual(
        done("You watered the Stile bed with 10 water."),
      );
      const allow = (id: string, uses: string[]) =>
        commons({ kind: "plot-allow", plotId: STILE, personaId: id, uses });
      // A grower helps only as it is willing to.
      expect(await allow("wick.dellis", ["water"])).toMatchObject({ code: "unwilling" });
      expect(await allow("wick.corwin", ["harvest"])).toMatchObject({
        code: "unwilling",
        reason: "They will help you only to water.",
      });
      const say = async (text: string) => (await call("attempt", { token, text })).value.outcome;
      expect(await say(PICK)).toMatchObject({
        status: "refused",
        code: "no-effect",
        reason: expect.stringContaining("which of water they may do"),
      });
      const permission = "You allowed Tamsin Rook to harvest and water the Stile bed.";
      expect(await say(ASK)).toMatchObject({
        text: permission,
        status: "committed",
        ruling: { act: { personaId: "wick.tamsin", uses: "harvest,water" } },
      });

      expect(await allow("wick.tamsin", ["water", "harvest"])).toEqual(done(permission));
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
          from: { id: "wick.ansel", name: "Ansel Frith" },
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
      expect(await offer("wick.corwin", 3)).toEqual(done("You offered 1 food for 3 water."));
      expect(await offer("wick.dellis", 9)).toEqual(done("You offered 1 food for 9 water."));
      await advance(13.5 * HOUR);
      expect(await say(TAKE)).toMatchObject({
        text: "You traded 1 food for 3 water.",
        status: "committed",
        ruling: { act: { kind: "trade-accept", tradeId: noon.offers[0].id } },
      });
      const answered = await read();
      expect(answered.plot).toMatchObject({ water: 6, food: 1 });
      expect(answered.offers).toEqual([]);
      expect(answered.report.lines).toEqual([
        "Day 1 08:00 the Stile bed reached sprout.",
        "Day 1 12:00 the Stile bed ripened, yielding 3 food.",
        "Day 1 12:15 3 food moved from the Stile bed to the Stile bed basket.",
        "Day 1 12:15 Tamsin Rook gathered 3 seed from the Stile bed.",
        "Day 1 12:30 Ansel Frith offered you 3 water for 1 food.",
        "Day 1 13:30 1 food moved from the Stile bed basket to a store out of sight.",
        "Day 1 13:30 3 water moved from a store out of sight to the Stile bed watering can.",
        "Day 1 13:30 Corwin Ashby traded with you.",
        "Day 1 13:30 Dellis Marhew declined a trade offered by you.",
        "Day 1 13:30 3 water moved from a store out of sight to the Stile bed watering can.",
        "Day 1 13:30 1 food moved from the Stile bed basket to a store out of sight.",
        "Day 1 13:30 You traded with Ansel Frith.",
      ]);
    });
  });
});
