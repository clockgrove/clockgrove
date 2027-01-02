// test-tier: 1
// test-seconds: 20
// test-claim: Radio jobs share only generated town recordings across holders and private worlds, even after an unsent play.
// test-reason: Starts PostgreSQL, a private world and the recorded radio factory.

import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { RADIO, tone } from "../../media-factory/test/radio-fixtures.js";
import type { RuntimeScope } from "../src/types.js";
import { type WorldMedia, worldTurn } from "../src/world-media.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { holdMediaTime } from "./media-time.js";
import { startPrivateWorld } from "./private-world-fixture.js";
import { art, recordedFactory } from "./recorded-factory.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

it("keeps a made sound once per town and model, independent of play delivery", async () => {
  holdMediaTime();
  const place = { ambience: "rain" };
  const { factory, inputs, results, mixes } = recordedFactory({
    radio: { ...RADIO, places: { "Long cave": place } },
  });
  const { paid } = factory.mediaFactory;
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const { scope, sql } = owner;
    const privateWorld = await startPrivateWorld(owner);
    const retained: Promise<unknown>[] = [];
    const cache = new Map();
    const media: WorldMedia = {
      settings: factory.mediaFactory,
      store: (target) =>
        worldMediaStore(
          (run) => withClient(owner.fixture.environment, run),
          target,
          paid.allowanceMicrousd,
          cache,
        ),
      retain: (start) => {
        const job = start();
        retained.push(job);
        return job;
      },
      service: {
        async fetch(_, init) {
          const frame = await factory.mediaCommand("sound", Buffer.from(String(init?.body)), {
            gatewayKey: randomUUID(),
            signal: new AbortController().signal,
          });
          return new Response(new Uint8Array(frame));
        },
      },
    };
    async function play(holder: string, target = scope, lookup = false) {
      const calls = results.length;
      mixes.length = 0;
      await worldTurn(
        media,
        {
          scope: target as RuntimeScope,
          holder,
          answer: art.cave[0],
          grant: async () => ({ allowed: ["voice"], granted: ["voice"] }),
          presents: "sound",
          automatic: false,
          story: async () => [],
        },
        "radio",
      );
      await Promise.all(retained);
      expect(results).toHaveLength(calls + (lookup ? 2 : 1));
      const result = results.at(-1)!;
      const speech = mixes.filter((part) => part.role === "speech").length;
      return { result, soundCost: result.spentMicrousd - speech * 1200 };
    }
    const count = () => sql("SELECT count(*) FROM clockgrove.media_shelf WHERE kind='sound'");
    const name = hash(["rain", "ambience"]);
    const key = hash(["sound", name, paid.making.sound.model]);
    const first = await play("alice");
    expect(first.result).toMatchObject({ sent: true, made: [{ name, type: "audio/wav" }] });
    expect(first.soundCost).toBe(1000);
    const recording = await sql(
      `SELECT replace(encode(frame,'base64'),chr(10),'') FROM clockgrove.media_shelf WHERE kind='sound' AND world_id='${scope.worldId}' AND key='${key}'`,
    );
    expect(recording.length).toBeGreaterThan(0);
    for (const [holder, target] of [
      ["bob", scope],
      ["guest", privateWorld.scope],
    ] as const) {
      if (holder === "guest") cache.clear();
      const next = await play(holder, target);
      expect(next.result.sent).toBe(true);
      expect(next.result.made).toBeUndefined();
      expect(next.soundCost).toBe(0);
      const job = inputs.at(-1)!;
      expect(job.files[job.kept[name]]).toBe(recording);
    }
    // Identical MP3s with no appended cue bytes or shelf metadata in player storage.
    expect(
      await sql(
        `SELECT count(*) || '/' || count(DISTINCT substring(frame FROM header_end+1))
         FROM clockgrove.world_media CROSS JOIN LATERAL
           (SELECT position(decode('0a','hex') IN frame) AS header_end) h
         WHERE medium='sound' AND frame IS NOT NULL
           AND NOT (convert_from(substring(frame FOR header_end-1),'utf8')::jsonb ? 'made')`,
      ),
    ).toBe("3/1");
    expect(await count()).toBe("1");
    media.settings.set = { rain: "rain.wav" };
    media.settings.files = {
      ...media.settings.files,
      "rain.wav": Buffer.from(tone(2, 300)).toString("base64"),
    };
    const author = await play("author");
    expect(inputs.at(-1)!.kept[name]).toBeDefined();
    expect(author.result.sent).toBe(true);
    expect(author.soundCost).toBe(0);
    expect(author.result.made).toBeUndefined();
    expect(
      await sql(`SELECT count(DISTINCT substring(frame FROM position(decode('0a','hex') IN frame)+1))
      FROM clockgrove.world_media WHERE holder IN ('alice','author')`),
    ).toBe("2");
    delete media.settings.set;
    place.ambience = "wind";
    const ready = await play("ready");
    expect(ready.result.sent).toBe(true);
    expect(ready.soundCost).toBe(0);
    expect(ready.result.made).toBeUndefined();
    expect(await count()).toBe("1");

    place.ambience = "rain";
    paid.making.sound.model = "recorded/another-model";
    // After buying the sound there is no longer room to reserve the speech.
    paid.limitMicrousd = paid.making.sound.maxMicrousd;
    paid.making.speech.maxMicrousd = paid.limitMicrousd;
    const stopped = await play("stopped");
    expect(stopped.result).toMatchObject({
      sent: false,
      why: "budget",
      length: 0,
      made: [{ name }],
      spentMicrousd: 1000,
    });
    expect(await count()).toBe("2");
    paid.limitMicrousd = 100000;
    cache.clear();
    const retry = await play("retry");
    expect(retry.result.sent).toBe(true);
    expect(retry.soundCost).toBe(0);
    expect(await count()).toBe("2");

    const town = cache
      .get(JSON.stringify([scope.tenantId, paid.making.sound.model]))
      .get(scope.worldId);
    const unrelated = Buffer.alloc(1024 * 1024).toString("base64");
    for (let i = 0; i < 25; i++) town.set(hash([i]), unrelated);
    const large = await play("large", scope, true);
    expect(results.at(-2)).toMatchObject({
      spentMicrousd: 0,
      wanted: expect.arrayContaining([name]),
    });
    expect(large.result.sent).toBe(true);
    expect(large.soundCost).toBe(0);
    expect(Object.keys(inputs.at(-1)!.kept)).toEqual([name]);

    cache.clear();
    await sql(
      "ALTER TABLE clockgrove.media_shelf ADD CONSTRAINT reject_sound CHECK(kind <> 'sound') NOT VALID",
    );
    paid.making.sound.model = "recorded/write-failure";
    const complete = await play("complete");
    expect(complete.result.sent).toBe(true);
    expect(
      await sql(
        "SELECT spent FROM clockgrove.world_media WHERE holder='complete' AND frame IS NOT NULL",
      ),
    ).toBe(String(complete.result.spentMicrousd));
    expect(await count()).toBe("2");
  });
});
