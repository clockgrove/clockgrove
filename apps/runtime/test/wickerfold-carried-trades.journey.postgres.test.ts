// test-tier: 0
// test-seconds: 25
// test-claim: In a live Wickerfold guests who hold no plot trade what they picked up with each other
//   and with a grower, each trade as one journaled event, both are told when an offer lapses, one who
//   claims a plot may still trade from what they carry, and a restart rebuilds who holds what

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  decodeCanonicalNode,
  decodeConversationSession,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { writeQuietWickerfold } from "../../../packages/simulator/test/fixtures/quiet-wickerfold.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { visitor } from "./guest-shared-world.js";
import { type Call, HOUR, serving } from "./wickerfold-world.js";

it("lets Wickerfold guests without a plot trade what they carry, and tells both when an offer lapses", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-carried-trades-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  // Growers with no working day, so only what the test sends happens.
  const pack = writeQuietWickerfold(path.join(directory, "pack"));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, await pack, path.join(directory, "games"));
    const sql = (text: string) => database.psqlQuery(fixture.tools, fixture.environment, text);
    /** Who holds each thing left by the well, and how much is in it, as the world stores it. */
    const held = async () => {
      const rows = JSON.parse(
        await sql(`SELECT jsonb_object_agg(row_key, value) FROM clockgrove.partition_state_rows
          WHERE collection='thing' AND row_key IN ('wick.flask','wick.satchel','wick.whistle')`),
      ) as Record<string, never>;
      return Object.fromEntries(
        Object.entries(rows).map(([id, row]) => {
          const thing = decodeCanonicalNode(row) as {
            heldBy?: { personaId: string };
            resource?: { quantity: number };
          };
          return [id, [thing.heldBy?.personaId, thing.resource?.quantity]];
        }),
      );
    };
    /** A guest's acts and reads, and the lapses any answer has told them of since last asked. */
    const guest = (call: Call, token: string) => {
      let lapses: string[] = [];
      const ask = async (tool: string, args = {}) => {
        const { value } = await call(tool, { token, ...args });
        const lines = (value.perceived ?? []) as string[];
        lapses.push(...lines.filter((line) => line.includes("has lapsed")));
        return value;
      };
      return {
        commons: async (args: object) => (await ask("shared_commons", args)).outcome,
        carry: async (act: string, thingId: string) =>
          (await ask("shared_carry", { act, thingId })).outcome,
        offers: async () => (await ask("shared_plot")).offers,
        async told() {
          await ask("shared_look");
          const told = lapses;
          lapses = [];
          return told;
        },
      };
    };

    const before = await serve("provision", async (world, call) => {
      const advance = async (throughMs: number) => {
        const response = await fetch(world.clock.advance, {
          method: "POST",
          headers: {
            authorization: `Bearer ${world.owner.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...world.scope, throughMs }),
        });
        expect(await response.json()).toMatchObject({ complete: true });
      };
      const post = async (route: string, fields: object) => {
        const response = await fetch(`${world.origin}${route}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${world.player.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ version: 1, ...world.scope, ...fields }),
        });
        return response.json();
      };
      const [ada, ben] = [(await call("shared_join")).value, (await call("shared_join")).value];
      const [a, b] = [guest(call, ada.token), guest(call, ben.token)];
      const done = { status: "committed" };
      for (const [who, thing] of [
        [a, "wick.whistle"],
        [a, "wick.flask"],
        [b, "wick.satchel"],
      ] as const)
        expect(await who.carry("pickup", thing)).toMatchObject(done);

      // A whistle for a satchel of cakes: two whole things, and neither guest holds a plot.
      const swap = { give: "wick.whistle", want: "wick.satchel" };
      expect(await a.commons({ kind: "trade-offer", to: ben.personaId, ...swap })).toMatchObject(
        done,
      );
      const [offered] = await b.offers();
      expect(offered).toEqual({
        id: expect.stringMatching(/^visitor-offer-\d+$/u),
        from: { id: ada.personaId, name: visitor(ada.personaId).name },
        to: { id: ben.personaId, name: visitor(ben.personaId).name },
        give: { id: "wick.whistle", name: "willow whistle" },
        want: { id: "wick.satchel", name: "oilcloth satchel" },
      });
      const events = () => sql("SELECT count(*) FROM clockgrove.events");
      const count = Number(await events());
      expect(await b.commons({ kind: "trade-accept", tradeId: offered.id })).toMatchObject(done);
      expect(Number(await events())).toBe(count + 1);
      expect(await held()).toEqual({
        "wick.flask": [ada.personaId, 0],
        "wick.satchel": [ada.personaId, 6],
        "wick.whistle": [ben.personaId, undefined],
      });

      // Two of the cakes to a grower, for water into the flask.
      const cakes = { give: "food", giveQuantity: 2, want: "water", wantQuantity: 3 };
      expect(await a.commons({ kind: "trade-offer", to: "wick.bettany", ...cakes })).toMatchObject(
        done,
      );
      const [toBettany] = await a.offers();
      const { sessionId } = decodeConversationSession(
        await post("/v1/runtime/conversations/create", { actorId: "wick.bettany" }),
      );
      const { command } = decodeTalkReceipt(
        await post("/v1/runtime/talk", {
          sessionId,
          messageId: "accept-offer",
          text: `fixture:use world.command ${JSON.stringify({
            type: "trade.accept",
            tradeId: toBettany.id,
            actorId: "wick.bettany",
            receiveObjectId: "wick.basket-bettany",
          })}`,
        }),
      );
      expect(command).toMatchObject(done);
      expect(await held()).toMatchObject({
        "wick.flask": [ada.personaId, 3],
        "wick.satchel": [ada.personaId, 4],
      });

      // Ben sets down the whistle he offered, and the offer ends; the next waits out its day.
      const back = {
        kind: "trade-offer",
        to: ada.personaId,
        give: "wick.whistle",
        want: "wick.flask",
      };
      expect(await b.commons(back)).toMatchObject(done);
      expect(await b.carry("drop", "wick.whistle")).toMatchObject(done);
      expect(await b.carry("pickup", "wick.whistle")).toMatchObject(done);
      expect(await a.offers()).toEqual([]);
      const terms = "of willow whistle for stoppered flask has lapsed";
      const lost = "it can no longer be delivered.";
      expect(await a.told()).toEqual([`The offer made to you ${terms}: ${lost}`]);
      expect(await b.told()).toEqual([`Your offer ${terms}: ${lost}`]);
      expect(await b.commons(back)).toMatchObject(done);
      await advance(25 * HOUR);
      const late = "nobody took it up in time.";
      expect(await a.told()).toEqual([`The offer made to you ${terms}: ${late}`]);
      expect(await b.told()).toEqual([`Your offer ${terms}: ${late}`]);
      expect(await b.offers()).toEqual([]);

      // Ada claims a plot, whose basket is empty, and still trades cakes from the satchel in hand.
      expect(await a.commons({ kind: "plot-claim", plotId: "wick.plot-green-1" })).toMatchObject(
        done,
      );
      const named = { give: "wick.satchel", giveQuantity: 2, want: "wick.whistle" };
      expect(await a.commons({ kind: "trade-offer", to: ben.personaId, ...named })).toMatchObject(
        done,
      );
      expect(await a.offers()).toMatchObject([{ give: { kind: "food", quantity: 2 } }]);
      return { token: ben.token as string, held: await held() };
    });

    // Restarted, the world still knows whose hands each thing is in, and Ben can offer what he holds.
    await serve("resume", async (_world, call) => {
      expect(await held()).toEqual(before.held);
      expect(await guest(call, before.token).carry("drop", "wick.whistle")).toMatchObject({
        status: "committed",
      });
    });
  });
});
