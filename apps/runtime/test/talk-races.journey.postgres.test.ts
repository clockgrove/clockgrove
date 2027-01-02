// test-tier: 1
// test-seconds: 23
// test-claim: Prompt invalidation between claim and admission replaces an attempt without spending twice. Reclaims omit forgotten replies, repeated invalidation allows resend and undo closes an archived turn. Physical activity alone keeps the attempt. Session deletion and canonical death finish during a pending talk and prevent model spending.
// test-reason: The native actor must hold its lease across a real PostgreSQL undo and world command.

import { decodeConversationSession } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { withResearchFixture } from "./research-node-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it.skipIf(isNativeWorldOwnerChild())("owns the talk race fixture", async () => {
  await withResearchFixture(() =>
    runNativeWorldOwnerProcess(
      "apps/runtime/test/talk-races.journey.postgres.test.ts",
      "fixture/reference",
      {
        prepare: async (fixture) => {
          const { truthOf } = await import("./world-fixture.js");
          await truthOf(fixture)(
            `UPDATE clockgrove.world_memberships
              SET grants = array_append(grants, 'runtime:world-observe'),
                  privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`,
          );
        },
      },
    ),
  );
});

it.skipIf(!isNativeWorldOwnerChild())(
  "rebuilds only when the prompt epoch moves before admission",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const actorId = "fixture.keeper";
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, "local-reader-session");
      const agent = async (fields: object) =>
        expect(
          (await post("/actor-agent", { scope: owner.scope, actorId, ...fields })).status,
        ).toBe(200);
      let { sessionId } = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId })).body,
      );
      const { tenantId, worldId, timelineId } = owner.scope;
      await owner.sql(
        `INSERT INTO clockgrove.undo_lines(tenant_id,world_id,timeline_id) VALUES ('${tenantId}','${worldId}','${timelineId}') ON CONFLICT DO NOTHING`,
      );
      for (const messageId of [
        "activity",
        "invalidation",
        "twice",
        "archived",
        "deleted",
        "death",
      ]) {
        if (messageId === "deleted" || messageId === "death") {
          sessionId = decodeConversationSession(
            (await post("/v1/runtime/conversations/create", { actorId })).body,
          ).sessionId;
        }
        const row = `FROM clockgrove.conversation_turn_fibers WHERE session_id='${sessionId}' AND message_id='${messageId}'`;
        const prior = messageId === "twice" ? "invalidation" : "activity";
        const runStatus = () =>
          owner.sql(`SELECT status FROM clockgrove.agent_runs WHERE run_id=(SELECT run_id ${row})`);
        const includesReply = () =>
          owner.sql(
            `SELECT entries @> '[{"source":"message","sourceId":"${prior}:reply","decision":"included"}]' FROM clockgrove.context_manifests WHERE run_id=(SELECT run_id ${row})`,
          );
        // Seed the durable markers that media deletion leaves on a previously heard reply.
        const forgetReply = async () => {
          expect(await includesReply()).toBe("t");
          await owner.sql(`INSERT INTO clockgrove.media_forgettings(tenant_id,world_id,object_id) VALUES ('${tenantId}','${worldId}','photo-${messageId}');
                INSERT INTO clockgrove.media_forgotten_runs(tenant_id,world_id,run_id,object_id,marked_at)
                SELECT tenant_id,world_id,run_id,'photo-${messageId}',now() FROM clockgrove.agent_runs WHERE session_id='${sessionId}' AND input_message_id='${prior}'`);
        };
        await agent({ op: "fault", phase: "hold:model_running" });
        const send = () =>
          post("/v1/runtime/talk", {
            sessionId,
            messageId,
            text: "fixture:breaker grounded",
          });
        const pending = send();
        await expect.poll(() => owner.sql(`SELECT phase ${row}`)).toBe("model_running");
        if (messageId !== "twice") await agent({ op: "fault", phase: null });
        try {
          if (messageId === "activity") {
            const time = BigInt(
              await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"),
            );
            const revision = () =>
              owner.sql("SELECT max(revision) FROM clockgrove.partition_states");
            const before = await revision();
            expect(
              (await owner.submit(advanceCommand(owner.world, "busy", time + 60000n, null))).status,
            ).toBe(200);
            expect(await revision()).not.toBe(before);
          } else if (messageId === "deleted") {
            expect((await post("/v1/runtime/conversations/delete", { sessionId })).status).toBe(
              200,
            );
            expect(
              await owner.sql(
                `SELECT state FROM clockgrove.conversation_sessions WHERE session_id='${sessionId}'`,
              ),
            ).toBe("deleted");
          } else if (messageId === "death") {
            // Same keeper lifetime and advance budget as lifecycle-sessions.postgres.test.ts.
            const death = await owner.submit(
              advanceCommand(owner.world, "keeper-death", 10800000000n, null, {
                maxInputs: 1024,
                maxEvents: 4096,
              }),
            );
            expect(death.status, JSON.stringify(death.body)).toBe(200);
            expect(
              await owner.sql(
                `SELECT count(*) FROM clockgrove.events WHERE event_type='lifecycle.died' AND payload->>'lifecycleActorId'='${actorId}'`,
              ),
            ).toBe("1");
          } else {
            // An unrelated undo point made after claim leaves the talk in flight.
            const partitionId = await owner.sql(
              `SELECT partition_id FROM clockgrove.conversation_sessions WHERE session_id='${sessionId}'`,
            );
            if (messageId === "invalidation") {
              await forgetReply();
            }
            if (messageId !== "archived")
              await owner.sql(`INSERT INTO clockgrove.undo_points(tenant_id,world_id,timeline_id,principal_id,command_id,entry,xid,seen)
 VALUES ('${tenantId}','${worldId}','${timelineId}','principal-runtime','after-claim-${messageId}',false,pg_current_xact_id(),pg_current_snapshot())`);
            const opened = {
              tenantId,
              timelineId,
              commandId: `undo-${messageId}`,
              route: { partitionId },
            };
            const taken =
              await owner.sql(`SET ROLE clockgrove_runtime; SET app.tenant_id='${tenantId}'; SET app.principal_id='principal-runtime';
 SET app.journal_command='${JSON.stringify(opened)}'; SELECT clockgrove.take_back('{"kind":"undo"}',false)->>'acts'`);
            expect(taken.split("\n").at(-1)).toBe("1");
          }
        } finally {
          await agent({ op: "release" });
        }
        if (messageId === "twice") {
          try {
            await expect.poll(() => owner.sql(`SELECT attempt ${row}`)).toBe("2");
            await agent({ op: "fault", phase: null });
            await forgetReply();
          } finally {
            await agent({ op: "release" });
          }
          expect((await pending).status).toBe(409);
          expect(await owner.sql(`SELECT phase||'/'||research_model_steps ${row}`)).toBe(
            "model_running/0",
          );
          expect(await runStatus()).toBe("abandoned");
          expect((await send()).status).toBe(200);
          expect(await includesReply()).toBe("f");
          expect(
            await owner.sql(`SELECT phase||'/'||attempt||'/'||research_model_steps ${row}`),
          ).toBe("completed/3/1");
          continue;
        }
        if (messageId === "archived" || messageId === "deleted" || messageId === "death") {
          expect((await pending).status).toBe(409);
          expect(await owner.sql(`SELECT phase||'/'||research_model_steps ${row}`)).toBe(
            "failed/0",
          );
          expect(await runStatus()).toBe("failed");
          continue;
        }
        expect((await pending).status).toBe(200);
        if (messageId === "invalidation") expect(await includesReply()).toBe("f");
        expect(
          await owner.sql(`SELECT phase||'/'||attempt||'/'||research_model_steps ${row}`),
        ).toBe(messageId === "activity" ? "completed/1/1" : "completed/2/1");
      }
    });
  },
);
