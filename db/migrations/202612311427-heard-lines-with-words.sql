CREATE OR REPLACE FUNCTION clockgrove.resident_postings(c clockgrove.cognitive_events)
RETURNS SETOF clockgrove.resident_recall LANGUAGE sql STABLE
SET search_path TO pg_catalog, clockgrove AS $$
  SELECT c.tenant_id,c.world_id,c.timeline_id,c.actor_id,k.subject,c.actor_sequence,c.event_id,c.payload->>'episodeId'
  FROM clockgrove.cognitive_events p
  CROSS JOIN LATERAL (SELECT p.payload->'perceived' AS seen) v
  LEFT JOIN clockgrove.events e ON e.tenant_id=c.tenant_id AND e.world_id=c.world_id
    AND e.timeline_id=c.timeline_id AND e.event_id=c.payload->>'sourceEventId'
    AND e.event_type=c.payload->>'sourceEventType' AND e.privacy_class='public_scene'
    AND e.event_type IN ('VisitorSpeech','visitor.quiet','visitor.sound')
  CROSS JOIN LATERAL (
    SELECT DISTINCT subject FROM unnest(ARRAY[
      'recent', 'space:'||(seen->>'spaceId'),
      CASE c.payload->>'sourceEventType' WHEN 'VisitorTransition' THEN 'passage'
        WHEN 'VisitorSpeech' THEN 'speech' WHEN 'order.told' THEN 'speech' WHEN 'visitor.quiet' THEN 'quiet'
        -- Of the commons' events only one with words is a heard line.
        WHEN 'visitor.commons' THEN CASE WHEN seen ? 'handling' THEN 'handling'
          WHEN (SELECT said.payload#>>'{fact,says}' FROM clockgrove.events said
            WHERE said.tenant_id=c.tenant_id AND said.event_id=c.payload->>'sourceEventId') IS NOT NULL THEN 'speech' END
        ELSE CASE WHEN seen ? 'handling' THEN 'handling' END END,
      'id:'||(seen->>'actorId'), 'id:'||(seen->>'recognizedId'),
      CASE WHEN NOT seen ? 'handling' THEN 'id:'||(seen->>'targetId') END,
      'name:'||(seen#>>'{handling,name}'), 'name:'||(seen#>>'{handling,recipient}'),
      'name:'||(seen#>>'{passage,name}'), 'thing:'||(seen#>>'{handling,thing}'),
      'thing:'||(seen#>>'{handling,tool}'), 'thing:'||(seen#>>'{handling,container}'),
      -- The same recorded recognition gates as actor_memory_recall.
      CASE WHEN p.payload->>'detailLevel'='full' AND
        (e.payload#>'{dialogue,seen}' ? c.actor_id OR
          (e.event_type='visitor.sound' AND e.payload->'saw' ? c.actor_id))
        THEN 'id:'||(e.attribution->>'personaId') END
    ] || ARRAY(SELECT 'id:'||id FROM jsonb_array_elements_text(seen->'actorIds') a(id))) s(subject)
    WHERE subject IS NOT NULL AND subject NOT IN ('name:someone','name:a visitor','thing:something')
  ) k
  WHERE c.event_type='EpisodeRecorded' AND p.tenant_id=c.tenant_id AND p.world_id=c.world_id AND p.timeline_id=c.timeline_id
    AND p.actor_id=c.actor_id AND p.event_type='PerceptionRecorded' AND p.schema_version=2
    AND p.event_id=c.payload#>>'{perceptionIds,0}' AND p.payload->>'sourceEventId'=c.payload->>'sourceEventId'
    AND p.payload->>'sourceEventType'=c.payload->>'sourceEventType'
    AND p.payload#>>'{provenance,ownerActorId}'=c.actor_id AND seen IS NOT NULL
    AND c.payload#>>'{provenance,ownerActorId}'=c.actor_id
  UNION ALL
  SELECT c.tenant_id,c.world_id,c.timeline_id,c.actor_id,'inaccessible',c.actor_sequence,c.event_id,c.payload->>'episodeId'
  WHERE c.event_type='EpisodeAccessibilityChanged' AND c.payload->>'accessibility'='inaccessible'
$$;

-- Wordless changes no longer take the place of heard lines.
DELETE FROM clockgrove.resident_recall r USING clockgrove.cognitive_events c, clockgrove.events e
WHERE r.subject='speech' AND c.tenant_id=r.tenant_id AND c.event_id=r.event_id
  AND c.payload->>'sourceEventType'='visitor.commons'
  AND e.tenant_id=c.tenant_id AND e.event_id=c.payload->>'sourceEventId'
  AND e.payload#>>'{fact,says}' IS NULL;
