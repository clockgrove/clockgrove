// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 26.7
// test-claim: Wickerfold guests trade their plots' food and water with each other and with a grower
//   answering through its own Talk; an offer waits across a restart, a trade one side can no longer
//   deliver moves nothing, and a restart rebuilds the same holdings.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { writeQuietWickerfold } from "../../../packages/simulator/test/fixtures/quiet-wickerfold.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { visitor } from "./guest-shared-world.js";
import {
  advanceWickerfold,
  type Call,
  HAWTHORN,
  HOUR,
  STILE,
  serving,
} from "./wickerfold-world.js";

it("lets Wickerfold guests trade their plots' food and water with each other and with a grower, all or nothing, with offers kept across a restart", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-trades-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  // Growers with no working day, so only what the test sends happens.
  const pack = writeQuietWickerfold(path.join(directory, "pack"));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, await pack, path.join(directory, "games"));
    const done = (text: string) => ({
      status: "committed",
      changeNumber: expect.any(String),
      revision: expect.any(String),
      placeId: "wick.village",
      text,
    });
    const commons = async (call: Call, token: string, args: Record<string, unknown>) =>
      (await call("action", { token, ...args })).value.outcome;
    const plot = async (call: Call, token: string) => {
      const { value } = await call("play_look", { token, plot: {} });
      expect(value).toHaveProperty("plot.offers");
      return value.plot as {
        plot: { water: number; food: number };
        offers: { id: string }[];
      };
    };
    const holdings = async (call: Call, token: string) => {
      const { plot: held } = await plot(call, token);
      return { water: held.water, food: held.food };
    };

    // A and B each claim, water and harvest a quickcress bed, then A makes two offers of the same
    // food: two to B for a water, and two to Bettany, a grower, for three of hers.
    const before = await serve("provision", async (world, call) => {
      const advance = advanceWickerfold(world);
      const a = (await call("play_join")).value;
      const b = (await call("play_join")).value;
      for (const [guest, plotId] of [
        [a, STILE],
        [b, HAWTHORN],
      ] as const) {
        expect(await commons(call, guest.token, { kind: "plot-claim", plotId })).toEqual(
          done(`You claimed the ${plotId === STILE ? "Stile" : "Hawthorn"} bed.`),
        );
        expect(
          await commons(call, guest.token, { kind: "plot-water", plotId, quantity: 4 }),
        ).toEqual(
          done(`You watered the ${plotId === STILE ? "Stile" : "Hawthorn"} bed with 4 water.`),
        );
      }
      await advance(6 * HOUR);
      for (const [guest, plotId] of [
        [a, STILE],
        [b, HAWTHORN],
      ] as const)
        expect(
          await commons(call, guest.token, { kind: "plot-water", plotId, quantity: 4 }),
        ).toEqual(
          done(`You watered the ${plotId === STILE ? "Stile" : "Hawthorn"} bed with 4 water.`),
        );
      await advance(13 * HOUR);
      for (const [guest, plotId] of [
        [a, STILE],
        [b, HAWTHORN],
      ] as const)
        expect(
          await commons(call, guest.token, { kind: "plot-harvest", plotId, quantity: 3 }),
        ).toEqual(
          done(
            `You harvested 3 food and 3 seeds from the ${plotId === STILE ? "Stile" : "Hawthorn"} bed.`,
          ),
        );
      expect(await holdings(call, a.token)).toEqual({ water: 2, food: 3 });
      expect(await holdings(call, b.token)).toEqual({ water: 2, food: 3 });

      const offer = (
        token: string,
        to: string,
        give: string,
        giveQuantity: number,
        want: string,
        wantQuantity: number,
      ) =>
        commons(call, token, { kind: "trade-offer", to, give, giveQuantity, want, wantQuantity });
      expect(await offer(a.token, b.personaId, "food", 4, "water", 1)).toMatchObject({
        code: "short",
        reason: "You have less than 4 food to give.",
      });
      expect(await offer(a.token, "wick.no-one", "food", 1, "water", 1)).toMatchObject({
        code: "unknown-party",
      });
      expect(await offer(a.token, b.personaId, "food", 2, "water", 1)).toEqual(
        done("You offered 2 food for 1 water."),
      );
      expect(await offer(a.token, "wick.bettany", "food", 2, "water", 3)).toEqual(
        done("You offered 2 food for 3 water."),
      );
      // An offer is only for the one it is made to; nothing has moved yet.
      const offered = (await plot(call, a.token)).offers;
      expect(offered).toEqual([
        {
          id: expect.stringMatching(/^visitor-offer-\d+$/u),
          from: { id: a.personaId, name: visitor(a.personaId).name },
          to: { id: b.personaId, name: visitor(b.personaId).name },
          give: { kind: "food", quantity: 2 },
          want: { kind: "water", quantity: 1 },
        },
        {
          id: expect.stringMatching(/^visitor-offer-\d+$/u),
          from: { id: a.personaId, name: visitor(a.personaId).name },
          to: { id: "wick.bettany", name: "Bettany Crake" },
          give: { kind: "food", quantity: 2 },
          want: { kind: "water", quantity: 3 },
        },
      ]);
      expect((await plot(call, b.token)).offers).toEqual([offered[0]]);
      const c = (await call("play_join")).value;
      expect(
        await commons(call, c.token, { kind: "trade-accept", tradeId: offered[0]!.id }),
      ).toMatchObject({ code: "not-yours" });
      expect(
        await commons(call, b.token, { kind: "trade-accept", tradeId: offered[1]!.id }),
      ).toMatchObject({ code: "not-yours", reason: "That offer is not made to you." });
      expect(await holdings(call, a.token)).toEqual({ water: 2, food: 3 });
      return {
        a: a.token,
        b: b.token,
        bPersona: b.personaId as string,
        offers: offered.map((entry) => entry.id),
      };
    });

    // After a restart both offers still wait. Bettany accepts hers through her own Talk, so A has
    // too little food left for B's: B's acceptance moves nothing. A withdraws it and offers what
    // remains, which B accepts.
    const [toB, toBettany] = before.offers as [string, string];
    const after = await serve("resume", async (world, call) => {
      expect((await plot(call, before.a)).offers.map((entry) => entry.id)).toEqual(before.offers);
      expect((await plot(call, before.b)).offers.map((entry) => entry.id)).toEqual([toB]);

      const post = async (route: string, fields: object) => {
        const response = await fetch(`${world.origin}${route}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${world.player.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ version: 1, ...world.scope, ...fields }),
        });
        const body = await response.json();
        if (response.status !== 200)
          throw new Error(`${route} ${response.status} ${JSON.stringify(body)}`);
        return body;
      };
      const { sessionId } = decodeConversationSession(
        await post("/v1/runtime/conversations/create", { actorId: "wick.bettany" }),
      );
      const accepted = decodeTalkReceipt(
        await post("/v1/runtime/talk", {
          sessionId,
          messageId: "accept-offer",
          text: `fixture:use world.command ${JSON.stringify({
            type: "trade.accept",
            tradeId: toBettany,
            actorId: "wick.bettany",
            receiveObjectId: "wick.basket-bettany",
          })}`,
        }),
      ).command;
      expect(accepted).toMatchObject({ status: "committed" });
      expect(await holdings(call, before.a)).toEqual({ water: 5, food: 1 });
      // A reads the trade on its return, naming no holder of Bettany's that visitors are not shown.
      const lines = async () =>
        (await call("plot", { token: before.a })).value.report.lines as string[];
      const told = await lines();
      expect(told.join("\n")).not.toMatch(/basket-bettany|can-bettany/u);
      expect(told.slice(-3).map((line) => line.replace(/^Day \d+ \d\d:\d\d /u, ""))).toEqual([
        "2 food moved from the Stile bed basket to a store out of sight.",
        "3 water moved from a store out of sight to the Stile bed watering can.",
        "Bettany Crake traded with you.",
      ]);

      expect(await commons(call, before.b, { kind: "trade-accept", tradeId: toB })).toEqual({
        status: "refused",
        code: "short",
        reason: "They no longer have 2 food to give.",
      });
      expect(await holdings(call, before.a)).toEqual({ water: 5, food: 1 });
      expect(await holdings(call, before.b)).toEqual({ water: 2, food: 3 });
      expect(await commons(call, before.b, { kind: "trade-withdraw", tradeId: toB })).toMatchObject(
        { code: "not-yours" },
      );
      expect(await commons(call, before.a, { kind: "trade-withdraw", tradeId: toB })).toEqual(
        done("You withdrew your offer of 2 food for 1 water."),
      );
      expect(
        await commons(call, before.a, {
          kind: "trade-offer",
          to: before.bPersona,
          give: "food",
          giveQuantity: 1,
          want: "water",
          wantQuantity: 1,
        }),
      ).toEqual(done("You offered 1 food for 1 water."));
      const [last] = (await plot(call, before.b)).offers;
      expect(await commons(call, before.b, { kind: "trade-accept", tradeId: last!.id })).toEqual(
        done("You traded 1 water for 1 food."),
      );
      // A, away while B accepted, reads what moved and who traded.
      expect(
        (await lines()).slice(-3).map((line) => line.replace(/^Day \d+ \d\d:\d\d /u, "")),
      ).toEqual([
        "1 food moved from the Stile bed basket to the Hawthorn bed basket.",
        "1 water moved from the Hawthorn bed watering can to the Stile bed watering can.",
        `${visitor(before.bPersona).name} traded with you.`,
      ]);
      const settled = {
        a: await holdings(call, before.a),
        b: await holdings(call, before.b),
        offers: (await plot(call, before.a)).offers,
      };
      expect(settled).toEqual({
        a: { water: 6, food: 0 },
        b: { water: 1, food: 4 },
        offers: [],
      });
      return settled;
    });

    // Restarted again, the world rebuilds the same holdings from its journal.
    const again = await serve("resume", async (_world, call) => ({
      a: await holdings(call, before.a),
      b: await holdings(call, before.b),
      offers: (await plot(call, before.a)).offers,
    }));
    expect(again).toEqual(after);
  });
});
