CREATE OR REPLACE FUNCTION clockgrove.actor_heard_words(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text, rank integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id)
  ), heard AS MATERIALIZED (
    SELECT item.event_id, item.source_id
      FROM scope
      JOIN clockgrove.cognitive_search AS item
        ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
       AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
       AND item.actor_sequence <= scope.through_sequence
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
     ORDER BY item.actor_sequence DESC LIMIT 512
  ), dialogue AS (
    SELECT * FROM heard
    UNION ALL
    -- Visible silence requests cannot displace any of the newest 512 heard lines.
    (SELECT item.event_id, item.source_id
       FROM scope JOIN clockgrove.cognitive_search item
         ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
        AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
        AND item.actor_sequence <= scope.through_sequence
      WHERE item.source_kind = 'episode' AND item.epistemic = 'direct'
        AND item.search_vector @@ 'visitor & quiet'::tsquery
        AND item.content LIKE 'episode visitor.quiet %'
      ORDER BY item.actor_sequence DESC LIMIT 512)
  ), recalled AS (
    -- Rank the same redacted words and appearances a Talk may read. A bystander's
    -- whisper has a gesture to find, but no text to match even indirectly.
    SELECT h.event_id, to_tsvector('pg_catalog.english'::regconfig, format('%s %s %s %s',
             r.source ->> 'text', r.source ->> 'visitor', r.source ->> 'resident',
             CASE r.source ->> 'kind'
               WHEN 'address' THEN 'asked question spoke'
               WHEN 'answer' THEN 'answered reply'
               WHEN 'quiet' THEN 'asked quiet silence'
               WHEN 'whisper' THEN 'whisper' END)) AS words,
           coalesce(r.source ->> 'kind' = 'answer' AND r.source ->> 'speakerActorId' = r.actor_id, false) AS own
      FROM (SELECT array_agg(source_id) AS ids FROM dialogue HAVING count(*) > 0) batch
      CROSS JOIN LATERAL clockgrove.actor_memory_recall(row_tenant_id, row_session_id, batch.ids) r
      JOIN dialogue h USING (source_id)
     WHERE r.source_event_type IN ('order.told', 'visitor.commons', 'VisitorSpeech', 'visitor.quiet')
  )
  -- What the actor itself answered is no evidence of what it said: it comes after another's equal words.
  SELECT event_id, round(ts_rank(words, clockgrove.actor_memory_query(row_query)) * 1000000)::integer - own::integer
    FROM recalled WHERE words @@ clockgrove.actor_memory_query(row_query)
$$;
