CREATE OR REPLACE FUNCTION clockgrove.actor_memory_candidates(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(source_kind text, source_id text, revision integer, event_id text, content text, byte_length integer, source_hash text, rank integer, relationship integer)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  -- Search the witness's own labels before ranking. Keep them out of stored content and
  -- bound live perception reads as for heard words, independently of the speech window.
  WITH passages AS MATERIALIZED (
    SELECT i.event_id, i.source_id
      FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id) scope
      JOIN clockgrove.cognitive_search i
        ON i.tenant_id = row_tenant_id AND i.world_id = scope.world_id
       AND i.timeline_id = scope.timeline_id AND i.actor_id = scope.actor_id
       AND i.actor_sequence <= scope.through_sequence
     WHERE i.source_kind = 'episode' AND i.epistemic = 'direct'
       AND i.search_vector @@ clockgrove.actor_memory_query('VisitorTransition')
       AND i.content LIKE 'episode VisitorTransition %'
     ORDER BY i.actor_sequence DESC LIMIT 512
  ), handled AS MATERIALIZED (
    SELECT i.event_id, i.source_id
      FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id) scope
      JOIN clockgrove.cognitive_search i
        ON i.tenant_id = row_tenant_id AND i.world_id = scope.world_id
       AND i.timeline_id = scope.timeline_id AND i.actor_id = scope.actor_id
       AND i.actor_sequence <= scope.through_sequence
     WHERE i.source_kind = 'episode' AND i.epistemic = 'direct'
       AND i.search_vector @@ clockgrove.actor_memory_query('mobility commons use fastening brought')
       AND (i.content LIKE 'episode visitor.mobility %' OR i.content LIKE 'episode visitor.commons %' OR i.content LIKE 'episode visitor.use %' OR i.content LIKE 'episode visitor.fastening %' OR i.content LIKE 'episode visitor.brought %')
     ORDER BY i.actor_sequence DESC LIMIT 512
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
  ), matches AS (
    SELECT event_id, NULL::integer AS passage_rank
      FROM clockgrove.actor_memory_matches(row_tenant_id, row_session_id, row_query) indexed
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
    LEFT JOIN clockgrove.actor_heard_words(row_tenant_id, row_session_id, row_query) AS heard
      ON heard.event_id = match.event_id
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.event_id = match.event_id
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
   ORDER BY rank DESC, relationship DESC, item.source_kind, item.source_id
   LIMIT 20
$$;

CREATE OR REPLACE FUNCTION clockgrove.episode_event_refs(t text,w text,tl text,episode jsonb) RETURNS text[]
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT ARRAY(
  SELECT ref FROM clockgrove.events e
  CROSS JOIN LATERAL unnest(CASE
   WHEN e.event_type='visitor.brought' THEN ARRAY[e.payload ->> 'objectId']
   WHEN e.event_type IN ('visitor.fastening','visitor.use','visitor.commons') AND e.payload ? 'work' THEN
    ARRAY[e.payload #>> '{work,targetId}',e.payload #>> '{work,toolId}']
   WHEN e.event_type='visitor.commons' AND e.payload #> '{miss,work}' IS NOT NULL THEN
    ARRAY[e.payload #>> '{miss,work,targetId}',e.payload #>> '{miss,work,toolId}']
   WHEN e.event_type='visitor.mobility' AND e.payload ? 'handling' THEN
    ARRAY[e.payload #>> '{action,objectId}',e.payload #>> '{action,containerId}',e.payload ->> 'barTarget']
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
