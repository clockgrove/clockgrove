-- One posting per distinct perceived subject, plus place and recent history.
-- No text of a recalled utterance, handling target id or unobserved attribution.
CREATE TABLE clockgrove.resident_recall (
  tenant_id text NOT NULL, world_id text NOT NULL, timeline_id text NOT NULL,
  actor_id text NOT NULL, subject text NOT NULL, actor_sequence bigint NOT NULL,
  event_id text NOT NULL, episode_id text NOT NULL,
  PRIMARY KEY (tenant_id,world_id,timeline_id,actor_id,subject,actor_sequence,event_id,episode_id),
  FOREIGN KEY (tenant_id,event_id) REFERENCES clockgrove.cognitive_events(tenant_id,event_id) ON DELETE CASCADE
);
CREATE INDEX resident_recall_event ON clockgrove.resident_recall (tenant_id,event_id);
-- RLS prevents pushing a JSON payload extraction into the index condition.
-- Project the episode id so each eligibility check probes only its own marks.
CREATE INDEX resident_recall_inaccessible ON clockgrove.resident_recall
  (tenant_id,world_id,actor_id,episode_id,timeline_id,actor_sequence) WHERE subject='inaccessible';
ALTER TABLE clockgrove.resident_recall ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.resident_recall FORCE ROW LEVEL SECURITY;
CREATE POLICY resident_recall_reader ON clockgrove.resident_recall FOR SELECT USING (
  clockgrove.runtime_can_access(tenant_id,'private_cognition') AND (
    clockgrove.runtime_principal_id()='system:world:'||world_id
    OR (world_id,timeline_id) IN (SELECT r.world_id,r.timeline_id FROM clockgrove.runtime_private_timelines() r)
    OR (world_id,timeline_id,actor_id) IN (SELECT r.world_id,r.timeline_id,r.actor_id FROM clockgrove.runtime_private_actors() r)));
GRANT SELECT ON clockgrove.resident_recall TO clockgrove_runtime;

-- Keep this ordered LIMIT separate from join cardinality estimates. A lateral
-- join directly to the postings can bitmap-scan and sort the whole 'recent' key.
CREATE FUNCTION clockgrove.resident_page(t text,w text,tl text,who text,topic text,through bigint,n integer,
  ceilings jsonb DEFAULT '[]'::jsonb)
RETURNS TABLE(event_id text,actor_sequence bigint)
LANGUAGE sql STABLE STRICT ROWS 64
SET search_path TO pg_catalog,clockgrove AS $$
    SELECT r.event_id,r.actor_sequence FROM clockgrove.resident_recall r
    WHERE r.tenant_id=$1 AND r.world_id=$2 AND r.timeline_id=$3 AND r.actor_id=$4
      AND r.subject=$5 AND r.actor_sequence<=$6
      AND ((SELECT clockgrove.media_epoch($1,$2))=0 OR NOT clockgrove.about_erased_media($1,$2,r.event_id))
      -- A child can forget an inherited episode. Check all visible timeline
      -- prefixes before counting the posting, including the local decision case.
      AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(CASE WHEN $8='[]'::jsonb THEN jsonb_build_array(jsonb_build_array($3,$6)) ELSE $8 END) prefix
        JOIN clockgrove.resident_recall a ON a.tenant_id=$1 AND a.world_id=$2
          AND a.timeline_id=(prefix.value->>0) AND a.actor_id=$4 AND a.actor_sequence<=(prefix.value->>1)::bigint
        WHERE a.subject='inaccessible' AND a.episode_id=r.episode_id OFFSET 0)
    ORDER BY r.actor_sequence DESC LIMIT $7
