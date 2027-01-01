-- The facts behind a readable search row, without the event's private evidence or source words.
CREATE FUNCTION clockgrove.actor_memory_facts(t text, sid text, ids text[], historical boolean)
RETURNS TABLE(event_id text, facts jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, clockgrove AS $$
  SELECT i.event_id,
    CASE i.source_kind
      WHEN 'episode' THEN jsonb_build_object(
        'type', c.payload->'sourceEventType', 'participants', c.payload->'participants', 'spaceId', c.payload#>'{place,spaceId}')
      WHEN 'belief' THEN jsonb_strip_nulls(jsonb_build_object(
        'proposition', c.payload->'proposition', 'deed', c.payload->'deed',
        'confidence', c.payload->'confidence', 'status', c.payload->'status'))
    END
  FROM clockgrove.actor_memory_scope(t, sid, historical) s
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.world_id=s.world_id
    AND i.timeline_id=s.timeline_id AND i.actor_id=s.actor_id AND i.actor_sequence<=s.through_sequence
  JOIN clockgrove.cognitive_events c ON (c.tenant_id,c.world_id,c.timeline_id,c.actor_id,c.event_id)
    = (i.tenant_id,i.world_id,i.timeline_id,i.actor_id,i.event_id)
  WHERE i.event_id=ANY(ids) AND i.source_kind IN ('episode','belief')
    AND (clockgrove.runtime_actor_memory_reader(t, i.world_id, i.timeline_id, i.actor_id, i.actor_sequence)
      OR clockgrove.runtime_can_access(t, 'private_cognition'))
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_memory_facts(text,text,text[],boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_memory_facts(text,text,text[],boolean) TO clockgrove_runtime;
