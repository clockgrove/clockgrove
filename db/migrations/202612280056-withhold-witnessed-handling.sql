-- References omitted from perception may withhold an episode, never select it.
CREATE OR REPLACE FUNCTION clockgrove.episode_event_refs(t text,w text,tl text,episode jsonb) RETURNS text[]
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT ARRAY(
  SELECT ref FROM clockgrove.events e
  CROSS JOIN LATERAL unnest(CASE
   WHEN e.event_type='visitor.mobility' AND e.payload ? 'handling' THEN
    ARRAY[e.payload #>> '{action,objectId}',e.payload #>> '{action,containerId}']
   WHEN e.event_type='visitor.commons' AND e.payload ? 'handling' THEN
    ARRAY[e.payload #>> '{fact,gift,objectId}',e.payload #>> '{fact,objectId}']
   ELSE ARRAY(
    SELECT field #>> '{1,1}' FROM jsonb_array_elements(e.payload #> '{kernelEvent,1}') member
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN member->>0='payload' THEN member #> '{1,1}' END) field
    WHERE field->>0 IN ('objectId','subjectId')
   )
  END) ref
  WHERE e.tenant_id=t AND e.world_id=w AND e.timeline_id=tl AND e.event_id=episode->>'sourceEventId'
   AND e.event_type=episode->>'sourceEventType' AND e.privacy_class='public_scene'
   AND ref IS NOT NULL
 )
$$;

-- Recheck only cited episodes. Keep the selector IDs inside the policy decision.
CREATE FUNCTION clockgrove.actor_episode_rules(t text,sid text,ids text[],historical boolean,rules jsonb)
 RETURNS TABLE(source_id text,rule_id text)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT i.source_id, policy.rule_id
 FROM clockgrove.actor_memory_scope(t,sid,historical) s
 JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.world_id=s.world_id
  AND i.timeline_id=s.timeline_id AND i.actor_id=s.actor_id AND i.actor_sequence<=s.through_sequence
 JOIN clockgrove.cognitive_events c ON c.tenant_id=i.tenant_id AND c.event_id=i.event_id
 CROSS JOIN LATERAL (
   SELECT rule->>'id' AS rule_id FROM jsonb_array_elements(rules) WITH ORDINALITY AS r(rule,n)
   WHERE (NOT rule ? 'kinds' OR rule->'kinds' ? 'episode')
    AND (NOT rule ? 'about' OR rule->'about' ?| regexp_split_to_array(i.content,'\s+')
         OR rule->'about' ?| clockgrove.episode_event_refs(t,i.world_id,i.timeline_id,c.payload))
   ORDER BY n LIMIT 1
 ) policy
 WHERE i.source_kind='episode' AND i.source_id=ANY(ids)
  AND clockgrove.runtime_can_access(t,'private_cognition')
  AND clockgrove.runtime_can_access(t,'conversation')
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_episode_rules(text,text,text[],boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_episode_rules(text,text,text[],boolean,jsonb) TO clockgrove_runtime;
