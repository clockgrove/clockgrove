-- Everything a character says carries how they know it (issue 1987).
SET check_function_bodies = false;

-- What the asked beliefs of the session's actor rest on, so a reply can say how it knows them (#1987).
-- Consolidation's own revisions are no evidence: each belief answers with the newest one below them that
-- its evidence made. Its ground is the episode that caused it, with the perception it formed from; what a
-- guess came from is in its payload, to be asked for in turn.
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
       WHERE e.event_id = evidence.payload ->> 'episodeId') AS rests_on
   WHERE NOT historical OR clockgrove.runtime_can_access(row_tenant_id, 'private_cognition')
      OR NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS session
        WHERE session.tenant_id = row_tenant_id AND session.session_id = row_session_id
          AND clockgrove.actor_is_dead(session.tenant_id, session.world_id, session.timeline_id, session.actor_id))
   ORDER BY item.source_id, item.revision, item.actor_sequence DESC
$$;

REVOKE ALL ON FUNCTION clockgrove.actor_memory_grounds(row_tenant_id text, row_session_id text, requested_belief_ids text[], requested_revisions integer[], historical boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_memory_grounds(row_tenant_id text, row_session_id text, requested_belief_ids text[], requested_revisions integer[], historical boolean) TO clockgrove_runtime;

-- The reply whose claims and sources a turn read again, and may repeat, so that deleting what that reply
-- was said from takes the turn back too.
ALTER TABLE clockgrove.conversation_turn_fibers ADD COLUMN said_message_id text;
GRANT UPDATE(said_message_id) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.runs_recalling(t text, w text, recalled text[]) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  touched text[];
  more text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO touched
    FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
   WHERE m.tenant_id = t AND m.world_id = w AND entry ->> 'decision' = 'included'
     AND entry ->> 'source' IN ('episode', 'belief') AND entry ->> 'sourceId' = ANY (recalled);
  WHILE touched <> '{}' LOOP
    WITH carried AS (
      SELECT l.document, l.edition::text AS version FROM clockgrove.document_lines_of(t, touched) AS l
       WHERE l.told <> '{}'
    ), said AS (
      SELECT DISTINCT r.session_id, r.input_message_id || ':reply' AS message_id FROM clockgrove.agent_runs AS r
       WHERE r.tenant_id = t AND r.run_id = ANY (touched)
    ), read AS (
      SELECT m.run_id, m.session_id, entry ->> 'source' AS source, entry ->> 'sourceId' AS source_id,
             entry ->> 'version' AS version
        FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
       WHERE m.tenant_id = t AND m.world_id = w AND NOT m.run_id = ANY (touched)
         AND entry ->> 'decision' = 'included' AND entry ->> 'source' IN ('document', 'message')
    )
    SELECT array_agg(DISTINCT found.run_id) INTO more FROM (
      SELECT read.run_id FROM read JOIN carried ON read.source = 'document'
         AND (read.source_id, read.version) = (carried.document, carried.version)
      UNION ALL SELECT read.run_id FROM read JOIN said ON read.source = 'message'
         AND (read.session_id, read.source_id) = (said.session_id, said.message_id)
      UNION ALL SELECT r.run_id FROM said JOIN clockgrove.conversation_turn_fibers AS turn
          ON turn.tenant_id = t AND (turn.session_id, turn.said_message_id) = (said.session_id, said.message_id)
        JOIN clockgrove.agent_runs AS r
          ON (r.tenant_id, r.session_id, r.input_message_id) = (turn.tenant_id, turn.session_id, turn.message_id)
       WHERE NOT r.run_id = ANY (touched)
      UNION ALL SELECT child.run_id FROM clockgrove.agent_runs AS child
       WHERE child.tenant_id = t AND child.parent_run_id = ANY (touched) AND NOT child.run_id = ANY (touched)
      UNION ALL SELECT again.run_id FROM clockgrove.agent_runs AS r JOIN clockgrove.agent_runs AS again
          ON (again.tenant_id, again.session_id, again.input_message_id) = (r.tenant_id, r.session_id, r.input_message_id)
       WHERE r.tenant_id = t AND r.run_id = ANY (touched) AND NOT again.run_id = ANY (touched)
    ) AS found;
    EXIT WHEN more IS NULL;
    touched := touched || more;
  END LOOP;
  RETURN touched;
END $$;
