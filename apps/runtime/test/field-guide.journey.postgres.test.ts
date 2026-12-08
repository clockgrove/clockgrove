import { decodeConversationSession } from "@clockgrove/contracts";
import { PostgreSqlActorDocuments } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { earnElderGuideEditions } from "./world-owner/earned-field-guide.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

const file = "apps/runtime/test/field-guide.journey.postgres.test.ts";
const title = "an elder earns and revises a private rain guide from her own shelter observations";
it.skipIf(isNativeWorldOwnerChild())(
  title,
  () => runNativeWorldOwnerProcess(file, elderKitPack),
  120_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "preserves the elder's first edition after contradictory shelter evidence",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        await earnElderGuideEditions(owner);
        await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'
          WHERE principal_id='principal-runtime'`);
        const opened = await owner.request(
          "/v1/runtime/conversations/create",
          { version: 1, ...owner.scope, actorId: "fixture.keeper" },
          "local-reader-session",
        );
        expect(opened.status).toBe(200);
        const sessionId = decodeConversationSession(opened.body).sessionId;
        const documentId = await owner.sql(
          "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
        );
        for (const [messageId, extra] of [
          ["unpublished-edition", {}],
          ["unpublished-citation", { citationOrdinal: 1 }],
        ] as const) {
          const result = await owner.request(
            "/v1/runtime/talk",
            {
              version: 1,
              ...owner.scope,
              sessionId,
              messageId,
              text: `fixture:use guide.read ${JSON.stringify({ documentId, version: 1, ...extra })}`,
            },
            "local-reader-session",
          );
          expect(result.status).toBe(200);
          const evidence = await owner.withSqlClient(
            async (client) =>
              (
                await client.query(
                  `SELECT step.status,step.outcome_code,step.capability_evidence->'result' AS result
             FROM clockgrove.agent_runs run JOIN clockgrove.run_steps step USING(tenant_id,session_id,run_id)
             WHERE run.session_id=$1 AND run.input_message_id=$2 AND step.tool='guide.read'`,
                  [sessionId, messageId],
                )
              ).rows,
          );
          expect(evidence).toEqual([
            {
              status: "failed",
              outcome_code: "guide_unavailable",
              result: { refused: "guide_unavailable" },
            },
          ]);
        }
        await owner.withSqlClient(async (client) => {
          await client.query("BEGIN");
          try {
            await client.query("SET LOCAL ROLE clockgrove_runtime");
            await client.query(
              `SELECT set_config('app.tenant_id',$1,true),
              set_config('app.principal_id','principal-runtime',true),
              set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","conversation"]}',true)`,
              [owner.scope.tenantId],
            );
            const documents = new PostgreSqlActorDocuments(client);
            const versions = [1, 2].map((version) => ({
              documentId,
              version,
              kind: "field-guide" as const,
            }));
            expect(
              (await documents.candidates(owner.scope.tenantId, sessionId)).map(
                (doc) => doc.documentId,
              ),
            ).not.toContain(documentId);
            expect(await documents.contents(owner.scope.tenantId, versions, sessionId)).toEqual(
              new Map(),
            );
          } finally {
            await client.query("ROLLBACK");
          }
        });
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
