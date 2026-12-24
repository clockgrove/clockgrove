-- A shared guest talks with a resident, who answers aloud (issue 2192).
CREATE OR REPLACE FUNCTION clockgrove.runtime_delivery_authorized(t text, w text, tl text, s text, p text, a text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions cs
    JOIN clockgrove.conversation_participants cp USING (tenant_id,session_id)
    JOIN clockgrove.world_memberships m ON m.tenant_id=cs.tenant_id AND m.world_id=cs.world_id
      AND m.timeline_id=cs.timeline_id AND m.space_id=cs.space_id AND m.principal_id=cp.principal_id
    WHERE cs.tenant_id=t AND cs.world_id=w AND cs.timeline_id=tl AND (s IS NULL OR cs.space_id=s)
      AND cs.actor_id=a AND cp.principal_id=p AND cs.state<>'deleted'
      AND clockgrove.membership_in_force(m) AND 'runtime:world-observe'=ANY(m.grants)
      -- A shared guest holds no conversation category: only its talk aloud opens a session (issue 2192).
      AND (m.privacy_ceiling->'allowedCategories' ? 'conversation' OR 'world-guest'=ANY(m.roles)))
$$;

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
     AND e.privacy_class = 'public_scene' AND e.event_type IN ('visitor.media', 'VisitorSpeech')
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

DROP TRIGGER visitor_speech_review ON clockgrove.events;
CREATE TRIGGER visitor_speech_review AFTER INSERT ON clockgrove.events FOR EACH ROW
  -- A resident's answer is no guest's words to hold or review (issue 2192).
  WHEN (NEW.event_type='VisitorSpeech' AND NOT NEW.payload ? 'speakerActorId') EXECUTE FUNCTION clockgrove.review_visitor_speech();

-- Words heard are found by what they say, not only by where they were said.
-- The actor's own memories of words it heard in full that match the query, best first by rank. Its search
-- index holds an episode's type and place only: the words stay in their journaled event, so they are
-- matched there (issue 2192). Gated by actor_memory_scope and accessibility as actor_memory_matches is.
-- Bounded to the actor's newest 512 heard lines (0.25 MiB of text at 512 characters), so a long life
-- costs a turn no more.
CREATE FUNCTION clockgrove.actor_heard_words(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text, rank integer)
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
       AND item.search_vector @@ 'visitorspeech'::tsquery
     ORDER BY item.actor_sequence DESC LIMIT 512
  )
  SELECT heard.event_id, round(ts_rank(to_tsvector('pg_catalog.english'::regconfig, e.payload ->> 'text'),
           clockgrove.actor_memory_query(row_query)) * 1000000)::integer
    FROM heard
    JOIN clockgrove.cognitive_events AS c ON c.tenant_id = row_tenant_id AND c.event_id = heard.event_id
    JOIN clockgrove.events AS e
      ON e.tenant_id = row_tenant_id AND e.world_id = heard.world_id AND e.timeline_id = heard.timeline_id
     AND e.event_id = c.payload ->> 'sourceEventId' AND e.event_type = 'VisitorSpeech'
     AND e.privacy_class = 'public_scene'
   WHERE to_tsvector('pg_catalog.english'::regconfig, e.payload ->> 'text') @@ clockgrove.actor_memory_query(row_query)
     AND (e.payload ->> 'kind' IN ('say', 'emote') AND e.payload -> 'witnesses' ? heard.actor_id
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
REVOKE ALL ON FUNCTION clockgrove.actor_heard_words(row_tenant_id text, row_session_id text, row_query text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_heard_words(row_tenant_id text, row_session_id text, row_query text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_matches(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT event_id FROM clockgrove.actor_memory_matches_private(row_tenant_id,row_session_id,row_query)
   WHERE row_query IS NOT NULL
  UNION
  SELECT event_id FROM clockgrove.actor_heard_words(row_tenant_id,row_session_id,row_query)
$$;

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_candidates(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(source_kind text, source_id text, revision integer, event_id text, content text, byte_length integer, source_hash text, rank integer, relationship integer)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT item.source_kind, item.source_id, item.revision, item.event_id, item.content,
         item.byte_length, item.source_hash,
         greatest(round(ts_rank(item.search_vector, clockgrove.actor_memory_query(row_query)) * 1000000)::integer,
           heard.rank) AS rank,
         coalesce(closeness.rank, 0) AS relationship
    FROM clockgrove.actor_memory_matches(row_tenant_id, row_session_id, row_query) AS match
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
