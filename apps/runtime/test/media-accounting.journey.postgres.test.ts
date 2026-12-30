// test-tier: 0
// test-seconds: 5
// test-claim: Only the owner sees town media bills, savings, painting reasons and ranked shared scenes across worlds.
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { type MediaRequest, worldMediaStore } from "../src/world-media-store.js";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("prices each reuse and lists only shared scenes for the town owner", async () => {
  const mediaOwner = randomUUID();
  await runNativeWorldOwnerJourney(
    "fixture/reference",
    async (owner) => {
      const other = await startPrivateWorld(owner);
      const store = (scope: { tenantId: string; worldId: string }) =>
        worldMediaStore((run) => withClient(owner.fixture.environment, run), scope, 10000);
      const town = store(owner.scope);
      const away = store(other.scope);
      const hall = {
        place: "Hall",
        light: "daylight" as const,
        ways: ["west"],
        people: [],
        things: [],
      };
      const changed = { ...hall, ways: ["east"] };
      const ask = (moment: string, scene?: typeof hall, personal = false): MediaRequest => ({
        moment,
        holder: "anna",
        allowed: async () => true,
        automatic: false,
        limitMicrousd: 100,
        medium: scene ? "picture" : "sound",
        ...(scene && {
          shelf: { scene, personal, personas: [], things: [], readerModel: "reader" },
        }),
      });
      const made = (spentMicrousd: number) => async () => ({
        spentMicrousd,
        frame: new Uint8Array([1]),
      });
      const reused = async () => {
        throw new Error("unexpected make");
      };
      for (const request of [ask("a", hall), ask("b"), ask("f", changed)]) {
        const fails = request.moment === "f";
        const start = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const first = away(request, async () => {
          start.resolve();
          await finish.promise;
          return fails ? { spentMicrousd: 29 } : made(request.shelf ? 11 : 13)();
        });
        try {
          expect(await Promise.race([start.promise, first])).toBeUndefined();
          expect(await away(request, reused)).toEqual({ status: "pending" });
          if (!fails) expect(await away(request, reused)).toEqual({ status: "pending" });
        } finally {
          finish.resolve();
        }
        expect((await first).status).toBe(fails ? "failed" : "made");
        if (fails) continue;
        expect((await (request.shelf ? town : away)(request, reused)).status).toBe("kept");
      }
      await town(ask("c", changed), made(17));
      await town(ask("d", hall), made(19));
      await away(ask("e", { ...hall, place: "Private" }, true), made(23));
      await town(ask("g"), async () => ({ spentMicrousd: 31 }));
      await town.shipped("painting", 37);
      await away.shipped("sound", 0);
      const report = (token: string) =>
        owner.request("/v1/runtime/media/owner", { version: 1, op: "report" }, token);
      expect(await report(PERSON)).toMatchObject({
        status: 401,
        body: { error: "media_owner_refused" },
      });
      const response = await report(mediaOwner);
      expect(response.status).toBe(200);
      const { paintings, sounds, scenes } = response.body as Record<string, unknown>;
      expect(paintings).toEqual({
        shipped: 1,
        shelf: 1,
        joined: 3,
        made: 4,
        failed: 1,
        madeMicrousd: 70,
        failedMicrousd: 29,
        savedMicrousd: 70,
        missing: 0,
        reasons: { first: 1, differs: 1, "look-changed": 1, private: 1 },
      });
      expect(sounds).toEqual({
        shipped: 1,
        shelf: 1,
        joined: 2,
        made: 1,
        failed: 1,
        madeMicrousd: 13,
        failedMicrousd: 31,
        savedMicrousd: 39,
      });
      expect(scenes).toEqual([
        { place: "Hall", light: "daylight", scene: hall, asks: 5 },
        { place: "Hall", light: "daylight", scene: changed, asks: 1 },
      ]);
    },
    { mediaOwner },
  );
});
