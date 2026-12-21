-- An exact turn hit is an entity reference, never a stem in the indexed sentence.
CREATE FUNCTION clockgrove.turn_exact_candidates(t text,sid text,tokens text[],rules jsonb) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 WITH session AS MATERIALIZED (
  SELECT world_id FROM clockgrove.conversation_sessions
   WHERE tenant_id=t AND session_id=sid AND state<>'deleted'
    AND clockgrove.has_runtime_context(t) AND clockgrove.runtime_conversation_participant(t,sid)
    AND clockgrove.runtime_can_access(t,privacy_class)
    AND NOT clockgrove.actor_is_dead(t,world_id,timeline_id,actor_id)
 ), visitor AS MATERIALIZED (
  SELECT convert_from(r.content,'UTF8')::jsonb AS policy FROM session s
    JOIN clockgrove_birth.pack_installations p ON p.tenant_id=t AND p.world_id=s.world_id
    JOIN clockgrove_birth.pack_artifact_resources r USING (tenant_id,pack_id,pack_version)
   WHERE r.resource_kind='policies' AND convert_from(r.content,'UTF8')::jsonb->>'type'='clockgrove.visitor-policy'
 ), entities AS MATERIALIZED (
  SELECT tokens || ARRAY(
   SELECT entity->>'id' FROM visitor
    CROSS JOIN LATERAL jsonb_array_elements(
     coalesce(policy->'entities','[]'::jsonb) || coalesce(policy->'spaces','[]'::jsonb)) entity
   WHERE NOT (entity ?| ARRAY['group','discoverBy'])
    AND strpos(' '||array_to_string(tokens,' ')||' ',' '||(entity->>'name')||' ')>0
  ) AS ids
 ), hits AS (
  SELECT i.*,policy.rule_id
  FROM session s CROSS JOIN entities
  CROSS JOIN clockgrove.actor_memory_matches_private(t,sid,NULL) m
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=m.event_id
  JOIN clockgrove.cognitive_events c ON c.tenant_id=t AND c.event_id=i.event_id
  LEFT JOIN LATERAL (
   -- A public offer's object and a testimony's subject need not be participants.
   SELECT array_agg(field #>> '{1,1}') AS ids FROM clockgrove.events e
   CROSS JOIN LATERAL jsonb_array_elements(e.payload #> '{kernelEvent,1}') member
   CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN member->>0='payload' THEN member #> '{1,1}' END) field
   WHERE i.source_kind='episode' AND e.tenant_id=t AND e.world_id=i.world_id
    AND e.timeline_id=i.timeline_id AND e.event_id=c.payload->>'sourceEventId'
    AND e.event_type=c.payload->>'sourceEventType' AND e.privacy_class='public_scene'
    AND field->>0 IN ('objectId','subjectId')
  ) event_refs ON true
  LEFT JOIN LATERAL (
   SELECT rule->>'id' AS rule_id FROM jsonb_array_elements(rules) WITH ORDINALITY AS r(rule,n)
   WHERE (NOT rule ? 'kinds' OR rule->'kinds' ? i.source_kind)
    AND (NOT rule ? 'about' OR rule->'about' ?| event_refs.ids
         OR rule->'about' ?| regexp_split_to_array(i.content,'\s+'))
   ORDER BY n LIMIT 1
  ) policy ON true
  WHERE i.world_id=s.world_id AND CASE i.source_kind
    WHEN 'episode' THEN c.payload->'participants' ?| entities.ids
      OR c.payload #>> '{place,spaceId}'=ANY(entities.ids) OR event_refs.ids && entities.ids
    WHEN 'belief' THEN c.payload #>> '{proposition,subject}'=ANY(entities.ids)
      OR c.payload #>> '{proposition,object}'=ANY(entities.ids)
    ELSE false END
  ORDER BY policy.rule_id IS NOT NULL,i.actor_sequence DESC,i.event_id LIMIT 20
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'source_kind',source_kind,'source_id',source_id,'revision',revision,'scope','actor',
   'byte_length',byte_length,'source_hash',source_hash,'chunk_ordinal',NULL,
   'disclosure_text',content,'withheld_by',rule_id,'rank',0,'relationship',0)
   ORDER BY rule_id IS NOT NULL,actor_sequence DESC,event_id),'[]'::jsonb)
 FROM hits
$$;
REVOKE ALL ON FUNCTION clockgrove.turn_exact_candidates(text,text,text[],jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.turn_exact_candidates(text,text,text[],jsonb) TO clockgrove_runtime;
