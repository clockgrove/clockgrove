import {
  decodeBrowserScope,
  decodeConversationSession,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { FakeConversationAdapter } from "../src/channel-adapters.js";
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
          modelCallLimit: 1,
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
        const talk = async (timelineId: string, message: string) => {
          const adapter = channel(timelineId);
          const session = decodeConversationSession(
            await adapter.create("fixture.keeper", "policy-fixture"),
          );
          return decodeTalkReceipt(await adapter.talk(session.sessionId, "provider-turn", message));
        };
        const preview = await talk(branch, "Hello, Keeper.");
        expect(preview.turn.model).toBe("scripted-fixture-v1");
        expect(preview.reply.text).toBe(
          "Scripted fixture reply: you have said 1 thing to me in this conversation.",
        );
        expect((await talk(branch, "Hello, Keeper.")).reply).toEqual(preview.reply);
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
        expect(transport).toEqual([]);
        expect((await talk(live, "fixture:breaker live provider fixture")).reply.text).toBe(
          "Scripted route recovered.",
        );
        expect(
          await owner.sql(`SELECT concat_ws('|',principal_id,world_id,timeline_id,space_id,decision,reason_code)
        FROM clockgrove.inspector_accesses WHERE tenant_id='${owner.scope.tenantId}'
          AND subject='model-provider-credential'`),
        ).toBe(
          `principal-runtime|${owner.scope.worldId}|${branch}|${owner.scope.spaceId}|deny|preview_credential_denied`,
        );
        expect(transport).toEqual(["/v4/ai/embedding-model"]);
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
