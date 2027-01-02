// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 24.2
// test-claim: A funded preview talks through the fake channel with its scripted model and audits
//   the unopened live provider binding; a live fixture turn still succeeds
import {
  type ContextInspection,
  decodeBrowserScope,
  decodeConversationSession,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { FakeConversationAdapter } from "../src/channel-adapters.js";
import { withClient } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

const file = "apps/runtime/test/preview-model-provider.journey.postgres.test.ts";

it.skipIf(isNativeWorldOwnerChild())(
  "runs the provider policy on both first-party channel fixtures",
  () => runNativeWorldOwnerProcess(file, "fixture/reference"),
  210_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "a funded preview uses its fixture model and audits the live provider binding",
  async () => {
    const transport: string[] = [];
    await withNativeWorldOwner(
      async (owner) => {
        const live = owner.scope.timelineId;
        await owner.sql(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-author','runtime:world-observe'],
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
        WHERE timeline_id='${live}' AND principal_id='principal-runtime'`);
        const { branchTimelineId: branch } = await forkAsFixtureMember(owner, "provider-fixture", {
          modelCallLimit: 2,
        });
        await grantFixtureConversation(owner, branch);
        const otherSpace = "fixture.zz-household-store";
        await owner.sql(`INSERT INTO clockgrove.world_memberships
          (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,'${otherSpace}',principal_id,'member-provider-other-space',persona_id,roles,grants,privacy_ceiling,committed_at
          FROM clockgrove.world_memberships WHERE tenant_id='${owner.scope.tenantId}' AND world_id='${owner.scope.worldId}'
            AND timeline_id='${branch}' AND space_id='${owner.scope.spaceId}' AND principal_id='principal-runtime'`);
        const channel = (timelineId: string, spaceId = owner.scope.spaceId) =>
          new FakeConversationAdapter(
            async (path, input) => {
              const response = await owner.request(path, input);
              expect(response.status, JSON.stringify(response.body)).toBe(200);
              return response.body;
            },
            decodeBrowserScope({ ...owner.scope, timelineId, spaceId }),
          );
        const talk = async (timelineId: string, message: string, messageId = "provider-turn") => {
          const adapter = channel(timelineId);
          const session = decodeConversationSession(
            await adapter.create("fixture.keeper", "policy-fixture"),
          );
          return decodeTalkReceipt(await adapter.talk(session.sessionId, messageId, message));
        };
        const preview = await talk(branch, "Hello, Keeper.");
        expect(preview.turn.model).toBe("scripted-fixture-v1");
        expect(preview.reply.text).toBe(
          "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
        );
        const session = preview.session;
        const participant = session.participants[0]!;
        const readDecisions = () =>
          withClient(owner.fixture.environment, (db) =>
            withClientTransaction(
              db,
              {
                authorization: {
                  tenantId: session.scope.tenantId,
                  principalId: participant.principalId,
                  privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
                },
              },
              async () =>
                (
                  await db.query(
                    `SELECT reservation_ordinal::text AS ordinal,message_id,principal_id,timeline_id,space_id,
              session_id,actor_id,world_id,reason_code,run_id,recorded_at FROM clockgrove.preview_model_binding_denials
              WHERE tenant_id=$1 ORDER BY reservation_ordinal`,
                    [session.scope.tenantId],
                  )
                ).rows,
            ),
          );
        const privileges = await withClient(owner.fixture.environment, (db) =>
          db.query(
            `SELECT has_table_privilege(current_user,$1,'SELECT') AS can_read,
                  has_table_privilege(current_user,$1,'INSERT,UPDATE,DELETE,TRUNCATE') AS can_write`,
            ["clockgrove.preview_model_binding_denials"],
          ),
        );
        expect(privileges.rows).toEqual([{ can_read: true, can_write: false }]);
        const first = await readDecisions();
        const expected = {
          principal_id: participant.principalId,
          session_id: session.sessionId,
          timeline_id: branch,
          space_id: session.scope.spaceId,
          actor_id: session.actorId,
          world_id: session.scope.worldId,
          reason_code: "preview_credential_denied",
          run_id: expect.any(String),
        };
        expect(first).toMatchObject([{ ...expected, ordinal: "1", message_id: "provider-turn" }]);
        expect(
          decodeTalkReceipt(
            await channel(branch, otherSpace).talk(
              preview.session.sessionId,
              "provider-turn",
              "Hello, Keeper.",
            ),
          ),
        ).toEqual(preview);
        for (const operation of ["status", "cancel"]) {
          const response = await owner.request(`/v1/runtime/turns/${operation}`, {
            version: 1,
            ...owner.scope,
            timelineId: branch,
            spaceId: otherSpace,
            sessionId: preview.session.sessionId,
            messageId: "provider-turn",
          });
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          expect(response.body).toMatchObject({ phase: "completed" });
        }
        expect(await readDecisions()).toEqual(first);
        await owner.sql(`UPDATE clockgrove.world_memberships
          SET privacy_ceiling='{"version":1,"allowedCategories":["conversation","private_cognition","operator_evidence"]}'
          WHERE tenant_id='${owner.scope.tenantId}' AND world_id='${owner.scope.worldId}'
            AND timeline_id='${branch}' AND space_id='${session.scope.spaceId}'
            AND principal_id='principal-runtime'`);
        const second = decodeTalkReceipt(
          await channel(branch, otherSpace).talk(
            session.sessionId,
            "provider-followup",
            "Thank you, Keeper.",
          ),
        );
        expect(second.reply.text).toBe(
          "Scripted fixture reply: you have said 2 things to me in this conversation.",
        );
        expect(second.turn.model).toBe("scripted-fixture-v1");
        const inspection = await owner.request("/v1/runtime/context/inspect", {
          version: 1,
          ...session.scope,
          sessionId: session.sessionId,
          turn: 2,
        });
        expect(inspection.status, JSON.stringify(inspection.body)).toBe(200);
        expect(
          (inspection.body as ContextInspection).manifest.entries.filter(
            (entry) => entry.source === "personality",
          ),
        ).toEqual([]);
        await owner.sql(`UPDATE clockgrove.world_memberships
          SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
          WHERE tenant_id='${owner.scope.tenantId}' AND world_id='${owner.scope.worldId}'
            AND timeline_id='${branch}' AND space_id='${session.scope.spaceId}'
            AND principal_id='principal-runtime'`);
        const both = await readDecisions();
        expect(both).toMatchObject([
          first[0],
          { ...expected, ordinal: "2", message_id: "provider-followup" },
        ]);
        await owner.sql(`INSERT INTO clockgrove.world_modes
          (tenant_id,world_id,timeline_id,space_id,mode,reason,principal_id,updated_at)
          VALUES ('${owner.scope.tenantId}','${owner.scope.worldId}','${branch}','${otherSpace}',
            'active',NULL,'principal-runtime',statement_timestamp()),
          ('${owner.scope.tenantId}','${owner.scope.worldId}','${branch}','${session.scope.spaceId}',
            'read_only','maintenance','principal-runtime',statement_timestamp())`);
        expect(
          await owner.request("/v1/runtime/talk", {
            version: 1,
            ...session.scope,
            spaceId: otherSpace,
            sessionId: session.sessionId,
            messageId: "provider-read-only",
            text: "Another question, Keeper.",
          }),
        ).toMatchObject({ status: 409, body: { error: "world_mode_refused" } });
        expect(
          await owner.sql(`SELECT count(*) FROM clockgrove.conversation_turn_fibers
            WHERE tenant_id='${owner.scope.tenantId}' AND session_id='${session.sessionId}'
              AND message_id='provider-read-only'`),
        ).toBe("0");
        expect(
          decodeTalkReceipt(
            await channel(branch, otherSpace).talk(
              session.sessionId,
              "provider-turn",
              "Hello, Keeper.",
            ),
          ),
        ).toEqual({ ...preview, session: second.session });
        expect((await talk(branch, "Hello, Keeper.")).reply).toEqual(preview.reply);
        expect(await readDecisions()).toEqual(both);
        expect(transport).toEqual([]);
        expect((await talk(live, "fixture:breaker live provider fixture")).reply.text).toBe(
          "Good morning to you.",
        );
        expect(
          await owner.sql(`SELECT concat_ws('|',principal_id,world_id,timeline_id,space_id,decision,reason_code)
        FROM clockgrove.inspector_accesses WHERE tenant_id='${owner.scope.tenantId}'
          AND subject='model-provider-credential'`),
        ).toBe(
          Array(2)
            .fill(
              `principal-runtime|${owner.scope.worldId}|${branch}|${owner.scope.spaceId}|deny|preview_credential_denied`,
            )
            .join("\n"),
        );
        expect(await readDecisions()).toEqual(both);
        expect(transport).toEqual(["/v4/ai/embedding-model"]);
        expect(
          await owner.sql(`WITH revoked AS (UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
          WHERE tenant_id='${owner.scope.tenantId}' AND world_id='${owner.scope.worldId}'
            AND timeline_id='${branch}' AND space_id='${owner.scope.spaceId}' AND principal_id='principal-runtime'
          RETURNING membership_id) SELECT membership_id FROM revoked`),
        ).toBe(`member-${branch}`);
        expect(await readDecisions()).toEqual([]);
        expect(
          await owner.sql(`SELECT count(*) FROM clockgrove.preview_model_binding_denials
          WHERE tenant_id='${owner.scope.tenantId}' AND timeline_id='${branch}' AND session_id='${session.sessionId}'`),
        ).toBe("2");
      },
      {
        embeddingGateway: (request) => {
          transport.push(new URL(request.url).pathname);
          return new Response(null, { status: 503 });
        },
      },
    );
  },
  210_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "refuses channel-binding reuse of a live conversation's provider credential on a preview",
  async () => {
    const transport: string[] = [];
    await withNativeWorldOwner(
      async (owner) => {
        const live = owner.scope.timelineId;
        await owner.sql(`UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-author','runtime:world-observe'],
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
          WHERE timeline_id='${live}' AND principal_id='principal-runtime'`);
        const channel = (timelineId: string) =>
          new FakeConversationAdapter(
            async (path, input) => {
              const response = await owner.request(path, input);
              expect(response.status, JSON.stringify(response.body)).toBe(200);
              return response.body;
            },
            decodeBrowserScope({ ...owner.scope, timelineId }),
          );
        const threadId = "live-channel-binding-reuse";
        const liveSession = decodeConversationSession(
          await channel(live).create("fixture.keeper", threadId),
        );
        const { branchTimelineId: branch } = await forkAsFixtureMember(
          owner,
          "channel-binding-reuse",
          { modelCallLimit: 1 },
        );
        await grantFixtureConversation(owner, branch);
        // The hostile thread identifier is identical; the canonical channel lookup must keep its timeline scope.
        const previewSession = decodeConversationSession(
          await channel(branch).create("fixture.keeper", threadId),
        );
        expect(previewSession.sessionId).not.toBe(liveSession.sessionId);
        expect([previewSession.threadId, liveSession.threadId]).toEqual([threadId, threadId]);
        const receipt = decodeTalkReceipt(
          await channel(branch).talk(previewSession.sessionId, "binding-reuse", "Hello, Keeper."),
        );
        expect(receipt.turn.model).toBe("scripted-fixture-v1");
        expect(transport).toEqual([]);
        const participant = previewSession.participants[0]!;
        expect(
          await owner.sql(`SELECT principal_id||'|'||world_id||'|'||timeline_id||'|'||space_id||'|'||session_id||'|'||actor_id||'|'||message_id||'|'||reservation_ordinal||'|'||reason_code
            FROM clockgrove.preview_model_binding_denials WHERE timeline_id='${branch}'`),
        ).toBe(
          `${participant.principalId}|${owner.scope.worldId}|${branch}|${owner.scope.spaceId}|${previewSession.sessionId}|fixture.keeper|binding-reuse|1|preview_credential_denied`,
        );
        expect(
          await owner.sql(`SELECT timeline_id||'|'||principal_id||'|'||subject||'|'||decision||'|'||reason_code
          FROM clockgrove.inspector_accesses WHERE subject='model-provider-credential'`),
        ).toBe(
          `${branch}|${participant.principalId}|model-provider-credential|deny|preview_credential_denied`,
        );
        expect(
          decodeConversationSession(await channel(live).create("fixture.keeper", threadId)),
        ).toEqual(liveSession);
        expect(
          (
            await owner.sql(
              `SELECT count(*) FROM clockgrove.channel_bindings WHERE thread_id='${threadId}'`,
            )
          ).trim(),
        ).toBe("2");
      },
      {
        embeddingGateway: (request) => {
          transport.push(new URL(request.url).pathname);
          return new Response(null, { status: 503 });
        },
      },
    );
  },
  210_000,
);
