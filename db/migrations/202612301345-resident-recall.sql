-- One posting per distinct perceived subject, plus place and recent history.
-- No text of a recalled utterance, handling target id or unobserved attribution.
CREATE TABLE clockgrove.resident_recall (
  tenant_id text NOT NULL, world_id text NOT NULL, timeline_id text NOT NULL,
  actor_id text NOT NULL, subject text NOT NULL, actor_sequence bigint NOT NULL,
  event_id text NOT NULL,
  PRIMARY KEY (tenant_id,world_id,timeline_id,actor_id,subject,actor_sequence,event_id),
  FOREIGN KEY (tenant_id,event_id) REFERENCES clockgrove.cognitive_events(tenant_id,event_id) ON DELETE CASCADE
);
CREATE INDEX resident_recall_event ON clockgrove.resident_recall (tenant_id,event_id);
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
CREATE FUNCTION clockgrove.resident_page(t text,w text,tl text,who text,topic text,through bigint,n integer)
RETURNS TABLE(event_id text,actor_sequence bigint)
LANGUAGE sql STABLE STRICT ROWS 64
SET search_path TO pg_catalog,clockgrove AS $$
    SELECT r.event_id,r.actor_sequence FROM clockgrove.resident_recall r
    WHERE r.tenant_id=$1 AND r.world_id=$2 AND r.timeline_id=$3 AND r.actor_id=$4
      AND r.subject=$5 AND r.actor_sequence<=$6
    ORDER BY r.actor_sequence DESC LIMIT $7
$$;
REVOKE ALL ON FUNCTION clockgrove.resident_page(text,text,text,text,text,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.resident_page(text,text,text,text,text,bigint,integer) TO clockgrove_runtime;

CREATE INDEX cognitive_events_inaccessible ON clockgrove.cognitive_events
  (tenant_id,world_id,timeline_id,actor_id,(payload->>'episodeId'),actor_sequence)
  WHERE event_type='EpisodeAccessibilityChanged' AND payload->>'accessibility'='inaccessible';

CREATE FUNCTION clockgrove.resident_postings(c clockgrove.cognitive_events)
RETURNS SETOF clockgrove.resident_recall LANGUAGE sql STABLE
SET search_path TO pg_catalog, clockgrove AS $$
  SELECT c.tenant_id,c.world_id,c.timeline_id,c.actor_id,k.subject,c.actor_sequence,c.event_id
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
        WHEN 'visitor.commons' THEN CASE WHEN seen ? 'handling' THEN 'handling' ELSE 'speech' END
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
  WHERE p.tenant_id=c.tenant_id AND p.world_id=c.world_id AND p.timeline_id=c.timeline_id
    AND p.actor_id=c.actor_id AND p.event_type='PerceptionRecorded' AND p.schema_version=2
    AND p.event_id=c.payload#>>'{perceptionIds,0}' AND p.payload->>'sourceEventId'=c.payload->>'sourceEventId'
    AND p.payload->>'sourceEventType'=c.payload->>'sourceEventType'
    AND p.payload#>>'{provenance,ownerActorId}'=c.actor_id AND seen IS NOT NULL
    AND c.payload#>>'{provenance,ownerActorId}'=c.actor_id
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
  FOR EACH ROW WHEN (NEW.event_type='EpisodeRecorded' AND NEW.schema_version=2)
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
  ), candidates AS MATERIALIZED (
    SELECT r.event_id,min(k.priority) FILTER (WHERE v.present) AS priority
    FROM scope s CROSS JOIN visitor v
    CROSS JOIN LATERAL (VALUES
      ('id:'||v.persona_id,0),
      ('name:'||coalesce(v.name,CASE WHEN v.persona_id ~ '^persona-guest-[0-9a-f]{6}' THEN 'Guest '||substr(v.persona_id,15,6) END),0),
      ('space:'||coalesce(v.room,v.space_id),1),
      ('recent',2),('passage',2),('handling',2),('speech',2),('quiet',2)
    ) k(subject,priority)
    CROSS JOIN LATERAL clockgrove.resident_page(t,s.world_id,s.timeline_id,s.actor_id,
      k.subject,s.through_sequence,512) r
    GROUP BY r.event_id
  )
  SELECT c.event_id,c.priority,i.actor_sequence, i.search_vector @@ clockgrove.actor_memory_query(q),
         CASE WHEN i.content LIKE 'episode VisitorTransition %' THEN i.source_id END,
         CASE WHEN i.content LIKE ANY(ARRAY['episode visitor.mobility %','episode visitor.commons %',
           'episode visitor.use %','episode visitor.fastening %','episode visitor.brought %']) THEN i.source_id END
    FROM candidates c
    CROSS JOIN LATERAL (
      SELECT * FROM clockgrove.cognitive_search i WHERE i.tenant_id=t AND i.event_id=c.event_id
        AND i.source_kind='episode' AND i.epistemic='direct' OFFSET 0
    ) i
  WHERE NOT EXISTS (
    SELECT FROM scope s JOIN clockgrove.cognitive_events a
      ON a.tenant_id=t AND a.world_id=s.world_id AND a.timeline_id=s.timeline_id
     AND a.actor_id=s.actor_id AND a.actor_sequence<=s.through_sequence
    WHERE a.event_type='EpisodeAccessibilityChanged' AND a.payload->>'accessibility'='inaccessible'
      AND a.payload->>'episodeId'=i.source_id)
  UNION ALL
  -- Beliefs use their own revision and lexical rules, never an episode's recognition.
  SELECT i.event_id,NULL,i.actor_sequence,true,NULL,NULL FROM scope s
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.world_id=s.world_id
    AND i.timeline_id=s.timeline_id AND i.actor_id=s.actor_id AND i.actor_sequence<=s.through_sequence
  WHERE q IS NOT NULL AND i.source_kind='belief' AND i.search_vector @@ clockgrove.actor_memory_query(q)
    AND EXISTS (SELECT FROM visitor WHERE present)
    AND NOT EXISTS (
      SELECT FROM scope l JOIN clockgrove.cognitive_search later
        ON later.tenant_id=t AND later.world_id=l.world_id AND later.timeline_id=l.timeline_id
        AND later.actor_id=l.actor_id AND later.actor_sequence<=l.through_sequence
      WHERE later.source_kind='belief' AND later.source_id=i.source_id AND later.revision>i.revision)
