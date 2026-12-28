INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES ('visitor.quiet', 'recalled');

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_recall(row_tenant_id text, row_session_id text, requested_episode_ids text[], historical boolean DEFAULT false) RETURNS TABLE(source_id text, actor_id text, source_event_type text, perception jsonb, source jsonb, policy jsonb)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical)
  ), world_policy AS MATERIALIZED (
    SELECT (SELECT decoded.policy
              FROM clockgrove_birth.pack_installations AS installation
              JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
              CROSS JOIN LATERAL (SELECT convert_from(resource.content, 'UTF8')::jsonb AS policy) AS decoded
             WHERE installation.tenant_id = row_tenant_id AND installation.world_id = scope.world_id
               AND resource.resource_kind = 'policies'
               AND decoded.policy ->> 'type' = 'clockgrove.visitor-policy') AS policy
      FROM scope
  )
  SELECT DISTINCT ON (item.source_id)
         item.source_id, c.actor_id, c.payload ->> 'sourceEventType', p.payload,
         CASE WHEN e.event_type IN ('VisitorSpeech', 'visitor.quiet') THEN
           jsonb_strip_nulls(jsonb_build_object(
             'kind', CASE WHEN e.event_type = 'visitor.quiet' THEN 'quiet'
                          WHEN e.payload ? 'speakerActorId' THEN 'answer'
                          WHEN e.payload ->> 'kind' = 'say' AND e.payload -> 'dialogue' ? 'residentId' THEN 'address'
                          ELSE e.payload ->> 'kind' END,
             'speakerPersonaId', CASE WHEN NOT e.payload ? 'speakerActorId' AND e.payload #> '{dialogue,seen}' ? c.actor_id THEN e.attribution ->> 'personaId' END,
             'speakerActorId', CASE WHEN e.payload #> '{dialogue,recognized}' ? c.actor_id OR e.payload ->> 'speakerActorId' = c.actor_id THEN e.payload ->> 'speakerActorId' END,
             'visitor', CASE WHEN e.payload #> '{dialogue,seen}' ? c.actor_id THEN e.payload #> '{dialogue,visitor}' END,
             'participant', e.payload #>> '{dialogue,residentId}' = c.actor_id,
             'resident', CASE WHEN e.payload #> '{dialogue,recognized}' ? c.actor_id THEN e.payload #>> '{dialogue,resident}' END,
             'text', CASE WHEN e.payload ->> 'speakerActorId' = c.actor_id
                          OR e.payload ->> 'kind' IN ('say', 'emote') AND e.payload -> 'witnesses' ? c.actor_id
                          OR e.payload ->> 'kind' = 'whisper' AND e.payload ->> 'recipientActorId' = c.actor_id
                             AND NOT e.payload ? 'recipientUnheard'
                          THEN e.payload -> 'text' END))
              WHEN e.event_type = 'visitor.commons' THEN jsonb_build_object('text', e.payload #> '{fact,says}',
                'action', e.payload #> '{fact,action}')
              -- Words a carrier was sent to say, for whom they were alone (#2196).
              WHEN e.event_type = 'order.told' THEN jsonb_build_object(
                'speakerActorId', clockgrove.order_told_field(e.payload, 'objectId'),
                'text', CASE WHEN clockgrove.order_told_field(e.payload, 'recipientId') = c.actor_id
                        THEN clockgrove.order_told_field(e.payload, 'text') END)
              WHEN e.event_type = 'visitor.sound' THEN jsonb_build_object('kind', e.payload -> 'kind')
                || CASE WHEN e.payload -> 'saw' ? c.actor_id THEN jsonb_strip_nulls(jsonb_build_object(
                  'speakerPersonaId', e.attribution ->> 'personaId', 'at', e.payload -> 'at')) ELSE '{}'::jsonb END
              WHEN e.event_type = 'visitor.examined' THEN jsonb_build_object('speakerPersonaId', e.attribution ->> 'personaId')
              WHEN e.event_id IS NOT NULL THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'objectId', e.payload -> 'objectId', 'mediaId', e.payload -> 'mediaId',
           -- A brought thing's words are in no event: its own row holds them until they are erased (#1930).
           'text', CASE WHEN e.payload ? 'mediaId' THEN to_jsonb(clockgrove.played_media_words(e.tenant_id, e.world_id, e.event_id))
                   ELSE e.payload -> 'text' END) END,
         world_policy.policy
    FROM scope
    CROSS JOIN world_policy
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
     AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
     AND item.actor_sequence <= scope.through_sequence
    JOIN clockgrove.cognitive_events AS c
      ON c.tenant_id = item.tenant_id AND c.world_id = item.world_id
     AND c.timeline_id = item.timeline_id AND c.actor_id = item.actor_id
     AND c.event_id = item.event_id AND c.event_type = 'EpisodeRecorded'
    LEFT JOIN clockgrove.cognitive_events AS p
      ON p.tenant_id = c.tenant_id AND p.world_id = c.world_id
     AND p.timeline_id = c.timeline_id AND p.actor_id = c.actor_id AND p.event_type = 'PerceptionRecorded'
     AND p.event_id = c.payload -> 'perceptionIds' ->> 0
     AND p.payload ->> 'sourceEventId' = c.payload ->> 'sourceEventId'
    LEFT JOIN clockgrove.events AS e
      ON e.tenant_id = c.tenant_id AND e.world_id = c.world_id AND e.timeline_id = c.timeline_id
     AND e.event_id = c.payload ->> 'sourceEventId' AND e.event_type = c.payload ->> 'sourceEventType'
     AND e.privacy_class = 'public_scene' AND e.event_type IN (
       SELECT u.event_type FROM clockgrove.event_type_uses AS u WHERE u.use = 'recalled')
   WHERE item.source_kind = 'episode' AND item.source_id = ANY(requested_episode_ids)
     AND (historical OR NOT EXISTS (
       SELECT 1 FROM clockgrove.cognitive_events AS accessibility
        WHERE accessibility.tenant_id = row_tenant_id AND accessibility.world_id = scope.world_id
          AND accessibility.timeline_id = scope.timeline_id AND accessibility.actor_id = scope.actor_id
          AND accessibility.actor_sequence <= scope.through_sequence
          AND accessibility.event_type = 'EpisodeAccessibilityChanged'
          AND accessibility.payload ->> 'episodeId' = item.source_id
          AND accessibility.payload ->> 'accessibility' = 'inaccessible'))
     AND (NOT historical OR clockgrove.runtime_can_access(row_tenant_id, 'private_cognition')
       OR NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS session
         WHERE session.tenant_id = row_tenant_id AND session.session_id = row_session_id
           AND clockgrove.actor_is_dead(session.tenant_id, session.world_id, session.timeline_id, session.actor_id))
       OR clockgrove.runtime_can_access(row_tenant_id, 'operator_evidence') AND EXISTS (
         SELECT 1 FROM clockgrove.context_manifests AS m
          CROSS JOIN LATERAL clockgrove.actor_memory_scope(m.tenant_id, m.session_id, true) AS cited
          WHERE (m.tenant_id, m.world_id, m.actor_id) = (item.tenant_id, item.world_id, item.actor_id)
            AND (cited.world_id, cited.timeline_id, cited.actor_id) = (m.world_id, item.timeline_id, m.actor_id)
            AND item.actor_sequence <= cited.through_sequence
            AND m.entries @> jsonb_build_array(jsonb_build_object('decision', 'included',
              'source', item.source_kind, 'sourceId', item.source_id,
              'version', item.revision, 'sourceHash', item.source_hash))
            AND clockgrove.runtime_conversation_participant(m.tenant_id, m.session_id)
            AND NOT jsonb_path_exists(m.entries, '$[*].rank.relationship ? (@ > 0)')
            AND clockgrove.manifest_sources_readable(m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.entries)))
   ORDER BY item.source_id, item.revision DESC
$$;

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
               WHEN 'whisper' THEN 'whisper' END)) AS words
      FROM (SELECT array_agg(source_id) AS ids FROM dialogue HAVING count(*) > 0) batch
      CROSS JOIN LATERAL clockgrove.actor_memory_recall(row_tenant_id, row_session_id, batch.ids) r
      JOIN dialogue h USING (source_id)
     WHERE r.source_event_type IN ('order.told', 'visitor.commons', 'VisitorSpeech', 'visitor.quiet')
  )
  SELECT event_id, round(ts_rank(words, clockgrove.actor_memory_query(row_query)) * 1000000)::integer
    FROM recalled WHERE words @@ clockgrove.actor_memory_query(row_query)
$$;

CREATE OR REPLACE FUNCTION clockgrove.episode_event_refs(t text,w text,tl text,episode jsonb) RETURNS text[]
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT ARRAY(
  SELECT ref FROM clockgrove.events e
  CROSS JOIN LATERAL unnest(CASE
   WHEN e.event_type IN ('VisitorSpeech','visitor.quiet') THEN ARRAY[e.payload #>> '{dialogue,residentId}']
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
