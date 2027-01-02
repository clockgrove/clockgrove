// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: A full command slot gives ambience and radio callers a retry time and leaves radio collectible as busy and free to retry.

import { expect, it } from "vitest";
// @ts-expect-error -- repository-local command fixture.
import { ambience } from "../../media-factory/test/fixture.mjs";
import { localMedia } from "../local/media.js";
import type { RuntimeScope } from "../src/types.js";
import { type WorldMedia, worldTurn } from "../src/world-media.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { holdMediaTime, inlineParts } from "./media-time.js";
import { startPrivateWorld } from "./private-world-fixture.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("reports busy with a retry time for ambience, radio and collection without consuming the attempt", async () => {
  holdMediaTime();
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const personal = await startPrivateWorld(owner);
    const host = localMedia();
    const media: WorldMedia = {
      service: { fetch: (url, init) => host(new Request(url, init)) },
      retain: (start) => start(),
      settings: {
        look: { ...ambience.look, sounds: { "light.illuminated": "place.wav" } },
        paid: { allowanceMicrousd: 100000, limitMicrousd: 100000, making: {} },
      },
      store: (scope) =>
        worldMediaStore((run) => withClient(owner.fixture.environment, run), scope, 100000),
    };
    // Hold the sole slot while the first player's draw input is still arriving.
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const drawing = host(
      new Request("https://factory/draw", {
        method: "POST",
        body: input.readable,
        duplex: "half",
      } as RequestInit),
    );
    try {
      const reply = await host(
        new Request("https://factory/sound", {
          method: "POST",
          body: JSON.stringify(ambience) + "\n",
        }),
      );
      expect(reply.status).toBe(503);
      expect(reply.headers.get("Retry-After")).toBe("5");
      for (const scope of [owner.scope, personal.scope]) {
        const turn: Parameters<typeof worldTurn>[1] = {
          scope: scope as RuntimeScope,
          holder: "alice",
          answer: ambience.answer,
          presents: "sound",
          grant: async () => ({
            allowed: ["ambient_sound", "voice"],
            granted: ["ambient_sound", "voice"],
          }),
          story: async () => [],
          automatic: true,
        };
        const busy = (label: string) => ({
          content: [
            {
              type: "text",
              _meta: { reason: "busy" },
              text: label + " unavailable. The world is busy. Try again in 5 seconds.",
            },
          ],
        });
        inlineParts();
        expect(await worldTurn(media, turn, "sound")).toEqual(busy("Sound clip"));
        expect(await worldTurn(media, turn, "radio")).toEqual(busy("Radio play"));
        const moment = () =>
          owner.sql(
            `SELECT moment FROM clockgrove.world_media WHERE world_id='${scope.worldId}' AND holder='alice'`,
          );
        const clip = await moment();
        expect(clip).toMatch(/^[0-9a-f]{64}$/u);
        expect(await worldTurn(media, { ...turn, clip }, "radio")).toEqual(busy("Radio play"));
        expect(await worldTurn(media, turn, "radio")).toEqual(busy("Radio play"));
        expect(await moment()).toBe(clip);
      }
      expect(
        await owner.sql(
          "SELECT sum(charged_microusd) FROM clockgrove.rerun_budgets WHERE purpose='media'",
        ),
      ).toBe("0");
    } finally {
      const writer = input.writable.getWriter();
      await writer.write(
        new TextEncoder().encode(JSON.stringify({ answer: ambience.answer }) + "\n"),
      );
      await writer.close();
      expect((await drawing).status).toBe(200);
    }
  });
});