$$;
REVOKE ALL ON FUNCTION clockgrove.resident_window(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.resident_window(text,text,text) TO clockgrove_runtime;

INSERT INTO clockgrove.resident_recall
SELECT r.* FROM clockgrove.cognitive_events c CROSS JOIN LATERAL clockgrove.resident_postings(c) r
WHERE c.event_type='EpisodeRecorded' AND c.schema_version=2;

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_candidates(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(source_kind text, source_id text, revision integer, event_id text, content text, byte_length integer, source_hash text, rank integer, relationship integer)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  -- Search the witness's own labels before ranking. Keep them out of stored content and
  -- bound live perception reads as for heard words, independently of the speech window.
  WITH focused AS MATERIALIZED (
    SELECT * FROM clockgrove.resident_window(row_tenant_id,row_session_id,row_query)
  ), passages AS MATERIALIZED (
    SELECT event_id,passage_id AS source_id FROM focused WHERE passage_id IS NOT NULL
    ORDER BY priority,actor_sequence DESC,event_id LIMIT 512
  ), handled AS MATERIALIZED (
    SELECT event_id,handling_id AS source_id FROM focused WHERE handling_id IS NOT NULL
    ORDER BY priority,actor_sequence DESC,event_id LIMIT 512
  ), handling AS MATERIALIZED (
    -- A pack prefix shared by every room is not evidence of interest in a handled
    -- item. Recalling it would make an unrelated turn subject to media withdrawal.
    SELECT h.event_id, clockgrove.cognitive_search_vector(format('%s %s %s %s %s %s %s %s',
             regexp_replace(r.perception #>> '{perceived,spaceId}', '^.*[.]', ''),
             r.perception #>> '{perceived,handling,act}',
             r.perception #>> '{perceived,handling,name}',
             r.perception #>> '{perceived,handling,thing}',
             r.perception #>> '{perceived,handling,tool}',
             r.perception #>> '{perceived,handling,container}',
             r.perception #>> '{perceived,handling,recipient}',
             CASE WHEN r.perception #>> '{perceived,handling,act}' = 'gave' THEN 'give accepted'
                  WHEN r.perception #>> '{perceived,handling,act}' IN ('showed','passed') THEN 'hidden piece' END)) AS words
      FROM (SELECT array_agg(source_id) AS ids FROM handled HAVING count(*) > 0) batch
      CROSS JOIN LATERAL clockgrove.actor_memory_recall(row_tenant_id, row_session_id, batch.ids) r
      JOIN handled h USING (source_id)
     WHERE r.source_event_type IN ('visitor.mobility', 'visitor.commons', 'visitor.use', 'visitor.fastening', 'visitor.brought')
       AND (r.source_event_type = 'visitor.use' OR r.perception ->> 'modality' = 'sight'
            OR r.perception #>> '{perceived,handling,act}' IN ('showed','passed')) AND r.perception #> '{perceived,handling}' IS NOT NULL
  ), witnessed AS (
    SELECT p.event_id, clockgrove.cognitive_search_vector(format('%s %s %s',
             CASE r.perception #>> '{perceived,passage,direction}'
               WHEN 'arrival' THEN 'arrival arrive' WHEN 'departure' THEN 'departure leave' END,
             r.perception #>> '{perceived,passage,way}',
             CASE WHEN r.perception ->> 'modality' = 'sight'
               THEN r.perception #>> '{perceived,passage,name}' END)) AS words
      FROM (SELECT array_agg(source_id) AS ids FROM passages HAVING count(*) > 0) batch
      CROSS JOIN LATERAL clockgrove.actor_memory_recall(row_tenant_id, row_session_id, batch.ids) r
      JOIN passages p USING (source_id)
     WHERE r.source_event_type = 'VisitorTransition'
    UNION ALL
    SELECT event_id, words FROM handling
  ), heard AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_heard_words(row_tenant_id, row_session_id, row_query)
  ), indexed AS (
    SELECT event_id FROM focused WHERE lexical AND EXISTS (SELECT FROM focused WHERE priority IS NOT NULL)
    UNION ALL
    -- Sessions without a visitor retain ordinary lexical retrieval.
    SELECT event_id FROM clockgrove.actor_memory_matches(row_tenant_id,row_session_id,row_query)
      WHERE NOT EXISTS (SELECT FROM focused WHERE priority IS NOT NULL)
    UNION ALL
    SELECT event_id FROM heard
  ), matches AS (
    SELECT event_id, NULL::integer AS passage_rank FROM indexed
     WHERE row_query IS NULL OR NOT EXISTS (SELECT 1 FROM handling h WHERE h.event_id = indexed.event_id)
    UNION ALL
    SELECT event_id, round(ts_rank(words, clockgrove.actor_memory_query(row_query)) * 1000000)::integer
      FROM witnessed WHERE words @@ clockgrove.actor_memory_query(row_query)
  )
  SELECT item.source_kind, item.source_id, item.revision, item.event_id, item.content,
         item.byte_length, item.source_hash,
         greatest(round(ts_rank(item.search_vector, clockgrove.actor_memory_query(row_query)) * 1000000)::integer,
           heard.rank, match.passage_rank) AS rank,
         coalesce(closeness.rank, 0) AS relationship
    FROM (SELECT event_id, max(passage_rank) AS passage_rank FROM matches GROUP BY event_id) AS match
    LEFT JOIN heard ON heard.event_id = match.event_id
    CROSS JOIN LATERAL (
      SELECT * FROM clockgrove.cognitive_search i
       WHERE i.tenant_id = row_tenant_id AND i.event_id = match.event_id OFFSET 0
    ) item
    LEFT JOIN focused ON focused.event_id=item.event_id
    JOIN clockgrove.conversation_sessions AS session
      ON session.tenant_id = item.tenant_id AND session.session_id = row_session_id
    -- Match selection and memory RLS still run first. Reading the payload here requires the
    -- caller's private ceiling, as does the speaker's directional relationship table below.
    LEFT JOIN clockgrove.cognitive_events AS event
      ON event.tenant_id = item.tenant_id AND event.event_id = item.event_id
     AND clockgrove.runtime_can_access(event.tenant_id,event.privacy_class)
    LEFT JOIN LATERAL (
      SELECT max(subject.rank)::integer AS rank
        FROM (
          SELECT sum(edge.magnitude) AS rank
            FROM clockgrove.actor_relationships AS edge
           WHERE clockgrove.runtime_can_access(edge.tenant_id,edge.privacy_class)
             AND clockgrove.runtime_world_cognition_reader(edge.tenant_id,edge.world_id)
             AND edge.tenant_id = session.tenant_id AND edge.world_id = session.world_id
             AND edge.timeline_id = session.timeline_id AND edge.actor_id = session.actor_id
             AND edge.to_actor_id <> session.actor_id
             AND edge.relationship_type IN ('familiarity', 'affection')
             AND CASE item.source_kind
                   WHEN 'belief' THEN edge.to_actor_id = event.payload -> 'proposition' ->> 'subject'
                   WHEN 'episode' THEN (event.payload -> 'participants') ? edge.to_actor_id
                   ELSE false
                 END
           GROUP BY edge.to_actor_id
        ) AS subject
    ) AS closeness ON event.event_id IS NOT NULL
   ORDER BY coalesce(focused.priority,2),
            CASE WHEN focused.priority IS NOT NULL THEN item.actor_sequence END DESC NULLS LAST,
            rank DESC, relationship DESC, item.source_kind, item.source_id
   LIMIT 20
$$;
CREATE OR REPLACE FUNCTION clockgrove.actor_heard_words(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text, rank integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.resident_window(row_tenant_id,row_session_id,NULL)
  ), heard AS MATERIALIZED (
    SELECT item.event_id, item.source_id
      FROM scope
      JOIN clockgrove.cognitive_search AS item
        ON item.tenant_id = row_tenant_id AND item.event_id = scope.event_id
     WHERE item.source_kind = 'episode' AND item.epistemic = 'direct'
       AND item.search_vector @@ 'visitorspeech | visitor & common | order & told'::tsquery
       -- Of the commons' events only an ending has words: a change of amounts is no heard line.
       AND (item.search_vector @@ 'visitorspeech | order & told'::tsquery OR (
         SELECT ending.payload #>> '{fact,says}'
           FROM clockgrove.cognitive_events AS c
           JOIN clockgrove.events AS ending
             ON ending.tenant_id = c.tenant_id AND ending.event_id = c.payload ->> 'sourceEventId'
            AND ending.event_type = 'visitor.commons'
          WHERE c.tenant_id = row_tenant_id AND c.event_id = item.event_id) IS NOT NULL)
     ORDER BY scope.priority,item.actor_sequence DESC,item.event_id LIMIT 512
  ), dialogue AS (
    SELECT * FROM heard
    UNION ALL
    -- Visible silence requests cannot displace any of the newest 512 heard lines.
    (SELECT item.event_id, item.source_id
       FROM scope JOIN clockgrove.cognitive_search item
         ON item.tenant_id = row_tenant_id AND item.event_id = scope.event_id
      WHERE item.source_kind = 'episode' AND item.epistemic = 'direct'
        AND item.search_vector @@ 'visitor & quiet'::tsquery
        AND item.content LIKE 'episode visitor.quiet %'
      ORDER BY scope.priority,item.actor_sequence DESC,item.event_id LIMIT 512)
  ), recalled AS (
    -- Rank the same redacted words and appearances a Talk may read. A bystander's
    -- whisper has a gesture to find, but no text to match even indirectly.
    SELECT h.event_id, to_tsvector('pg_catalog.english'::regconfig, format('%s %s %s %s',
             r.source ->> 'text', r.source ->> 'visitor', r.source ->> 'resident',
             CASE r.source ->> 'kind'
               WHEN 'address' THEN 'asked question spoke'
               WHEN 'answer' THEN 'answered reply'
               WHEN 'quiet' THEN 'asked quiet silence'
               WHEN 'whisper' THEN 'whisper' END)) AS words
      FROM (SELECT array_agg(source_id) AS ids FROM dialogue HAVING count(*) > 0) batch
      CROSS JOIN LATERAL clockgrove.actor_memory_recall(row_tenant_id, row_session_id, batch.ids) r
      JOIN dialogue h USING (source_id)
     WHERE r.source_event_type IN ('order.told', 'visitor.commons', 'VisitorSpeech', 'visitor.quiet')
  )
  SELECT event_id, round(ts_rank(words, clockgrove.actor_memory_query(row_query)) * 1000000)::integer
    FROM recalled WHERE words @@ clockgrove.actor_memory_query(row_query)
$$;
