// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A generated brief pack answers committed authored lines through native Talk without
//   attempting a configured model route.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ConversationParticipant } from "@clockgrove/application";
import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlConversationStore,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { parse } from "yaml";
import {
  REPO_ROOT,
  readEnvelope,
  runExecutable,
  temporaryDirectory,
} from "../../../packages/simulator/test/cli/helpers.js";
import {
  isNativeWorldOwnerChild,
  NATIVE_ARTIFACT_KEYRING,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/brief-scripted-talk.journey.postgres.test.ts";
it("answers generated brief scripts without attempting the configured model route", async () => {
  if (!isNativeWorldOwnerChild()) {
    const scratch = await temporaryDirectory();
    try {
      const pack = join(scratch.path, "pack");
      const brief = parse(
        await readFile(join(REPO_ROOT, "worlds/fixture/world-brief.yaml"), "utf8"),
      );
      // Hosted birth refuses local-only confrontation state; this fixture proves scripted talk.
      brief.confrontations = [];
      const input = join(scratch.path, "hosted-talk.json");
      await writeFile(input, JSON.stringify(brief));
      const generated = await runExecutable([
        "pack",
        "from-brief",
        "--brief",
        input,
        "--out",
        pack,
      ]);
      expect(readEnvelope(generated.stdout).status).toBe("ok");
      await runNativeWorldOwnerProcess(FILE, pack, {
        prepare: async (fixture) => {
          const { truthOf } = await import("./world-fixture.js");
          await truthOf(fixture)(`UPDATE clockgrove.world_memberships
            SET grants = grants || ARRAY['runtime:world-observe'],
            privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
        },
      });
    } finally {
      await scratch.dispose();
    }
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, "local-reader-session");
      const session = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: "brief.actor-1" })).body,
      );
      const answers: string[] = [];
      for (const [index, text] of [
        "fixture:model-down",
        "The keeper needs food, water or shelter from rain.",
      ].entries()) {
        const reply = await post("/v1/runtime/talk", {
          sessionId: session.sessionId,
          messageId: `line-${index}`,
          text,
        });
        expect(reply.status, JSON.stringify(reply.body)).toBe(200);
        answers.push(decodeTalkReceipt(reply.body).reply.text);
      }
      expect(answers).toEqual([
        "A mobile keeper who eats, drinks and remembers the cistern.",
        "The keeper needs food, water or shelter from rain.",
      ]);
      expect(
        await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
      ).toBe("0");
      const conversationSpace = "brief.conversation-space";
      await owner.sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id,
         persona_id, roles, grants, privacy_ceiling, committed_at)
        SELECT tenant_id, world_id, timeline_id, '${conversationSpace}', principal_id,
          membership_id || ':conversation-space', persona_id, roles, grants,
          privacy_ceiling, committed_at
        FROM clockgrove.world_memberships WHERE space_id='${owner.scope.spaceId}';
        INSERT INTO clockgrove.timeline_partitions
          (tenant_id, world_id, timeline_id, partition_id, space_id)
        SELECT tenant_id, world_id, timeline_id, '${conversationSpace}', '${conversationSpace}'
        FROM clockgrove.timeline_partitions WHERE space_id='${owner.scope.spaceId}';
        INSERT INTO clockgrove.streams
          (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id)
        SELECT tenant_id, world_id, timeline_id, '${conversationSpace}', '${conversationSpace}',
          '${conversationSpace}'
        FROM clockgrove.timeline_partitions WHERE space_id='${owner.scope.spaceId}'`);
      const deniedSessions = [
        session.sessionId,
        decodeConversationSession(
          (await post("/v1/runtime/conversations/create", { actorId: "brief.actor-1" })).body,
        ).sessionId,
      ];
      for (const [index, assignment] of [
        `privacy_ceiling = '{"version":1,"allowedCategories":["conversation"]}'`,
        `privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}',
         grants = array_remove(grants, 'runtime:world-observe')`,
      ].entries()) {
        await owner.sql(`UPDATE clockgrove.world_memberships SET ${assignment}
          WHERE space_id='${owner.scope.spaceId}'`);
        const sessionId = deniedSessions[index]!;
        const readable = await post("/v1/runtime/conversations/read", {
          spaceId: conversationSpace,
          sessionId,
        });
        expect(readable.status, JSON.stringify(readable.body)).toBe(200);
        const refused = await post("/v1/runtime/talk", {
          spaceId: conversationSpace,
          sessionId,
          messageId: `scene-denied-${index}`,
          text: "fixture:model-down",
        });
        expect(refused.status, JSON.stringify(refused.body)).toBe(404);
        expect(JSON.stringify(refused.body)).not.toContain(answers[0]);
        expect(await owner.sql("SELECT count(*) FROM clockgrove.agent_runs")).toBe("2");
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
        ).toBe("0");
      }
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.conversation_turn_fibers WHERE message_id LIKE 'scene-denied-%'",
        ),
      ).toBe("0");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id LIKE '%scene-denied-%'",
        ),
      ).toBe("0");
      await owner.sql(`UPDATE clockgrove.world_memberships
        SET grants = grants || ARRAY['runtime:world-observe'],
        privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'
        WHERE space_id='${owner.scope.spaceId}'`);
      const resumed = await post("/v1/runtime/talk", {
        sessionId: deniedSessions[1]!,
        messageId: "after-scene-restored",
        text: "The keeper needs food, water or shelter from rain.",
      });
      expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
      expect(decodeTalkReceipt(resumed.body).reply.text).toBe(answers[1]);
      expect(await owner.sql("SELECT count(*) FROM clockgrove.agent_runs")).toBe("3");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.conversation_messages WHERE message_id LIKE 'scene-denied-%'",
        ),
      ).toBe("0");
      await owner.sql(`CREATE FUNCTION clockgrove.revoke_brief_scene_on_accept() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,clockgrove AS $$
        BEGIN
          IF NEW.message_id='scene-revoked-after-accept' THEN
            UPDATE clockgrove.world_memberships
              SET grants=array_remove(grants,'runtime:world-observe')
              WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id
                AND timeline_id=NEW.timeline_id AND space_id='${owner.scope.spaceId}';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER revoke_brief_scene_on_accept AFTER INSERT
          ON clockgrove.conversation_turn_fibers FOR EACH ROW
          EXECUTE FUNCTION clockgrove.revoke_brief_scene_on_accept()`);
      const revoked = await post("/v1/runtime/talk", {
        spaceId: conversationSpace,
        sessionId: deniedSessions[1]!,
        messageId: "scene-revoked-after-accept",
        text: "fixture:model-down",
      });
      expect(revoked.status, JSON.stringify(revoked.body)).toBe(404);
      expect(
        await owner.sql(`SELECT phase || ':' || attempt || ':' || outcome_code
          FROM clockgrove.conversation_turn_fibers
          WHERE message_id='scene-revoked-after-accept'`),
      ).toBe("failed:0:conversation_not_found");
      await owner.sql(`UPDATE clockgrove.world_memberships
        SET grants=grants || ARRAY['runtime:world-observe']
        WHERE space_id='${owner.scope.spaceId}';
        DROP TRIGGER revoke_brief_scene_on_accept ON clockgrove.conversation_turn_fibers;
        DROP FUNCTION clockgrove.revoke_brief_scene_on_accept()`);
      const afterRevocation = await post("/v1/runtime/talk", {
        sessionId: deniedSessions[1]!,
        messageId: "after-claim-scene-restored",
        text: "The keeper needs food, water or shelter from rain.",
      });
      expect(afterRevocation.status, JSON.stringify(afterRevocation.body)).toBe(200);
      expect(decodeTalkReceipt(afterRevocation.body).reply.text).toBe(answers[1]);
      expect(await owner.sql("SELECT count(*) FROM clockgrove.agent_runs")).toBe("4");
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.conversation_messages
          WHERE message_id='scene-revoked-after-accept'`),
      ).toBe("0");
      expect(
        await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
      ).toBe("0");
      const agent = async (fields: object) => {
        const response = await fetch(new URL("/actor-agent", await owner.origin()), {
          method: "POST",
          headers: { authorization: `Bearer ${await owner.token("local-reader-session")}` },
          body: JSON.stringify({
            version: 1,
            ...owner.scope,
            scope: owner.scope,
            actorId: "brief.actor-1",
            ...fields,
          }),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      await agent({ op: "fault", phase: "accepted" });
      const interruptedInput = {
        sessionId: deniedSessions[1]!,
        messageId: "narrow-status-recovery",
        text: "The keeper needs food, water or shelter from rain.",
      };
      expect(await post("/v1/runtime/talk", interruptedInput)).toEqual({
        status: 503,
        body: { error: "turn_interrupted" },
      });
      expect(
        await owner.sql(`SELECT phase || ':' || attempt
          FROM clockgrove.conversation_turn_fibers
          WHERE message_id='narrow-status-recovery'`),
      ).toBe("accepted:0");
      await agent({ op: "fault", phase: null });
      await owner.sql(`UPDATE clockgrove.world_memberships
        SET privacy_ceiling='{"version":1,"allowedCategories":["conversation"]}'
        WHERE space_id='${conversationSpace}'`);
      const status = await post("/v1/runtime/turns/status", {
        spaceId: conversationSpace,
        sessionId: interruptedInput.sessionId,
        messageId: interruptedInput.messageId,
      });
      expect(status.status, JSON.stringify({ body: status.body, logs: owner.logs() })).toBe(200);
      await expect
        .poll(() => agent({ op: "inspect" }))
        .toMatchObject({
          running: 0,
          recovery: { recoveredTurns: 1 },
        });
      expect(
        await owner.sql(`SELECT phase || ':' || attempt
        FROM clockgrove.conversation_turn_fibers
        WHERE message_id='narrow-status-recovery'`),
      ).toBe("accepted:0");
      expect(await owner.sql("SELECT count(*) FROM clockgrove.agent_runs")).toBe("4");
      const authorizedRetry = await post("/v1/runtime/talk", interruptedInput);
      expect(authorizedRetry.status, JSON.stringify(authorizedRetry.body)).toBe(200);
      expect(decodeTalkReceipt(authorizedRetry.body).reply.text).toBe(answers[1]);
      expect(
        await owner.sql(`SELECT phase || ':' || attempt
        FROM clockgrove.conversation_turn_fibers
        WHERE message_id='narrow-status-recovery'`),
      ).toBe("completed:1");
      expect(await owner.sql("SELECT count(*) FROM clockgrove.agent_runs")).toBe("5");
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.conversation_messages
        WHERE message_id IN ('narrow-status-recovery','narrow-status-recovery:reply')`),
      ).toBe("2");
      await owner.sql(`UPDATE clockgrove.world_memberships
        SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition"]}'
        WHERE space_id='${owner.scope.spaceId}'`);
      const interruptedTool = {
        sessionId: session.sessionId,
        messageId: "retained-tool-evidence",
        text: answers[1]!,
      };
      await agent({ op: "fault", phase: "accepted" });
      expect((await post("/v1/runtime/talk", interruptedTool)).status).toBe(503);
      await agent({ op: "fault", phase: null });
      await owner.withSqlClient(async (client) => {
        const { rows } = await client.query(
          "SELECT principal_id,persona_id FROM clockgrove.conversation_participants WHERE session_id=$1",
          [session.sessionId],
        );
        const member = rows[0] as { principal_id: string; persona_id: string };
        const participant: ConversationParticipant = {
          tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
          principalId: decodeOpaqueId(member.principal_id, "PrincipalId"),
          personaId: decodeOpaqueId(member.persona_id, "WorldPersonaId"),
          privacyCeiling: {
            version: 1,
            allowedCategories: ["public_scene", "conversation", "private_cognition"],
          },
        };
        const keyring = await WebCryptoKeyring.fromJson(NATIVE_ARTIFACT_KEYRING);
        const store = new PostgreSqlConversationStore(
          client,
          new PostgreSqlArtifactStore(client, { keyring }),
        );
        const accepted = (
          await store.openTurns(participant, decodeBrowserScope(owner.scope), "brief.actor-1")
        ).find((fiber) => fiber.messageId === interruptedTool.messageId)!;
        let fiber = (await store.claimTurn(participant, accepted, "interrupted-tool-owner", 0))!;
        fiber = (await store.assembleTurn(participant, fiber))!;
        fiber = (await store.advanceTurn(participant, fiber, "model_running"))!;
        fiber = (await store.answerTurn(participant, fiber, {
          text: "Inspecting",
          command: { capability: "inspect", input: {} },
        }))!;
        const call = {
          callId: "retained-inspection",
          effectId: "retained-effect",
          capability: "inspect",
        };
        fiber = (await store.waitForTool(participant, fiber, call))!;
        fiber = (await store.completeTool(participant, fiber, {
          ...call,
          status: "succeeded",
          code: null,
          text: "Retained evidence",
          resultArtifactId: null,
          grantId: "observe",
        }))!;
        expect((await store.turnInput(participant, fiber)).prompt).toContain("Retained evidence");
      });
      await owner.clock.advance(60_001);
      const recoveredTool = await post("/v1/runtime/talk", interruptedTool);
      expect(recoveredTool.status, JSON.stringify(recoveredTool.body)).toBe(200);
      expect(decodeTalkReceipt(recoveredTool.body).reply.text).toBe(answers[1]);
      expect(
        await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
      ).toBe("0");
      // The native owner installs the configured ModelGateway with unavailable provider adapters.
      // A model-backed attempt would fail and leave a model_attempt row.
    },
    { modelRoutes: false },
  );
});
