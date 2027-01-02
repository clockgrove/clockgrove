// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7.8
// test-claim: A scripted Talk fallback retains both routes and unknown costs through audited, paged
//   operator reads by trace, run, command and time window. Settlement shares the reply transaction.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { decodeConversationSession, decodeRunWalk, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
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
      // A transaction-local marker survives the evidence subtransaction but
      // disappears if the owner settles the call separately from the messages.
      await owner.sql(`CREATE FUNCTION clockgrove.mark_talk_bill() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF TG_TABLE_NAME='model_calls' THEN
            PERFORM set_config('test.settled_run',NEW.run_id,true);
          ELSIF NOT EXISTS (SELECT FROM clockgrove.agent_runs WHERE input_message_id='first'
              AND run_id=current_setting('test.settled_run',true)) THEN
            RAISE EXCEPTION 'message without settlement';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER mark_bill AFTER UPDATE OF evidence ON clockgrove.model_calls
          FOR EACH ROW EXECUTE FUNCTION clockgrove.mark_talk_bill();
        CREATE TRIGGER check_bill BEFORE INSERT ON clockgrove.conversation_messages
          FOR EACH ROW WHEN (NEW.message_id='first:reply') EXECUTE FUNCTION clockgrove.mark_talk_bill()`);
      expect((await talk("first", "fixture:breaker fallback")).reply.text).toContain(
        "Good evening to you.",
      );
      // The call evidence, bill and reply must become visible together.
      expect(
        await owner.sql(`SELECT (st.xmin = m.xmin)::text || '/' || st.cost_microusd
        FROM clockgrove.model_calls c JOIN clockgrove.agent_runs r USING (tenant_id,run_id)
        JOIN clockgrove.run_steps st USING (tenant_id,run_id)
        JOIN clockgrove.conversation_messages m ON m.session_id=r.session_id AND m.message_id='first:reply'
        WHERE r.input_message_id='first' AND st.kind='model_attempt' AND c.evidence IS NOT NULL`),
      ).toBe("true/13");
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
        return result.body as {
          calls: { callId: string; recordedAtMs: number }[];
          nextCursor: unknown;
        };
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
          .update('{"reply":[{"text":"Good evening to you."}],"command":null}')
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
      expect(JSON.stringify(first)).not.toMatch(/Good evening to you\.|fixture:breaker/u);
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

      const walk = async (shown: boolean, erased = false) => {
        const { body, status } = await owner.request("/v1/runtime/runs/inspect", {
          ...scope,
          runId,
        });
        expect(status).toBe(200);
        if (!shown) {
          expect(body).toMatchObject({ runs: [{ promptWithheldReason: "conversation_required" }] });
          expect(JSON.stringify(body)).not.toContain("fixture:breaker");
        } else if (erased) {
          const step = decodeRunWalk(body).runs[0]?.steps.find((s) => s.kind === "model_attempt");
          expect(step).toMatchObject({
            modelCallIds: [call.callId],
            input: { text: null },
            inputWithheldReason: "erased",
            output: { text: expect.stringContaining("Good evening to you.") },
          });
        } else expect(JSON.stringify(body)).toContain("fixture:breaker");
        expect(
          JSON.parse(
            await owner.sql(`SELECT calls FROM clockgrove.inspection_outcomes
          WHERE operation='runs/inspect' ORDER BY outcome_id DESC LIMIT 1`),
          ),
        ).toEqual([
          { callId: call.callId, shown, ...(!shown && { reason: "conversation_required" }) },
        ]);
      };
      await walk(false);
      await owner.sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling =
        '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}'`);
      await walk(true);
      await owner.sql(`UPDATE clockgrove.artifact_references
        SET inline_content = NULL, erased_at = statement_timestamp()
        WHERE artifact_id = (SELECT prompt_artifact_id FROM clockgrove.agent_runs
          WHERE input_message_id = 'first')`);
      await walk(true, true);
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

const attributes = (values: { key: string; value: Record<string, string> }[]) =>
  Object.fromEntries(values.map(({ key, value }) => [key, Object.values(value)[0]]));

it.skipIf(!isNativeWorldOwnerChild())(
  "exports one contentless trace for a scripted Talk command and independent delta metrics",
  async () => {
    const bodies: string[] = [];
    const receiver = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        bodies.push(body);
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
    process.env.TELEMETRY_OTLP_ENDPOINT = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
    process.env.TELEMETRY_PSEUDONYM_KEY = "telemetry-pseudonym-test-key";
    try {
      await withNativeWorldOwner(async (owner) => {
        const scope = { version: 1, ...owner.scope };
        await owner.sql(`UPDATE clockgrove.world_memberships
          SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe','runtime:world-command'])),
          persona_id = 'persona-caretaker',
          privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
        const { sessionId } = decodeConversationSession(
          (
            await owner.request("/v1/runtime/conversations/create", {
              ...scope,
              actorId: "fixture.companion",
            })
          ).body,
        );
        const revision = BigInt(
          await owner.sql("SELECT revision::text FROM clockgrove.partition_states"),
        );
        const move = {
          ...advanceCommand(owner.world, "visit-keeper", 0n, revision),
          type: "movement.start",
          payload: {
            schemaVersion: 1,
            objectId: "fixture.companion",
            destination: {
              kind: "pose",
              pose: {
                coordinates: [15000n, 8000n],
                frameId: "frame-grove",
                frameVersion: 1,
              },
            },
            unitsPerSecond: 1000n,
          },
        };
        expect((await owner.submit(move, {}, "local-reader-session")).status).toBe(200);
        const metrics = (from = 0) =>
          bodies
            .slice(from)
            .flatMap((body) => JSON.parse(body).resourceMetrics?.[0].scopeMetrics[0].metrics ?? []);
        await expect
          .poll(() => metrics().map((metric) => metric.name), { timeout: 30_000 })
          .toContain("clockgrove.commands");
        const afterMove = bodies.length;
        const traceId = "aabbccddeeff00112233445566778899";
        const text = "fixture:breaker fallback Aria Verne guest-fixture-419 tell";
        const result = await owner.request(
          "/v1/runtime/talk",
          { ...scope, sessionId, messageId: "private-message-419", text },
          undefined,
          undefined,
          { traceparent: `00-${traceId}-1234567890abcdef-01` },
        );
        expect(result.status).toBe(200);
        const receipt = decodeTalkReceipt(result.body);
        expect(receipt.reply.text).toContain("Good evening to you.");
        expect(receipt.command).toMatchObject({
          status: "committed",
          commandId: expect.any(String),
        });
        const trace = () =>
          bodies
            .flatMap((body) => JSON.parse(body).resourceSpans?.[0].scopeSpans[0].spans ?? [])
            .filter((span) => span.traceId === traceId);
        await expect
          .poll(() => trace().map((span) => span.name), { timeout: 30_000 })
          .toEqual(
            expect.arrayContaining([
              "clockgrove.request",
              "clockgrove.command",
              "clockgrove.pass.perception",
              "chat fallback-pinned",
            ]),
          );
        const spans = trace();
        const span = (name: string) => {
          const matches = spans.filter((entry) => entry.name === name);
          expect(matches).toHaveLength(1);
          return matches[0];
        };
        const requestId = result.traceresponse?.split("-")[2];
        expect(requestId).toMatch(/^[a-f0-9]{16}$/u);
        expect(span("clockgrove.request")).toMatchObject({
          spanId: requestId,
          parentSpanId: "1234567890abcdef",
        });
        expect(span("clockgrove.command").parentSpanId).toBe(requestId);
        expect(span("clockgrove.pass.perception").parentSpanId).toBe(
          span("clockgrove.command").spanId,
        );
        const call = span("chat fallback-pinned");
        expect(call.parentSpanId).toBe(requestId);
        expect(attributes(call.attributes)).toMatchObject({
          "gen_ai.operation.name": "chat",
          "gen_ai.request.model": "fallback-pinned",
          "gen_ai.response.model": "fallback-served",
          "gen_ai.usage.input_tokens": "41",
          "gen_ai.usage.output_tokens": "13",
        });
        await owner.request("/v1/runtime/talk", {
          ...scope,
          sessionId,
          messageId: "failure",
          text: "fixture:breaker overload",
        });
        await expect
          .poll(() => metrics(afterMove).map((metric) => metric.name), { timeout: 30_000 })
          .toEqual(
            expect.arrayContaining([
              "clockgrove.command.duration",
              "clockgrove.model.cost_microusd",
              "clockgrove.model.failures",
            ]),
          );
        const values: Record<string, number> = {};
        for (const metric of metrics(afterMove)) {
          const event = [
            "clockgrove.model.calls.event",
            "clockgrove.model.cost_microusd.event",
          ].includes(metric.name);
          const data = event ? metric.gauge : (metric.sum ?? metric.histogram);
          if (!event) expect(data.aggregationTemporality).toBe(1);
          const calls =
            metric.name === "clockgrove.model.calls" ||
            metric.name === "clockgrove.model.calls.event";
          for (const point of data.dataPoints) {
            const labels = attributes(point.attributes);
            expect(
              Object.keys(labels).filter(
                (key) =>
                  ![
                    "clockgrove.world.id",
                    "clockgrove.feature",
                    "clockgrove.outcome",
                    "gen_ai.request.model",
                    ...(calls
                      ? ["clockgrove.alias", "clockgrove.cost.unknown", "clockgrove.fallback"]
                      : []),
                  ].includes(key),
              ),
            ).toEqual([]);
            expect(labels["clockgrove.world.id"]).toBe(scope.worldId);
            if (calls && labels["gen_ai.request.model"] === "fallback-pinned") {
              expect(labels).toMatchObject({
                "clockgrove.alias": "actor.pilot",
                "clockgrove.cost.unknown": "false",
                "clockgrove.fallback": "true",
              });
            }
            if (
              metric.name.startsWith("clockgrove.command") ||
              labels["gen_ai.request.model"] === "fallback-pinned" ||
              metric.name === "clockgrove.model.failures"
            ) {
              values[metric.name] = Number(point.asInt ?? point.sum);
            }
          }
        }
        expect(values).toMatchObject({
          "clockgrove.commands": 1,
          "clockgrove.command.duration": expect.any(Number),
          "clockgrove.model.calls": 1,
          "clockgrove.model.calls.event": 1,
          "clockgrove.model.failures": 1,
          "clockgrove.model.cost_microusd": 13,
          "clockgrove.model.cost_microusd.event": 13,
          "gen_ai.client.operation.duration": 0.048,
          "clockgrove.model.time_to_first_text": 0.04,
          "gen_ai.client.token.usage": 54,
          "clockgrove.model.tokens.input": 41,
          "clockgrove.model.tokens.output": 13,
          "clockgrove.model.tokens.cached_input": 7,
          "clockgrove.model.tokens.cache_write_input": 5,
          "clockgrove.model.tokens.reasoning": 3,
        });
      });
      for (const body of bodies) {
        expect(body).not.toMatch(
          /fixture:breaker|Caretaker message:|You may propose at most one world command|Good evening to you\.|Aria Verne|guest-fixture-419|principal-runtime|private-message-419/u,
        );
      }
    } finally {
      delete process.env.TELEMETRY_OTLP_ENDPOINT;
      delete process.env.TELEMETRY_PSEUDONYM_KEY;
      receiver.close();
    }
  },
  60_000,
);
