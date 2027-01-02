// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 16
// test-claim: A town reuses the reader board check across worlds until a reading fails, scoped to model and recipe.

import { createHash, randomUUID } from "node:crypto";
import { PAINTING_RECIPE } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import type { RuntimeScope } from "../src/types.js";
import { type WorldMedia, worldTurn } from "../src/world-media.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { holdMediaTime } from "./media-time.js";
import { startPrivateWorld } from "./private-world-fixture.js";
import { art, recordedFactory } from "./recorded-factory.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("shares the board check by town, reader and recipe until a failed reading", async () => {
  holdMediaTime();
  const readings: string[] = [];
  const { factory, inputs, results } = recordedFactory({ readings });
  const reader = "google/gemini-3-flash";
  const key = (model: string, recipe = PAINTING_RECIPE) =>
    createHash("sha256")
      .update(JSON.stringify(["reader", model, recipe]))
      .digest("hex");
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const { sql, scope } = owner;
    const game = await startPrivateWorld(owner);
    let beforeReply: (() => Promise<void>) | undefined;
    let paintings = 0;
    const retained: Promise<unknown>[] = [];
    const { paid } = factory.mediaFactory;
    const media: WorldMedia = {
      settings: { paid },
      store: (target) =>
        worldMediaStore(
          (run) => withClient(owner.fixture.environment, run),
          target,
          paid.allowanceMicrousd,
        ),
      retain: (start) => {
        const job = start();
        retained.push(job);
        return job;
      },
      service: {
        async fetch(url, init) {
          if (!String(url).endsWith("/paint")) return new Response(null, { status: 503 });
          const frame = await factory.mediaCommand("paint", Buffer.from(String(init?.body)), {
            gatewayKey: randomUUID(),
            signal: new AbortController().signal,
          });
          // A concurrent cold job qualified this reader after admission but before settlement.
          if (results.at(-1)?.checkFailure === "unqualified") {
            await sql(`INSERT INTO clockgrove.media_shelf
              (tenant_id, world_id, kind, key, origin_world, budget_world, state, spent, personas, things)
              SELECT tenant_id, world_id, kind, '${key(reader)}', origin_world, budget_world,
                state, spent, personas, things FROM clockgrove.media_shelf WHERE kind='reader'`);
          }
          const pause = beforeReply;
          beforeReply = undefined;
          await pause?.();
          return new Response(new Uint8Array(frame));
        },
      },
    };
    const rows = () =>
      sql(
        "SELECT world_id || '/' || key FROM clockgrove.media_shelf WHERE kind='reader' AND frame IS NULL ORDER BY key",
      );
    const paint = async (qualified: string | undefined, replies: string[], target = scope) => {
      const index = paintings++;
      const start = retained.length;
      media.settings.pictureLookDigest = String(index);
      readings.push(...replies);
      await worldTurn(
        media,
        {
          scope: target as RuntimeScope,
          holder: "alice",
          answer: art.cave[0],
          grant: async () => ({ allowed: ["picture"], granted: ["picture"] }),
          presents: "pictures",
          automatic: false,
          story: async () => [],
          shelfPrivacy: { personal: true, personas: [], things: [] },
        },
        "painting",
      );
      await Promise.all(retained.slice(start));
      expect(inputs).toHaveLength(paintings);
      expect(inputs[index]?.qualifiedReader).toBe(qualified);
      return results[index];
    };
    const { board, cave, caveMisread } = art.readings;
    const cold = async () => {
      expect(await paint(undefined, [board, cave])).toMatchObject({
        painted: true,
        spentMicrousd: 44000,
      });
      expect(await rows()).toBe(scope.worldId + "/" + key(reader));
    };
    await cold();
    expect(await paint(reader, [cave], game.scope)).toMatchObject({
      painted: true,
      spentMicrousd: 42000,
    });
    // Hold a town success until the private world’s mismatch has invalidated the reader.
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    beforeReply = () => {
      ready.resolve();
      return resume.promise;
    };
    const delayed = paint(reader, [cave]);
    await ready.promise;
    expect(await paint(reader, [caveMisread], game.scope)).toMatchObject({
      type: "image/png",
      checkFailure: "mismatch",
    });
    expect(await rows()).toBe("");
    resume.resolve();
    expect(await delayed).toMatchObject({
      painted: true,
      qualifiedReader: reader,
      spentMicrousd: 42000,
    });
    expect(await rows()).toBe("");
    await cold();
    for (const [why, reading] of [
      ["mismatch", caveMisread],
      ["cant-tell", JSON.stringify({ light: "cant-tell", pieces: "cant-tell" })],
    ]) {
      expect(await paint(reader, [reading])).toMatchObject({ checkFailure: why });
      expect(await rows()).toBe("");
      await cold();
    }
    // Only another recipe has passed. The current board must be read even for this model.
    await sql(
      `UPDATE clockgrove.media_shelf SET key='${key(reader, PAINTING_RECIPE + 1)}' WHERE kind='reader'`,
    );
    expect(await paint(undefined, [cave])).toMatchObject({
      checkFailure: "unqualified",
      spentMicrousd: 2000,
    });
    expect(await rows()).toBe(scope.worldId + "/" + key(reader, PAINTING_RECIPE + 1));
    expect(await paint(undefined, [board, cave])).toMatchObject({
      painted: true,
      spentMicrousd: 44000,
    });
    const other = "google/gemini-3-flash-preview";
    media.settings.paid = {
      ...paid,
      making: { ...paid.making, reader: { ...paid.making.reader, model: other } },
    };
    expect(await paint(undefined, [board, cave])).toMatchObject({
      reader: other,
      painted: true,
      spentMicrousd: 44000,
    });
    expect((await rows()).split("\n")).toEqual(
      [key(reader), key(reader, PAINTING_RECIPE + 1), key(other)]
        .sort()
        .map((k) => scope.worldId + "/" + k),
    );
  });
});
