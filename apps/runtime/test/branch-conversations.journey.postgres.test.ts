import {
  decodeConversationList,
  decodeConversationSession,
  decodeConversationTranscript,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { forkAsAuthor } from "./world-owner/author-fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-conversations.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "opens private branch conversations through the public runtime",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference"),
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "keeps a resumed branch conversation, messages and runs on the active fork",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const live = owner.scope.timelineId;
        await owner.sql(`UPDATE clockgrove.world_memberships
      SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe'])),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation"]}'
      WHERE principal_id='principal-runtime' AND timeline_id='${live}'`);
        const { branchTimelineId: branch } = await forkAsAuthor(owner, "branch-session", {
          modelCallLimit: 2,
        });
        const post = (timelineId: string, route: string, fields: object = {}) =>
          owner.request(route, { version: 1, ...owner.scope, timelineId, ...fields });
        const create = (tl: string) =>
          post(tl, "/v1/runtime/conversations/create", {
            actorId: "fixture.keeper",
            channel: "fake",
            threadId: "same-thread",
          });
        const opened = async (tl: string) => {
          const result = await create(tl);
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          return decodeConversationSession(result.body);
        };
        const talk = async (
          tl: string,
          sessionId: string,
          text: string,
          messageId = "same-input",
        ) => {
          const result = await post(tl, "/v1/runtime/talk", {
            sessionId,
            messageId,
            text,
          });
          expect(
            result.status,
            JSON.stringify({ timelineId: tl, sessionId, messageId, result: result.body }),
          ).toBe(200);
          return decodeTalkReceipt(result.body);
        };
        const list = async (tl: string) =>
          decodeConversationList(
            (await post(tl, "/v1/runtime/conversations/list")).body,
          ).sessions.map((s) => s.sessionId);
        const messages = async (tl: string, sessionId: string) =>
          decodeConversationTranscript(
            (await post(tl, "/v1/runtime/conversations/read", { sessionId })).body,
          ).messages.map((m) => m.text);
        const original = await opened(live);
        await talk(live, original.sessionId, "fixture:breaker live conversation");
        expect((await create(branch)).status).toBe(403);
        // Private participation is explicitly committed on the branch. Physical observation alone
        // gives no access to a private branch conversation.
        await owner.sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,'${branch}',space_id,principal_id,'branch-conversation-member',persona_id,roles,
        ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene","conversation"]}',statement_timestamp()
      FROM clockgrove.world_memberships WHERE principal_id='principal-runtime' AND timeline_id='${live}'`);
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.timeline_partitions WHERE timeline_id='${branch}'`,
          ),
        ).toBe("0");
        const session = await opened(branch);
        expect(session.scope.timelineId).toBe(branch);
        expect(session.sessionId).not.toBe(original.sessionId);
        expect((await opened(branch)).sessionId).toBe(session.sessionId);
        const first = await talk(branch, session.sessionId, "fixture:breaker branch conversation");
        expect(first.reply.text).toBe("Scripted route recovered.");
        await owner.replace(true);
        expect(
          (await talk(branch, session.sessionId, "fixture:breaker branch conversation")).reply,
        ).toEqual(first.reply);
        await talk(
          branch,
          (await opened(branch)).sessionId,
          "fixture:breaker after resume",
          "next-input",
        );
        expect(await list(branch)).toEqual([session.sessionId]);
        expect(await list(live)).toEqual([original.sessionId]);
        expect((await messages(branch, session.sessionId))[0]).toBe(
          "fixture:breaker branch conversation",
        );
        expect((await messages(live, original.sessionId))[0]).toBe(
          "fixture:breaker live conversation",
        );
        const runs = (tl: string, id: string) =>
          owner.sql(
            `SELECT count(*) FROM clockgrove.agent_runs WHERE timeline_id='${tl}' AND session_id='${id}'`,
          );
        expect(await runs(branch, session.sessionId)).toBe("2");
        expect(
          await owner.sql(
            `SELECT model_calls_admitted FROM clockgrove.timelines WHERE timeline_id='${branch}'`,
          ),
        ).toBe("2");
        expect(await runs(live, session.sessionId)).toBe("0");
        expect(await runs(live, original.sessionId)).toBe("1");
        expect(await runs(branch, original.sessionId)).toBe("0");
        expect(
          (await post(live, "/v1/runtime/conversations/read", { sessionId: session.sessionId }))
            .status,
        ).toBe(404);
        await owner.withSqlClient((client) =>
          withClientTransaction(
            client,
            {
              authorization: {
                tenantId: original.scope.tenantId,
                principalId: original.participants[0]!.principalId,
                privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
              },
            },
            async () => {
              const archived = await client.query(
                "SELECT clockgrove.archive_physical_branch($1,$2,$3,$4,$5,$6) IS NOT NULL AS done",
                [
                  owner.scope.tenantId,
                  owner.scope.worldId,
                  live,
                  branch,
                  owner.scope.spaceId,
                  "membership-runtime",
                ],
              );
              expect(archived.rows[0]).toMatchObject({ done: true });
            },
          ),
        );
        expect((await create(branch)).status).toBe(403);
        expect(
          (
            await post(branch, "/v1/runtime/talk", {
              sessionId: session.sessionId,
              messageId: "after",
              text: "Hello.",
            })
          ).status,
        ).toBe(403);
      },
      { modelRoutes: false },
    );
  },
  240_000,
);
