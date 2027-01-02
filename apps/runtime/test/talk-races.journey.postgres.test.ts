// test-tier: 1
// test-seconds: 17
// test-claim: Prompt invalidation between claim and admission replaces an attempt without spending twice. Physical activity alone keeps the attempt.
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
      const { sessionId } = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId })).body,
      );
      const { tenantId, worldId, timelineId } = owner.scope;
      await owner.sql(
        `INSERT INTO clockgrove.undo_lines(tenant_id,world_id,timeline_id) VALUES ('${tenantId}','${worldId}','${timelineId}') ON CONFLICT DO NOTHING`,
      );
      for (const messageId of ["activity", "invalidation"]) {
        const row = `FROM clockgrove.conversation_turn_fibers WHERE session_id='${sessionId}' AND message_id='${messageId}'`;
        await agent({ op: "fault", phase: "hold:model_running" });
        const pending = post("/v1/runtime/talk", {
          sessionId,
          messageId,
          text: "fixture:breaker grounded",
        });
        await expect.poll(() => owner.sql(`SELECT phase ${row}`)).toBe("model_running");
        await agent({ op: "fault", phase: null });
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
          } else {
            // An unrelated undo point made after claim leaves the talk in flight.
            const partitionId = await owner.sql(
              `SELECT partition_id FROM clockgrove.conversation_sessions WHERE session_id='${sessionId}'`,
            );
            await owner.sql(`INSERT INTO clockgrove.undo_points(tenant_id,world_id,timeline_id,principal_id,command_id,entry,xid,seen)
 VALUES ('${tenantId}','${worldId}','${timelineId}','principal-runtime','after-claim',false,pg_current_xact_id(),pg_current_snapshot())`);
            const opened = { tenantId, timelineId, commandId: "undo", route: { partitionId } };
            const taken =
              await owner.sql(`SET ROLE clockgrove_runtime; SET app.tenant_id='${tenantId}'; SET app.principal_id='principal-runtime';
 SET app.journal_command='${JSON.stringify(opened)}'; SELECT clockgrove.take_back('{"kind":"undo"}',false)->>'acts'`);
            expect(taken.split("\n").at(-1)).toBe("1");
          }
        } finally {
          await agent({ op: "release" });
        }
        expect((await pending).status).toBe(200);
        expect(
          await owner.sql(`SELECT phase||'/'||attempt||'/'||research_model_steps ${row}`),
        ).toBe(messageId === "activity" ? "completed/1/1" : "completed/2/1");
      }
    });
  },
);
