import type { NativeWorldOwner } from "./native-harness.js";

/** A fork inherits its physical cut. A participant in a private conversation needs branch membership. */
export function grantFixtureConversation(owner: NativeWorldOwner, timeline: string) {
  return owner.sql(`INSERT INTO clockgrove.world_memberships
      (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,'${timeline}',space_id,principal_id,'member-${timeline}',persona_id,roles,
        ARRAY['runtime:world-observe','runtime:world-inspect'],'{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence","private_cognition"]}',statement_timestamp()
      FROM clockgrove.world_memberships WHERE tenant_id='${owner.scope.tenantId}' AND world_id='${owner.scope.worldId}'
        AND space_id='${owner.scope.spaceId}' AND timeline_id='${owner.scope.timelineId}' AND principal_id='principal-runtime'`);
}
