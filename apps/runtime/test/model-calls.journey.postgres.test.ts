import { createHash } from "node:crypto";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/model-calls.journey.postgres.test.ts";

it.skipIf(isNativeWorldOwnerChild())(
  "owns the scripted gateway, PostgreSQL and workerd",
  () => runNativeWorldOwnerProcess(file, "fixture/reference"),
  60_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "audits paged Talk calls with both routes, reported usage and unknown cost",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const scope = { version: 1, ...owner.scope };
      const actorId = "fixture.keeper";
      const traceId = "aabbccddeeff00112233445566778899";
      const post = (fields: object) =>
        owner.request("/v1/runtime/model-calls/search", { ...scope, ...fields });
      await owner.sql(`UPDATE clockgrove.world_memberships
        SET grants = array_append(grants, 'runtime:world-observe'),
          privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
      const { sessionId } = decodeConversationSession(
        (await owner.request("/v1/runtime/conversations/create", { ...scope, actorId })).body,
      );
      const talk = async (messageId: string, text: string) => {
        const result = await owner.request(
          "/v1/runtime/talk",
          { ...scope, sessionId, messageId, text },
          undefined,
          undefined,
          messageId === "first" ? { traceparent: `00-${traceId}-1234567890abcdef-01` } : undefined,
        );
        expect(result.status).toBe(200);
        return decodeTalkReceipt(result.body);
      };
      expect((await talk("first", "fixture:breaker fallback")).reply.text).toContain(
        "Private fallback answer",
      );
      const commandId = (await talk("second", "fixture:breaker fallback unknown")).command
        ?.commandId;
      expect(commandId).toBeTruthy();
      const runId = await owner.sql(
        "SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id='first'",
      );
      expect((await post({})).status).toBe(403);
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants = array_append(grants, 'runtime:world-inspect')",
      );
      expect((await post({})).status).toBe(403);
      await owner.sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling =
        '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`);
      const search = async (filters: object) => {
        const result = await post(filters);
        expect(result.status).toBe(200);
        return result.body as { calls: { recordedAtMs: number }[]; nextCursor: unknown };
      };
      const first = await search({ traceId });
      expect(first.calls).toHaveLength(1);
      const call = first.calls[0]!;
      expect(call).toMatchObject({
        feature: "talk",
        alias: "actor.pilot",
        decision: "fallback",
        traceId,
        commandId: null,
        actorId,
        sessionId,
        runId,
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        callId: expect.any(String),
        costMicrousd: 13,
        reservedMicrousd: 1000,
        requestSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        outputSha256: createHash("sha256")
          .update('{"reply":"Private fallback answer","command":null}')
          .digest("hex"),
        attempts: [
          {
            routeId: "native.breaker.primary",
            model: "scripted-overload",
            responseModel: null,
            outcome: "unavailable",
            httpStatus: 503,
            latencyMs: 17,
            firstByteMs: null,
          },
          {
            routeId: "native.fallback",
            model: "fallback-pinned",
            responseModel: "fallback-served",
            outcome: "completed",
            httpStatus: null,
            latencyMs: 31,
            firstByteMs: 23,
            inputTokens: 41,
            outputTokens: 13,
            cachedInputTokens: 7,
            cacheWriteInputTokens: 5,
            reasoningTokens: 3,
          },
        ],
      });
      expect(JSON.stringify(first)).not.toMatch(/Private fallback answer|fixture:breaker/u);
      expect(await search({ runId })).toEqual(first);
      const second = await search({ commandId });
      expect(second.calls).toMatchObject([
        { commandId, costMicrousd: null, reservedMicrousd: 1000 },
      ]);
      const page = await search({ limit: 1 });
      expect(page.calls).toEqual(second.calls);
      expect(page.nextCursor).toBeTruthy();
      expect(await search({ limit: 1, cursor: page.nextCursor })).toEqual(first);
      expect(
        await search({ fromMs: call.recordedAtMs, toMs: second.calls[0]!.recordedAtMs }),
      ).toEqual(first);
      expect(
        await owner.sql(
          "SELECT string_agg(decision, ',' ORDER BY access_id) FROM clockgrove.inspector_accesses",
        ),
      ).toBe("deny,deny,allow,allow,allow,allow,allow,allow");

      const costs = (groupBy: string, toMs: number) =>
        owner.request("/v1/runtime/model-costs/query", {
          ...scope,
          fromMs: call.recordedAtMs,
          toMs,
          groupBy,
        });
      const end = second.calls[0]!.recordedAtMs;
      expect((await costs("world", end + 1)).status).toBe(403);
      await owner.sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
        SELECT p.tenant_id,p.world_id,p.timeline_id,p.space_id,m.principal_id,'costs:'||p.space_id,
          m.persona_id,m.roles,m.grants,m.privacy_ceiling,now()
        FROM clockgrove.timeline_partitions p JOIN clockgrove.world_memberships m USING(tenant_id,world_id,timeline_id)
        WHERE m.principal_id='principal-runtime' ON CONFLICT DO NOTHING`);
      const known = {
        calls: 1,
        knownCostMicrousd: 13,
        lowerBound: false,
        unknownCalls: 0,
        inputTokens: 41,
        outputTokens: 13,
        cachedInputTokens: 7,
        cacheWriteInputTokens: 5,
        reasoningTokens: 3,
      };
      const combined = { ...known, calls: 2, lowerBound: true, unknownCalls: 1 };
      expect((await costs("world", end + 1)).body).toEqual({
        total: combined,
        byActor: [{ actorId, ...combined }],
        byFeature: [{ feature: "talk", ...combined }],
      });
      expect((await costs("day", end)).body).toEqual({
        days: [
          {
            day: new Date(call.recordedAtMs).toISOString().slice(0, 10),
            total: known,
            byActor: [{ actorId, ...known }],
            byFeature: [{ feature: "talk", ...known }],
          },
        ],
      });
      expect(
        await owner.sql(`SELECT string_agg(decision,',' ORDER BY access_id) FROM
        (SELECT * FROM clockgrove.inspector_accesses ORDER BY access_id DESC LIMIT 3) recent`),
      ).toBe("deny,allow,allow");

      await owner.sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling =
        '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'`);
      await owner.sql(`CREATE FUNCTION clockgrove.reject_settlement() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'interrupted settlement'; END $$;
        CREATE TRIGGER reject_settlement BEFORE UPDATE OF evidence ON clockgrove.model_calls
        FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_settlement()`);
      await talk("unsettled", "fixture:breaker fallback");
      await owner.sql("DROP TRIGGER reject_settlement ON clockgrove.model_calls");
      expect(
        await owner.sql("SELECT count(*) FROM clockgrove.model_calls WHERE evidence IS NULL"),
      ).toBe("1");
      const recovered = { ...combined, calls: 3, knownCostMicrousd: 26 };
      expect((await costs("world", 8_640_000_000_000_000)).body).toEqual({
        total: recovered,
        byActor: [{ actorId, ...recovered }],
        byFeature: [{ feature: "talk", ...recovered }],
      });
      const agent = (op: string) =>
        owner.request("/actor-agent", { scope: owner.scope, actorId, op });
      const turn = { ...scope, sessionId, messageId: "cancel" };
      const held = owner.request("/v1/runtime/talk", {
        ...turn,
        text: "fixture:breaker fallback hold",
      });
      await expect.poll(async () => (await agent("arming")).body).toMatchObject({ held: true });
      const cancelledRun = await owner.sql(
        "SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id='cancel'",
      );
      expect((await search({ runId: cancelledRun })).calls).toEqual([]);
      expect((await owner.request("/v1/runtime/turns/cancel", turn)).body).toMatchObject({
        phase: "cancelled",
      });
      await agent("release");
      expect((await held).body).toEqual({ error: "turn_cancelled" });
      expect((await search({ runId: cancelledRun })).calls).toMatchObject([
        {
          decision: "fallback",
          costMicrousd: 13,
          attempts: [{ httpStatus: 503 }, { responseModel: "fallback-served" }],
        },
      ]);
      expect(
        await owner.sql("SELECT status FROM clockgrove.agent_runs WHERE input_message_id='cancel'"),
      ).toBe("cancelled");
    });
  },
  60_000,
);
