-- Everything a character says carries how they know it (issue 1987).
SET check_function_bodies = false;

-- What the asked beliefs of the session's actor rest on, so a reply can say how it knows them (#1987).
-- Consolidation's own revisions are no evidence: each belief answers with the newest one below them that
-- its evidence made. Its grounds are the episode that caused it or, for one it inferred, every episode
-- its provenance names, each with the perception it formed from.
-- Gated by actor_memory_scope, and for a dead actor as actor_memory_recall is.
CREATE FUNCTION clockgrove.actor_memory_grounds(row_tenant_id text, row_session_id text, requested_belief_ids text[], requested_revisions integer[], historical boolean DEFAULT false) RETURNS TABLE(source_id text, revision integer, belief jsonb, grounds jsonb)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT DISTINCT ON (item.source_id, item.revision)
         item.source_id, item.revision, evidence.payload, rests_on.grounds
    FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical) AS scope
    JOIN unnest(requested_belief_ids, requested_revisions) AS wanted (belief_id, revision) ON true
    JOIN clockgrove.cognitive_search AS item
      ON item.tenant_id = row_tenant_id AND item.world_id = scope.world_id
     AND item.timeline_id = scope.timeline_id AND item.actor_id = scope.actor_id
     AND item.actor_sequence <= scope.through_sequence
     AND item.source_kind = 'belief' AND item.source_id = wanted.belief_id AND item.revision = wanted.revision
    CROSS JOIN LATERAL (
      SELECT held.payload
        FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical) AS lineage
        JOIN clockgrove.cognitive_events AS held
          ON held.tenant_id = row_tenant_id AND held.world_id = lineage.world_id
         AND held.timeline_id = lineage.timeline_id AND held.actor_id = lineage.actor_id
         AND held.actor_sequence <= lineage.through_sequence
         AND held.event_type = 'BeliefRevised' AND held.schema_version = 2
         AND held.payload ->> 'beliefId' = item.source_id
         AND (held.payload ->> 'revision')::integer <= item.revision
       WHERE held.payload -> 'provenance' ->> 'acquisition' <> 'consolidation'
       ORDER BY (held.payload ->> 'revision')::integer DESC
       LIMIT 1) AS evidence
    CROSS JOIN LATERAL (
      SELECT coalesce(jsonb_agg(jsonb_build_object('episode', e.payload, 'perception', p.payload)
               ORDER BY e.actor_sequence), '[]'::jsonb) AS grounds
        FROM clockgrove.actor_memory_scope(row_tenant_id, row_session_id, historical) AS lineage
        JOIN clockgrove.cognitive_events AS e
          ON e.tenant_id = row_tenant_id AND e.world_id = lineage.world_id
         AND e.timeline_id = lineage.timeline_id AND e.actor_id = lineage.actor_id
         AND e.actor_sequence <= lineage.through_sequence AND e.event_type = 'EpisodeRecorded'
        LEFT JOIN clockgrove.cognitive_events AS p
          ON p.tenant_id = e.tenant_id AND p.world_id = e.world_id
         AND p.timeline_id = e.timeline_id AND p.actor_id = e.actor_id AND p.event_type = 'PerceptionRecorded'
         AND p.event_id = e.payload -> 'perceptionIds' ->> 0
         AND p.payload ->> 'sourceEventId' = e.payload ->> 'sourceEventId'
       WHERE e.event_id = evidence.payload ->> 'episodeId'
          OR evidence.payload -> 'provenance' ->> 'acquisition' = 'inference'
             AND EXISTS (SELECT 1 FROM jsonb_array_elements(evidence.payload -> 'provenance' -> 'sources') AS source
                          WHERE source ->> 'id' IN (e.event_id, e.payload ->> 'sourceEventId', e.payload -> 'perceptionIds' ->> 0))
      ) AS rests_on
   WHERE NOT historical OR clockgrove.runtime_can_access(row_tenant_id, 'private_cognition')
      OR NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS session
        WHERE session.tenant_id = row_tenant_id AND session.session_id = row_session_id
          AND clockgrove.actor_is_dead(session.tenant_id, session.world_id, session.timeline_id, session.actor_id))
   ORDER BY item.source_id, item.revision, item.actor_sequence DESC
$$;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_grounds(row_tenant_id text, row_session_id text, requested_belief_ids text[], requested_revisions integer[], historical boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_memory_grounds(row_tenant_id text, row_session_id text, requested_belief_ids text[], requested_revisions integer[], historical boolean) TO clockgrove_runtime;
