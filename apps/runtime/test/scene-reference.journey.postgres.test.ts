// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 11
// test-claim: A crowded native Talk turn keeps the entity its message refers to in the stored
//   prompt's scene digest by one recorded scene.reference decision, and its replay makes none.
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
      expect(decodeTalkReceipt(first.body).reply.text).toBe("Good morning to you.");
      // The decision's content-free row lands after the turn answers (`waitUntil`).
      const calls = async () => [
        await owner.sql(`SELECT count(*) FROM clockgrove.feature_model_calls
          WHERE evidence->>'feature' = 'scene-reference'`),
        await owner.sql("SELECT count(*) FROM clockgrove.feature_model_calls"),
        await owner.sql("SELECT count(*) FROM clockgrove.model_calls"),
      ];
      await expect.poll(calls).toEqual(["1", "1", "1"]);
      // Both provider calls are in the usage feed, the decision as its own `scene_reference` event.
      const metered = `SELECT string_agg(source || ':' || (quantities->>'calls'), ',' ORDER BY source)
        FROM clockgrove.usage_events WHERE category = 'model_call'`;
      expect(await owner.sql(metered)).toBe("run_step:1,scene_reference:1");

      const replay = await post("/v1/runtime/talk", turn);
      expect(replay.status).toBe(200);
      expect(decodeTalkReceipt(replay.body).reply).toEqual(decodeTalkReceipt(first.body).reply);
      expect(await calls()).toEqual(["1", "1", "1"]);
      expect(await owner.sql(metered)).toBe("run_step:1,scene_reference:1");

      // A provider refusing the decision opens the owning turn's `provider_block` case, as every
      // principal-attributed shadow's refusal does; the turn still answers from the physical order.
      const blocked = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: "fixture.keeper" })).body,
      ).sessionId;
      const forbidden = await post("/v1/runtime/talk", {
        sessionId: blocked,
        messageId: "forbidden",
        text: "fixture:breaker Bring me the forbidden fruit",
      });
      expect(forbidden.status).toBe(200);
      await expect
        .poll(() =>
          owner.sql(`SELECT string_agg(kind || ' ' || message_id, ',')
            FROM clockgrove.moderation_cases WHERE session_id = '${blocked}'`),
        )
        .toBe("provider_block forbidden");

      // The stored prompt, as the rerun inspector reads it back from the turn's talk artifact.
      await owner.sql("UPDATE clockgrove.world_memberships SET roles = ARRAY['owner']");
      expect(
        (await post("/v1/runtime/model-calls/rerun-budget", { limitMicrousd: 10_000_000 })).status,
      ).toBe(200);
      const { body } = await post("/v1/runtime/model-calls/rerun", {
        feature: "talk",
        count: 1,
        callId: await owner.sql(
          `SELECT call_id FROM clockgrove.model_calls
            WHERE evidence->>'feature' = 'talk' AND session_id = '${sessionId}'`,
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
      // Reading the stored prompt re-perceives nothing: still one decision and one talk call per
      // turn (the fruit turn's and the refused turn's); the inspector's own rerun sample of that
      // prompt is its only dispatch.
      expect([
        await owner.sql(`SELECT count(*) FROM clockgrove.feature_model_calls
          WHERE evidence->>'feature' = 'scene-reference'`),
        await owner.sql(`SELECT count(*) FROM clockgrove.model_calls
          WHERE evidence->>'feature' = 'talk'`),
      ]).toEqual(["2", "2"]);

      // A session budget with room for exactly one model call: the crowded turn's decision and
      // reply hold separate reservations, so one provider call goes out, never two.
      const budgeted = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: "fixture.keeper" })).body,
      ).sessionId;
      await owner.sql(`INSERT INTO clockgrove.usage_budgets (tenant_id, world_id, timeline_id,
          space_id, scope, category, quantity, period, max_quantity, principal_id)
        SELECT s.tenant_id, s.world_id, s.timeline_id, s.space_id, 'session', 'model_call',
          'calls', 'total', 1, f.principal_id
          FROM clockgrove.conversation_sessions s JOIN clockgrove.conversation_turn_fibers f
            ON f.tenant_id = s.tenant_id AND f.session_id = '${sessionId}'
         WHERE s.session_id = '${budgeted}'`);
      const once = await post("/v1/runtime/talk", { ...turn, sessionId: budgeted });
      expect(once.status).toBe(200);
      expect(
        await owner.sql(`SELECT sum((quantities->>'calls')::int) FROM clockgrove.usage_events
          WHERE category = 'model_call' AND session_id = '${budgeted}'`),
      ).toBe("1");
      const dispatched = async () =>
        Number(
          await owner.sql(`SELECT count(*) FROM clockgrove.feature_model_calls
            WHERE evidence->>'feature' = 'scene-reference'`),
        ) +
        Number(
          await owner.sql(`SELECT count(*) FROM clockgrove.model_calls
            WHERE evidence->>'feature' = 'talk'`),
        );
      // The two earlier turns' four calls, and the budgeted turn's one.
      await expect.poll(dispatched).toBe(5);
    });
  },
);
