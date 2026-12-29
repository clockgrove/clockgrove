-- A handling episode can ground a deed for the container and one for each
-- visible belonging inside. Resolve the witness's accounts even if only
-- the episode ranked. Leave attribution to actor_memory_grounds.
CREATE INDEX cognitive_events_deed_episode ON clockgrove.cognitive_events
  (tenant_id, world_id, timeline_id, actor_id, (payload->>'episodeId'))
  WHERE event_type='BeliefRevised' AND schema_version=2 AND payload ? 'deed';

CREATE FUNCTION clockgrove.actor_handling_beliefs(t text, sid text, episodes text[])
RETURNS TABLE(belief_id text, revision integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, clockgrove AS $$
  SELECT DISTINCT item.source_id, item.revision
    FROM clockgrove.actor_memory_recall(t, sid, episodes) AS r
    JOIN clockgrove.actor_memory_scope(t, sid) AS scope ON scope.actor_id=r.actor_id
    JOIN clockgrove.cognitive_events AS b
      ON b.tenant_id=t AND b.world_id=scope.world_id AND b.timeline_id=scope.timeline_id
     AND b.actor_id=scope.actor_id AND b.actor_sequence<=scope.through_sequence
     AND b.event_type='BeliefRevised' AND b.schema_version=2 AND b.payload ? 'deed'
     AND b.payload->>'episodeId'=r.source_id
    -- Return only IDs already retrievable in this session, never private event payloads.
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id=t AND item.world_id=scope.world_id AND item.timeline_id=scope.timeline_id
     AND item.actor_id=scope.actor_id AND item.actor_sequence<=scope.through_sequence
     AND item.source_kind='belief' AND item.source_id=b.payload->>'beliefId'
     AND item.revision=1 AND item.event_id=b.event_id
   WHERE r.perception->'perceived' ? 'handling'
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_handling_beliefs(text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_handling_beliefs(text,text,text[]) TO clockgrove_runtime;
