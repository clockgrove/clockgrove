-- A character recalls the words a game's ending was told in (issue 2173).
SET check_function_bodies = false;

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
         CASE WHEN e.event_type = 'VisitorSpeech' THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'speakerPersonaId', e.attribution ->> 'personaId',
           'speakerActorId', e.payload -> 'speakerActorId',
           'text', CASE WHEN (e.payload ->> 'kind' IN ('say', 'emote') AND e.payload -> 'witnesses' ? c.actor_id)
                          OR (e.payload ->> 'kind' = 'whisper' AND e.payload ->> 'recipientActorId' = c.actor_id
                              AND NOT e.payload ? 'recipientUnheard')
                        THEN e.payload -> 'text' END)
              WHEN e.event_type = 'visitor.commons' THEN jsonb_build_object('text', e.payload #> '{fact,says}')
              WHEN e.event_type = 'visitor.sound' THEN jsonb_build_object('kind', e.payload -> 'kind')
                || CASE WHEN e.payload -> 'saw' ? c.actor_id THEN jsonb_strip_nulls(jsonb_build_object(
                  'speakerPersonaId', e.attribution ->> 'personaId', 'at', e.payload -> 'at')) ELSE '{}'::jsonb END
              WHEN e.event_id IS NOT NULL THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'objectId', e.payload -> 'objectId', 'mediaId', e.payload -> 'mediaId',
           -- A brought thing's words are in no event: its own row holds them until they are erased (#1930).
           'text', CASE WHEN e.payload ? 'mediaId' THEN (SELECT to_jsonb(kept.words) FROM clockgrove.media_desk_items AS kept
                      WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (e.tenant_id, e.world_id, e.payload ->> 'mediaId'))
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
     AND e.privacy_class = 'public_scene' AND e.event_type IN ('visitor.commons', 'visitor.media', 'visitor.sound', 'VisitorSpeech')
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
    SELECT item.event_id, item.source_id, scope.*
      FROM scope
      JOIN clockgrove.cognitive_search AS item
        ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
       AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
       AND item.actor_sequence <= scope.through_sequence
     WHERE item.source_kind = 'episode' AND item.epistemic = 'direct'
       AND item.search_vector @@ 'visitorspeech | visitor & common'::tsquery
       -- Of the commons' events only an ending has words: a change of amounts is no heard line.
       AND (item.search_vector @@ 'visitorspeech'::tsquery OR (
         SELECT ending.payload #>> '{fact,says}'
           FROM clockgrove.cognitive_events AS c
           JOIN clockgrove.events AS ending
             ON ending.tenant_id = c.tenant_id AND ending.event_id = c.payload ->> 'sourceEventId'
            AND ending.event_type = 'visitor.commons'
          WHERE c.tenant_id = row_tenant_id AND c.event_id = item.event_id) IS NOT NULL)
     ORDER BY item.actor_sequence DESC LIMIT 512
  )
  SELECT heard.event_id, round(ts_rank(to_tsvector('pg_catalog.english'::regconfig, coalesce(e.payload ->> 'text', e.payload #>> '{fact,says}')),
           clockgrove.actor_memory_query(row_query)) * 1000000)::integer
    FROM heard
    JOIN clockgrove.cognitive_events AS c ON c.tenant_id = row_tenant_id AND c.event_id = heard.event_id
    JOIN clockgrove.events AS e
      ON e.tenant_id = row_tenant_id AND e.world_id = heard.world_id AND e.timeline_id = heard.timeline_id
     AND e.event_id = c.payload ->> 'sourceEventId' AND e.event_type IN ('visitor.commons', 'VisitorSpeech')
     AND e.privacy_class = 'public_scene'
   WHERE to_tsvector('pg_catalog.english'::regconfig, coalesce(e.payload ->> 'text', e.payload #>> '{fact,says}')) @@ clockgrove.actor_memory_query(row_query)
     AND (e.event_type = 'visitor.commons'
       OR e.payload ->> 'kind' IN ('say', 'emote') AND e.payload -> 'witnesses' ? heard.actor_id
       OR e.payload ->> 'kind' = 'whisper' AND e.payload ->> 'recipientActorId' = heard.actor_id
          AND NOT e.payload ? 'recipientUnheard')
     AND NOT EXISTS (
       SELECT 1 FROM clockgrove.cognitive_events AS accessibility
        WHERE accessibility.tenant_id = row_tenant_id AND accessibility.world_id = heard.world_id
          AND accessibility.timeline_id = heard.timeline_id AND accessibility.actor_id = heard.actor_id
          AND accessibility.actor_sequence <= heard.through_sequence
          AND accessibility.event_type = 'EpisodeAccessibilityChanged'
          AND accessibility.payload ->> 'episodeId' = heard.source_id
          AND accessibility.payload ->> 'accessibility' = 'inaccessible')
$$;

-- A score carried across games is found again by its key once the world's state no longer keeps it
-- (issue 2173).
CREATE INDEX events_game_table_idx ON clockgrove.events (tenant_id, timeline_id, partition_id, (payload #>> '{fact,table,key}'), partition_sequence DESC)
  WHERE event_type = 'visitor.commons' AND payload #>> '{fact,table,key}' IS NOT NULL;
