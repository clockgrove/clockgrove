import { decodeConversationSession } from "@clockgrove/contracts";
import { expect } from "vitest";
import { truthOf } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";
export async function prepareGuideReaders(fixture: Parameters<typeof truthOf>[0]) {
  await truthOf(fixture)(`
    UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'),
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition"]}'
      WHERE principal_id='principal-runtime';
    INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id)
      SELECT tenant_id,'principal-outsider' FROM clockgrove.world_memberships
      WHERE principal_id='principal-runtime' ON CONFLICT DO NOTHING;
    INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,
      membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-kit','persona-kit',
        roles,ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene","conversation"]}',now()
      FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
}

export const kit = "fixture.keeper";
export const member = "local-reader-session";
export function openGuideTalk(owner: NativeWorldOwner) {
  const recipient = "outsider-session-token";
  const participants = new Map<string, string>();
  const open = async (actorId: string, credential: string) => {
    const result = await owner.request(
      "/v1/runtime/conversations/create",
      { version: 1, ...owner.scope, actorId },
      credential,
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const sessionId = decodeConversationSession(result.body).sessionId;
    participants.set(sessionId, credential);
    return sessionId;
  };
  const talk = async (sessionId: string, messageId: string, text: string) => {
    const credential = participants.get(sessionId);
    if (credential === undefined) throw new Error("unknown fixture session");
    const response = await owner.request(
      "/v1/runtime/talk",
      { version: 1, ...owner.scope, sessionId, messageId, text },
      credential,
    );
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  };
  const use = async (sessionId: string, messageId: string, capability: string, input: object) => {
    await talk(sessionId, messageId, `fixture:use ${capability} ${JSON.stringify(input)}`);
    return owner.withSqlClient(async (client) => {
      const proposal = await client.query(
        `SELECT r.run_id AS "runId",s.tool,s.status,s.outcome_code AS code,s.capability_evidence->'result' AS result
          FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING(tenant_id,session_id,run_id)
          WHERE r.session_id=$1 AND r.input_message_id=$2 AND s.kind='world_command_proposal'`,
        [sessionId, messageId],
      );
      expect(proposal.rows).toHaveLength(1);
      return proposal.rows[0] as {
        runId: string;
        tool: string;
        status: string;
        code: string | null;
        result: Record<string, unknown>;
      };
    });
  };
  return { open, talk, use, recipient, kit, member };
}
