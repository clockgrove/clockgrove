// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9.14
// test-claim: Residents lists a branch reader's own archived sessions only under its branch
//   conversation membership, withholding them from a physical-read-only reader and never showing a
//   parent-timeline or another principal's session.
import { decodeConversationSession } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { truthOf } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

const FILE = "apps/runtime/test/branch-residents.journey.postgres.test.ts";
const RUNTIME = "local-reader-session";
const OUTSIDER = "outsider-session-token";

it("lists a branch reader's own archives in Residents under its branch conversation membership", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      // Two live members who observe with the conversation category, each with its own persona; the
      // runtime member also forks (runtime:world-author and private_cognition).
      prepare: async (fixture) => {
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
              SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe'])),
                  privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition"]}'
            WHERE principal_id = 'principal-runtime';
           INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
             SELECT DISTINCT tenant_id, 'principal-outsider' FROM clockgrove.world_memberships;
           INSERT INTO clockgrove.world_memberships (
             tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
             roles, grants, privacy_ceiling, committed_at
           ) SELECT tenant_id, world_id, timeline_id, space_id, 'principal-outsider',
                    'membership-outsider', 'persona-outsider', roles, ARRAY['runtime:world-observe'],
                    '{"version":1,"allowedCategories":["public_scene","conversation"]}', now()
               FROM clockgrove.world_memberships WHERE principal_id = 'principal-runtime'`,
        );
      },
    });
  await withNativeWorldOwner(
    async (owner) => {
      const post = (timelineId: string, route: string, fields: object, credential: string) =>
        owner.request(
          `/v1/runtime/${route}`,
          { version: 1, ...owner.scope, timelineId, ...fields },
          credential,
        );
      const archived = async (timelineId: string, credential: string) => {
        const opened = await post(
          timelineId,
          "conversations/create",
          { actorId: "fixture.keeper", channel: "fake", title: credential },
          credential,
        );
        expect(opened.status, JSON.stringify(opened.body)).toBe(200);
        const { sessionId } = decodeConversationSession(opened.body);
        const archive = { sessionId, archived: true };
        expect((await post(timelineId, "conversations/archive", archive, credential)).status).toBe(
          200,
        );
        return sessionId;
      };
      const archives = async (timelineId: string, credential: string) => {
        const read = await post(
          timelineId,
          "residents/history",
          { actorId: "fixture.keeper" },
          credential,
        );
        expect(read.status, JSON.stringify(read.body)).toBe(200);
        const listed = (read.body as { archives: "withheld" | { sessionId: string }[] }).archives;
        return listed === "withheld" ? listed : listed.map((session) => session.sessionId);
      };
      const live = owner.scope.timelineId;
      const parentSession = await archived(live, RUNTIME);
      expect(await archives(live, RUNTIME)).toEqual([parentSession]);
      const { branchTimelineId: branch } = await forkAsFixtureMember(owner, "branch-residents");
      // The fork's physical read admits only public_scene and operator_evidence.
      expect(await archives(branch, RUNTIME)).toBe("withheld");
      expect(await archives(branch, OUTSIDER)).toBe("withheld");
      await grantFixtureConversation(owner, branch);
      await owner.sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,'${branch}',space_id,principal_id,'outsider-${branch}',persona_id,roles,
          grants,privacy_ceiling,statement_timestamp()
        FROM clockgrove.world_memberships WHERE timeline_id='${live}' AND principal_id='principal-outsider'`);
      const outsiderSession = await archived(branch, OUTSIDER);
      const ownSession = await archived(branch, RUNTIME);
      // Each reader sees only its own branch session: no parent-timeline or other person's session.
      expect(await archives(branch, RUNTIME)).toEqual([ownSession]);
      expect(await archives(branch, OUTSIDER)).toEqual([outsiderSession]);
    },
    { modelRoutes: false },
  );
}, 240_000);
