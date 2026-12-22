-- Recalled episodes' owner, source type, own perception, public visitor.media fields and visitor policy (#1894).
-- Gated by actor_memory_scope like the other memory reads; callers pass candidates already filtered for accessibility.
-- A historical evidence reader of a dead actor without private_cognition gets only episodes cited as included
-- in a manifest it can read,
-- as cognitive_search_manifest_reader admits them.
CREATE FUNCTION clockgrove.actor_memory_recall(row_tenant_id text, row_session_id text, requested_episode_ids text[], historical boolean DEFAULT false) RETURNS TABLE(source_id text, actor_id text, source_event_type text, perception jsonb, source jsonb, policy jsonb)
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
         CASE WHEN e.event_id IS NOT NULL THEN jsonb_build_object(
           'kind', e.payload -> 'kind', 'text', e.payload -> 'text', 'objectId', e.payload -> 'objectId') END,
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
     AND e.privacy_class = 'public_scene' AND e.event_type = 'visitor.media'
   WHERE item.source_kind = 'episode' AND item.source_id = ANY(requested_episode_ids)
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

REVOKE ALL ON FUNCTION clockgrove.actor_memory_recall(row_tenant_id text, row_session_id text, requested_episode_ids text[], historical boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_memory_recall(row_tenant_id text, row_session_id text, requested_episode_ids text[], historical boolean) TO clockgrove_runtime;
