import { encodeProvisioningSource } from "@clockgrove/application";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/scene-reference.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "owns scene-reference Talk's PostgreSQL and workerd",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference+crowded", {
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(`UPDATE clockgrove.world_memberships
          SET grants = grants || ARRAY['runtime:world-observe', 'runtime:world-inspect'],
          privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`);
      },
    });
  },
  240_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "keeps the entity a crowded Talk turn refers to in the digest by one decision, and replays it without one",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, "local-reader-session");
      const { sessionId } = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: "fixture.keeper" })).body,
      );
      // The breaker prefix sends the turn through the scripted actor model step, which perceives.
      const turn = {
        sessionId,
        messageId: "fruit",
        text: "fixture:breaker Bring me the old tree's fruit",
      };
      const first = await post("/v1/runtime/talk", turn);
      expect(first.status).toBe(200);
      expect(decodeTalkReceipt(first.body).reply.text).toBe("Scripted route recovered.");
      // The decision's content-free row lands after the turn answers (`waitUntil`).
      const calls = async () => [
        await owner.sql(`SELECT count(*) FROM clockgrove.feature_model_calls
          WHERE evidence->>'feature' = 'scene-reference'`),
        await owner.sql("SELECT count(*) FROM clockgrove.feature_model_calls"),
        await owner.sql("SELECT count(*) FROM clockgrove.model_calls"),
      ];
      await expect.poll(calls).toEqual(["1", "1", "1"]);
      // The turn's model step meters its decision: both provider calls are in the usage feed.
      const metered = `SELECT sum((quantities->>'calls')::int) FROM clockgrove.usage_events
        WHERE category = 'model_call'`;
      expect(await owner.sql(metered)).toBe("2");

      const replay = await post("/v1/runtime/talk", turn);
      expect(replay.status).toBe(200);
      expect(decodeTalkReceipt(replay.body).reply).toEqual(decodeTalkReceipt(first.body).reply);
      expect(await calls()).toEqual(["1", "1", "1"]);
      expect(await owner.sql(metered)).toBe("2");

      // The stored prompt, as the rerun inspector reads it back from the turn's talk artifact.
      await owner.sql("UPDATE clockgrove.world_memberships SET roles = ARRAY['owner']");
      expect(
        (await post("/v1/runtime/model-calls/rerun-budget", { limitMicrousd: 10_000_000 })).status,
      ).toBe(200);
      const { body } = await post("/v1/runtime/model-calls/rerun", {
        feature: "talk",
        count: 1,
        callId: await owner.sql(
          "SELECT call_id FROM clockgrove.model_calls WHERE evidence->>'feature' = 'talk'",
        ),
        alias: "keeper.conversation",
        system: "Read the stored prompt",
        pack: {
          artifact: owner.world.artifact,
          source: encodeProvisioningSource(owner.world.source),
        },
      });
      const stored = (body as { requestDiff: { system: { before: string } } }).requestDiff.system
        .before;
      const perceived = stored.slice(stored.indexOf("You perceive:\n")).split("\n");
      // The referred cedar first, then the keeper's 23 nearest-first: the cedar would be the 25th.
      expect(
        perceived
          .filter((line) => line.startsWith("- "))
          .map((line) => line.slice(2, line.indexOf(":"))),
      ).toEqual([
        "fixture.cedar",
        "fixture.keeper",
        "fixture.trash-can",
        "fixture.porch",
        "fixture.water-bowl",
        "fixture.herb",
        "fixture.sky",
        ...Array.from(
          { length: 17 },
          (_, index) => `crowd.nook-${String(index + 1).padStart(2, "0")}`,
        ),
      ]);
      expect(perceived).toContain("(9 more perceived, not listed)");
      // Reading the stored prompt re-perceives nothing: still the one decision and the one talk call;
      // the inspector's own rerun sample of that prompt is its only dispatch.
      expect([
        await owner.sql(`SELECT count(*) FROM clockgrove.feature_model_calls
          WHERE evidence->>'feature' = 'scene-reference'`),
        await owner.sql(`SELECT count(*) FROM clockgrove.model_calls
          WHERE evidence->>'feature' = 'talk'`),
      ]).toEqual(["1", "1"]);
    });
  },
);