$$;
REVOKE ALL ON FUNCTION clockgrove.resident_page(text,text,text,text,text,bigint,integer,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.resident_page(text,text,text,text,text,bigint,integer,jsonb) TO clockgrove_runtime;

CREATE INDEX cognitive_events_inaccessible ON clockgrove.cognitive_events
  (tenant_id,world_id,timeline_id,actor_id,(payload->>'episodeId'),actor_sequence)
  WHERE event_type='EpisodeAccessibilityChanged' AND payload->>'accessibility'='inaccessible';

CREATE FUNCTION clockgrove.resident_postings(c clockgrove.cognitive_events)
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
REVOKE ALL ON FUNCTION clockgrove.resident_postings(clockgrove.cognitive_events) FROM PUBLIC;

CREATE FUNCTION clockgrove.index_resident_episode() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, clockgrove AS $$
BEGIN
  INSERT INTO clockgrove.resident_recall SELECT * FROM clockgrove.resident_postings(NEW);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.index_resident_episode() FROM PUBLIC;
CREATE TRIGGER resident_episode AFTER INSERT ON clockgrove.cognitive_events
  FOR EACH ROW WHEN (NEW.event_type='EpisodeRecorded' AND NEW.schema_version=2
    OR NEW.event_type='EpisodeAccessibilityChanged')
  EXECUTE FUNCTION clockgrove.index_resident_episode();

-- Only expose accessible direct episode ids to their current session participant.
-- Each probe stops at the existing live-rendering window, even on a miss.
CREATE FUNCTION clockgrove.resident_window(t text, sid text, q text)
RETURNS TABLE(event_id text, priority integer, actor_sequence bigint, lexical boolean, passage_id text, handling_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, clockgrove AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(t,sid)
  ), visitor AS MATERIALIZED (
    SELECT cp.persona_id, s.space_id, b.row_key IS NOT NULL AS present,
      (SELECT field#>>'{1,1}' FROM jsonb_array_elements(b.value->1) field WHERE field->>0='playerName') AS name,
      (SELECT field#>>'{1,1}' FROM jsonb_array_elements(b.value->1) field WHERE field->>0='spaceId') AS room
    FROM clockgrove.conversation_sessions s
    JOIN clockgrove.conversation_participants cp USING (tenant_id,session_id)
    LEFT JOIN clockgrove.partition_state_rows b ON b.tenant_id=t AND b.timeline_id=s.timeline_id
      AND b.partition_id=s.partition_id AND b.collection='visitor'
      AND CASE WHEN b.collection='visitor' THEN b.row_key::jsonb->>2 END=cp.persona_id
    WHERE s.tenant_id=t AND s.session_id=sid AND cp.principal_id=clockgrove.runtime_principal_id()
  ), keys AS MATERIALIZED (
    SELECT k.subject,CASE WHEN v.present THEN k.priority END AS priority FROM visitor v
    CROSS JOIN LATERAL (VALUES
      ('id:'||v.persona_id,0),
      ('name:'||coalesce(v.name,CASE WHEN v.persona_id ~ '^persona-guest-[0-9a-f]{6}' THEN 'Guest '||substr(v.persona_id,15,6) END),0),
      ('space:'||coalesce(v.room,v.space_id),1),
      ('recent',2),('passage',2),('handling',2),('speech',2),('quiet',2)
    ) k(subject,priority)
  ), live AS MATERIALIZED (
    SELECT r.event_id,min(k.priority) AS priority
    FROM scope s CROSS JOIN keys k
    CROSS JOIN LATERAL clockgrove.resident_page(t,s.world_id,s.timeline_id,s.actor_id,
      k.subject,s.through_sequence,512,(SELECT jsonb_agg(jsonb_build_array(timeline_id,through_sequence)) FROM scope)) r
    GROUP BY r.event_id
  )
  SELECT c.event_id,c.priority,i.actor_sequence,false,
         CASE WHEN i.content LIKE 'episode VisitorTransition %' THEN i.source_id END,
         CASE WHEN i.content LIKE ANY(ARRAY['episode visitor.mobility %','episode visitor.commons %',
           'episode visitor.use %','episode visitor.fastening %','episode visitor.brought %']) THEN i.source_id END
    FROM live c
    CROSS JOIN LATERAL (
      SELECT * FROM clockgrove.cognitive_search i WHERE i.tenant_id=t AND i.event_id=c.event_id
        AND i.source_kind='episode' AND i.epistemic='direct' OFFSET 0
    ) i
  UNION ALL
  -- Stored lexemes have their own index and accessibility rules. Look up
  -- recognition by event even when the match predates every live page.
  SELECT m.event_id,focus.priority,i.actor_sequence,true,NULL,NULL
  FROM clockgrove.actor_memory_matches_private(t,sid,q) m
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=m.event_id
  CROSS JOIN LATERAL (
    SELECT min(k.priority) AS priority FROM clockgrove.resident_recall r
    JOIN keys k USING (subject) WHERE r.tenant_id=t AND r.event_id=m.event_id
  ) focus
  WHERE q IS NOT NULL
$$;
REVOKE ALL ON FUNCTION clockgrove.resident_window(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.resident_window(text,text,text) TO clockgrove_runtime;
