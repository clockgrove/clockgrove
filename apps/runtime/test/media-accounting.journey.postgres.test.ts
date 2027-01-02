// test-tier: 1 (30s)
// test-reason: Starts PostgreSQL and a world to check the owner report across private and shared worlds.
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
      // Replace two stalled jobs. One settles before cleanup and one after.
      for (const moment of ["late", "lost"]) {
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const original = away(ask(moment), async () => {
          started.resolve();
          await release.promise;
          return { spentMicrousd: 7 };
        });
        try {
          expect(await Promise.race([started.promise, original])).toBeUndefined();
          await owner.sql(
            "UPDATE clockgrove.world_media SET reserved_at=now()-interval '6 minutes' WHERE pending AND NOT superseded",
          );
          expect((await away(ask(moment), made(5))).status).toBe("made");
          if (moment === "lost") {
            await owner.sql(
              "UPDATE clockgrove.world_media SET expires_at=now() WHERE expires_at IS NOT NULL",
            );
            expect((await away(ask(moment), reused)).status).toBe("kept");
          }
        } finally {
          release.resolve();
        }
        expect((await original).status).toBe("superseded");
      }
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
        shelf: 2,
        joined: 2,
        made: 3,
        failed: 3,
        madeMicrousd: 23,
        failedMicrousd: 138,
        savedMicrousd: 44,
      });
      expect(scenes).toEqual([
        { place: "Hall", light: "daylight", scene: hall, asks: 5 },
        { place: "Hall", light: "daylight", scene: changed, asks: 1 },
      ]);
    },
    { mediaOwner },
  );
});
