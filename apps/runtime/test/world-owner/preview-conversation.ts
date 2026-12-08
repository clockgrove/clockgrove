import {
  type ConversationSession,
  decodeBrowserScope,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import { forkAsAuthor } from "./author-fork.js";
import type { NativeWorldOwner } from "./native-harness.js";

/** An existing private session for an inbox recipient whose ceiling grants no actor observation. */
export async function declaredPreviewConversation(
  owner: NativeWorldOwner,
  live: ConversationSession,
  liveArtifact: string,
) {
  const participant = live.participants[0]!;
  const member = `tenant_id='${live.scope.tenantId}' AND world_id='${live.scope.worldId}'
    AND space_id='${live.scope.spaceId}' AND timeline_id='${live.scope.timelineId}'
    AND principal_id='${participant.principalId}'`;
  await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author'),
    privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',privacy_ceiling->'allowedCategories' || '["private_cognition"]'::jsonb)
    WHERE ${member}`);
  const { branchTimelineId } = await forkAsAuthor(owner, "preview-inbox-fork");
  const scope = decodeBrowserScope({ ...live.scope, timelineId: branchTimelineId });
  const sessionId = decodeOpaqueId("declared-preview-session", "SessionId");
  const artifactId = "declared-preview-message";
  const threadId = "declared-preview-thread";
  // Only fixture metadata is inherited. This session, message reference and receipt belong to the branch.
  await owner.sql(`BEGIN;
    INSERT INTO clockgrove.timeline_partitions (tenant_id,world_id,timeline_id,partition_id,space_id)
      SELECT tenant_id,world_id,'${branchTimelineId}',partition_id,space_id
      FROM clockgrove.conversation_sessions WHERE session_id='${live.sessionId}';
    INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,'${branchTimelineId}',space_id,principal_id,'preview-recipient',persona_id,roles,
        ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["conversation"]}',committed_at
      FROM clockgrove.world_memberships WHERE ${member};
    INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
      VALUES ('${scope.tenantId}','${sessionId}','${participant.principalId}','${participant.personaId}');
    INSERT INTO clockgrove.conversation_sessions
      (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,channel,voice_mode)
      SELECT tenant_id,'${sessionId}',world_id,'${branchTimelineId}',partition_id,space_id,actor_id,channel,voice_mode
      FROM clockgrove.conversation_sessions WHERE session_id='${live.sessionId}';
    INSERT INTO clockgrove.channel_bindings
      (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
      VALUES ('${scope.tenantId}','${scope.worldId}','${branchTimelineId}','${participant.principalId}','${sessionId}','fake','${threadId}');
    INSERT INTO clockgrove.artifact_references (tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,
      content_hash,media_type,inline_content,byte_length,privacy_class,retention_class,encryption,data_key_version)
      SELECT tenant_id,world_id,'${branchTimelineId}',partition_id,space_id,'${artifactId}',
        'sha256:'||encode(sha256(payload),'hex'),media_type,payload,octet_length(payload),
        privacy_class,retention_class,encryption,data_key_version
      FROM clockgrove.artifact_references CROSS JOIN (SELECT decode(repeat('01',32),'hex') AS payload) AS fixture
      WHERE artifact_id='${liveArtifact}' AND timeline_id='${live.scope.timelineId}';
    INSERT INTO clockgrove.conversation_messages
      (tenant_id,session_id,sequence,message_id,role,author_id,voice_mode,content_artifact_id)
      VALUES ('${scope.tenantId}','${sessionId}',1,'preview-message','actor','${live.actorId}','cognitive','${artifactId}');
    COMMIT;`);
  return { target: { scope, actorId: live.actorId, sessionId }, artifactId, threadId };
}
