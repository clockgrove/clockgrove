import { decodeConversationSession } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { truthOf } from "./world-fixture.js";
import { earnElderGuideEditions } from "./world-owner/earned-field-guide.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/field-guide.journey.postgres.test.ts";
const title = "an elder earns and revises a private rain guide from her own shelter observations";
it.skipIf(isNativeWorldOwnerChild())(
  title,
  () =>
    runNativeWorldOwnerProcess(file, "fixture/reference+elder-and-kit-private-porch", {
      prepare: async (fixture) => {
        await truthOf(fixture)(`
        UPDATE clockgrove.world_memberships SET
          grants = array_append(grants, 'runtime:world-observe'),
          privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition"]}';
        INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
          SELECT DISTINCT tenant_id, 'principal-outsider' FROM clockgrove.world_memberships
          ON CONFLICT DO NOTHING;
        INSERT INTO clockgrove.world_memberships
          (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
           roles, grants, privacy_ceiling, committed_at)
        SELECT tenant_id, world_id, timeline_id, space_id, 'principal-outsider',
          'membership-kit', 'persona-kit', roles, grants, privacy_ceiling, now()
        FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';
        UPDATE clockgrove.world_memberships SET privacy_ceiling =
          '{"version":1,"allowedCategories":["public_scene","conversation"]}'
          WHERE principal_id='principal-outsider';
      `);
      },
    }),
  120_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "preserves the elder's first edition after contradictory shelter evidence",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const { author: actorId, editions } = await earnElderGuideEditions(owner);
        const member = "local-reader-session";
        const kit = "outsider-session-token";
        const post = (path: string, fields: object, credential = member) =>
          owner.request(path, { version: 1, ...owner.scope, ...fields }, credential);
        const session = async (actorId: string, credential: string) => {
          const created = await post("/v1/runtime/conversations/create", { actorId }, credential);
          expect(created.status).toBe(200);
          return decodeConversationSession(created.body).sessionId;
        };
        const elderSession = await session(actorId, member);
        const kitSession = await session("fixture.keeper", kit);
        let turn = 0;
        const use = async (
          sessionId: string,
          credential: string,
          capability: string,
          input: object,
        ) => {
          const messageId = `guide-tool-${++turn}`;
          const response = await post(
            "/v1/runtime/talk",
            {
              sessionId,
              messageId,
              text: `fixture:use ${capability} ${JSON.stringify(input)}`,
            },
            credential,
          );
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          return JSON.parse(
            await owner.sql(`
            SELECT json_build_object('status',s.status,'code',s.outcome_code,
              'result',s.capability_evidence->'result')::text
            FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING(tenant_id,run_id)
            WHERE r.input_message_id='${messageId}' AND s.kind='world_command_proposal'
          `),
          ) as { status: string; code: string | null; result: Record<string, unknown> };
        };
        expect(
          await use(elderSession, member, "subscription.create", {
            eventType: "ClockPolicyChanged",
            input: "Notice a clock policy change.",
          }),
        ).toMatchObject({ status: "succeeded" });
        const documentId = await owner.sql(
          "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
        );
        const shareInput = {
          documentId,
          version: 1,
          audienceActorIds: ["fixture.keeper"],
          recipientActorIds: ["fixture.keeper"],
        };
        expect(
          await use(elderSession, member, "guide.share", {
            ...shareInput,
            recipientActorIds: ["fixture.dependent"],
          }),
        ).toMatchObject({ status: "failed", code: "invalid_input" });
        // Only the porch belief is private under this world's authored disclosure policy.
        expect(
          await owner.sql(
            "SELECT string_agg(summary_withheld::text, ',' ORDER BY version) FROM clockgrove.actor_document_versions",
          ),
        ).toBe("false,true");
        expect(
          await use(elderSession, member, "guide.share", { ...shareInput, version: 2 }),
        ).toMatchObject({
          status: "failed",
          code: "guide_not_found",
        });
        const shared = await use(elderSession, member, "guide.share", shareInput);
        expect(shared.status, JSON.stringify(shared)).toBe("succeeded");
        const read = await use(kitSession, kit, "guide.read", { documentId, version: 1 });
        expect(read.status).toBe("succeeded");
        expect(JSON.stringify(read.result)).toContain("Shelter in fixture.den.");
        // Direct SQL calls must recheck both privacy layers even for existing participants.
        const projectedRead = `clockgrove.read_shared_field_guide('${owner.scope.tenantId}',
          '${owner.scope.worldId}', '${owner.scope.timelineId}', '${kitSession}',
          'fixture.keeper', '${documentId}', 1, NULL)`;
        await owner.sql(`BEGIN;
          SELECT set_config('app.tenant_id','${owner.scope.tenantId}',true);
          SELECT set_config('app.principal_id','principal-outsider',true);
          SELECT set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
          SET LOCAL ROLE clockgrove_runtime;
          DO $$ BEGIN
            IF ${projectedRead}->>'refused' IS DISTINCT FROM 'not_granted' THEN
              RAISE EXCEPTION 'shared guide bypassed runtime conversation ceiling';
            END IF;
          END $$;
          RESET ROLE;
          SELECT set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","conversation"]}',true);
          UPDATE clockgrove.world_memberships SET privacy_ceiling =
            '{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-outsider';
          SET LOCAL ROLE clockgrove_runtime;
          DO $$ BEGIN
            IF ${projectedRead}->>'refused' IS DISTINCT FROM 'not_granted' THEN
              RAISE EXCEPTION 'shared guide bypassed current membership conversation ceiling';
            END IF;
          END $$;
          ROLLBACK;`);
        expect(await use(kitSession, kit, "guide.read", { documentId, version: 1 })).toMatchObject({
          status: "succeeded",
        });
        const sourceIds = JSON.parse(
          await owner.sql(
            "SELECT json_agg(event_id) FROM clockgrove.cognitive_events WHERE actor_id='fixture.companion' AND event_type IN ('EpisodeRecorded','BeliefRevised')",
          ),
        ) as string[];
        for (const id of sourceIds) expect(JSON.stringify(read.result)).not.toContain(id);
        const citation = await use(kitSession, kit, "guide.read", {
          documentId,
          version: 1,
          citationOrdinal: 1,
        });
        expect(citation.status).toBe("succeeded");
        expect(JSON.stringify(citation.result)).toContain("withheld");
        for (const id of sourceIds) expect(JSON.stringify(citation.result)).not.toContain(id);
        expect(await use(kitSession, kit, "guide.read", { documentId, version: 2 })).toMatchObject({
          status: "failed",
        });
        expect(
          await use(elderSession, member, "guide.revoke", { shareId: shared.result.shareId }),
        ).toMatchObject({ status: "succeeded" });
        expect(await use(kitSession, kit, "guide.read", { documentId, version: 1 })).toMatchObject({
          status: "failed",
        });
        expect(
          JSON.parse(
            await owner.sql(`
          SELECT json_agg(json_build_array(e.event_type,e.principal_id,r.status) ORDER BY e.actor_sequence)::text
          FROM clockgrove.cognitive_events e JOIN clockgrove.command_receipts r USING(tenant_id,command_id)
          WHERE e.event_type IN ('FieldGuideShared','FieldGuideShareRevoked')
        `),
          ),
        ).toEqual([
          ["FieldGuideShared", "principal-runtime", "committed"],
          ["FieldGuideShareRevoked", "principal-runtime", "committed"],
        ]);
        expect(
          await owner.sql("SELECT content FROM clockgrove.actor_document_versions WHERE version=1"),
        ).toBe(editions[0]);
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
