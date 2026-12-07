-- Synthetic canonical fixture copied from tests/database/authorization.sql retrieval setup.
SET ROLE clockgrove_runtime;
CREATE FUNCTION pg_temp.act_as(
  tenant text,
  principal text,
  ceiling text DEFAULT '{"version":1,"allowedCategories":["public_scene","private_cognition","conversation","credential","operator_evidence"]}'
) RETURNS void
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('app.tenant_id', tenant, true);
  PERFORM set_config('app.principal_id', principal, true);
  PERFORM set_config('app.privacy_ceiling', ceiling, true);
END;
$f$;

CREATE FUNCTION pg_temp.memory_decide(tenant text, principal text, world text, timeline text)
RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM pg_temp.act_as(tenant, principal);
  INSERT INTO clockgrove.command_receipts
    SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
      jsonb_build_object('command_id', 'command-' || timeline, 'status', 'pending', 'authority_decision_id',
        null, 'committed_at', null, 'canonical_event_ids', '[]'::jsonb))).*
    FROM clockgrove.command_receipts AS receipt WHERE command_id IN ('command-a', 'command-b');
  INSERT INTO clockgrove.authority_decisions
    SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
      jsonb_build_object('authority_decision_id', 'authority:command-' || timeline,
        'command_id', 'command-' || timeline, 'world_id', world, 'timeline_id', timeline))).*
    FROM clockgrove.authority_decisions AS decision WHERE command_id IN ('command-a', 'command-b');
END $f$;
CREATE FUNCTION pg_temp.memory_index(event text, principal text, forged text DEFAULT NULL)
RETURNS void LANGUAGE sql AS $f$
  INSERT INTO clockgrove.cognitive_search (tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence,
    source_kind, source_id, revision, epistemic, content, byte_length, source_hash, principal_id)
  SELECT tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence,
         CASE event_type WHEN 'BeliefRevised' THEN 'belief' ELSE 'episode' END,
         coalesce(payload ->> 'beliefId', payload ->> 'episodeId'), coalesce((payload ->> 'revision')::integer, 1),
         payload -> 'provenance' ->> 'epistemic', content, octet_length(content),
         encode(sha256(convert_to(content, 'UTF8')), 'hex'), principal
    FROM clockgrove.cognitive_events,
         LATERAL coalesce(forged, clockgrove.cognitive_search_text(event_type, payload)) AS content
   WHERE event_id = event
$f$;
-- A belief revision (revision > 0) or an episode (0) mentioning a snack dish and food, then its
-- projection row unless `indexed` is false; all as the world's system principal, as the cognition pass.
CREATE FUNCTION pg_temp.memory_event(tenant text, world text, timeline text, actor text, seq integer,
  event text, subject text, revision integer, epistemic text DEFAULT 'direct', indexed boolean DEFAULT true)
RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM pg_temp.act_as(tenant, 'system:world:' || world);
  INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
    event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
    principal_id, command_id, authority_decision_id)
  VALUES (tenant, world, timeline, actor, seq, event,
    CASE WHEN revision > 0 THEN 'BeliefRevised' ELSE 'EpisodeRecorded' END, 2, seq, 'private_cognition',
    CASE WHEN revision > 0 THEN jsonb_build_object('beliefId', subject, 'revision', revision, 'status', 'active',
        'confidence', 5000, 'proposition', '{"subject":"snack-dish","relation":"holds","object":"food"}'::jsonb)
      ELSE jsonb_build_object('episodeId', subject, 'sourceEventType', 'SnackServed',
        'participants', '["food"]'::jsonb, 'place', jsonb_build_object('spaceId',subject)) END
    || jsonb_build_object('provenance', jsonb_build_object('ownerActorId', actor,
      'sources', '[{"kind":"event","id":"event-a-public","revision":1}]'::jsonb, 'acquisition', 'direct-perception',
      'epistemic', epistemic, 'policyVersion', 'p1', 'modelVersion', 'none')),
    'hash-' || event, 'system:world:' || world, 'command-' || timeline, 'authority:command-' || timeline);
  IF indexed THEN PERFORM pg_temp.memory_index(event, 'system:world:' || world); END IF;
END $f$;
-- The same-named actor-x in another world of tenant-a, and in a tenant-b world named like world-a.
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');
SELECT pg_temp.act_as('tenant-b', 'principal-b');
INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-b', 'world-a', 'ready');
INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-b', 'world-a', 'timeline-a');
SELECT pg_temp.memory_decide(tenant, principal, world, timeline)
  FROM (VALUES ('tenant-a', 'principal-a', 'world-a', 'timeline-a'), ('tenant-a', 'principal-a', 'world-x', 'timeline-x'),
               ('tenant-b', 'principal-b', 'world-a', 'timeline-a')) AS t (tenant, principal, world, timeline);
SELECT pg_temp.memory_event(tenant, world, timeline, actor, seq, event, subject, revision, epistemic)
  FROM (VALUES
    ('tenant-a', 'world-a', 'timeline-a', 'actor-x', 1, 'memory-x-belief-1', 'belief-x', 1, 'direct'),
    ('tenant-a', 'world-a', 'timeline-a', 'actor-x', 2, 'memory-x-belief-2', 'belief-x', 2, 'direct'),
    ('tenant-a', 'world-a', 'timeline-a', 'actor-x', 3, 'memory-x-direct', 'episode-x', 0, 'direct'),
    ('tenant-a', 'world-a', 'timeline-a', 'actor-x', 4, 'memory-x-hearsay', 'episode-x-heard', 0, 'hearsay'),
    ('tenant-a', 'world-a', 'timeline-a', 'actor-y', 1, 'memory-y', 'belief-x', 1, 'direct'),
    ('tenant-a', 'world-x', 'timeline-x', 'actor-x', 1, 'memory-x-world', 'belief-x', 3, 'direct'),
    ('tenant-b', 'world-a', 'timeline-a', 'actor-x', 1, 'memory-x-tenant', 'belief-x', 3, 'direct')
  ) AS t (tenant, world, timeline, actor, seq, event, subject, revision, epistemic);
-- actor-x's episode at sequence 5 on timeline-a commits after the forks' barrier read the cut (head 4)
-- but before their branch rows: outside the cut, though older than the branches. branch-1 and
-- branch-2 are forked as the runtime forks (a world-author decision, the branch, its manifest), then
-- one row on each.
SELECT pg_temp.memory_event('tenant-a', 'world-a', 'timeline-a', 'actor-x', 5, 'memory-x-late', 'memory-x-late', 0);
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.command_receipts
  SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
    jsonb_build_object('command_id', 'trusted:fork:fork-' || branch, 'status', 'pending',
      'authority_decision_id', NULL, 'committed_at', NULL))).*
  FROM clockgrove.command_receipts AS receipt, (VALUES ('branch-1'), ('branch-2')) AS t (branch)
  WHERE tenant_id = 'tenant-a' AND command_id = 'trusted:fork:fork-a';
INSERT INTO clockgrove.authority_decisions
  SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
    jsonb_build_object('authority_decision_id', 'authority:fork-' || branch,
      'command_id', 'trusted:fork:fork-' || branch))).*
  FROM clockgrove.authority_decisions AS decision, (VALUES ('branch-1'), ('branch-2')) AS t (branch)
  WHERE tenant_id = 'tenant-a' AND command_id = 'trusted:fork:fork-a';
INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, parent_timeline_id)
  VALUES ('tenant-a', 'world-a', 'branch-1', 'branch', 'timeline-a'),
         ('tenant-a', 'world-a', 'branch-2', 'branch', 'timeline-a');
INSERT INTO clockgrove.fork_manifests (tenant_id, world_id, parent_timeline_id, branch_timeline_id,
  fork_request_id, command_id, schema_version, manifest, manifest_hash, barrier_pause_ms, barrier_snapshot,
  principal_id, authority_decision_id)
  SELECT 'tenant-a', 'world-a', 'timeline-a', branch, 'fork-' || branch, 'trusted:fork:fork-' || branch, 1,
         '{"cognitiveHeads":[{"actorId":"actor-x","actorSequence":"4","eventId":"memory-x-hearsay","commandId":"command-timeline-a"},
           {"actorId":"actor-y","actorSequence":"1","eventId":"memory-y","commandId":"command-timeline-a"}]}',
         repeat('c', 64), 0, pg_current_snapshot(), 'principal-a', 'authority:fork-' || branch
    FROM (VALUES ('branch-1'), ('branch-2')) AS t (branch);
INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id)
  VALUES ('tenant-a', 'world-a', 'branch-1', 'partition-a', 'space-a');
SELECT pg_temp.memory_decide('tenant-a', 'principal-a', 'world-a', timeline)
  FROM (VALUES ('branch-1'), ('branch-2')) AS t (timeline);
SELECT pg_temp.memory_event('tenant-a', 'world-a', timeline, 'actor-x', seq, event, event, 0, 'direct', indexed)
  FROM (VALUES ('branch-1', 1, 'memory-x-branch', true), ('branch-2', 1, 'memory-x-sibling', true),
               ('branch-1', 2, 'memory-x-pending', false))
    AS t (timeline, seq, event, indexed);
-- Parallel continuations of the inherited belief have the same belief ID and revision.
SELECT pg_temp.memory_event('tenant-a', 'world-a', branch, 'actor-x', seq, event, 'belief-x', 3)
  FROM (VALUES ('branch-1', 3, 'memory-x-branch-belief'), ('branch-2', 2, 'memory-x-sibling-belief'))
    AS sibling(branch, seq, event);
-- principal-a talks to actor-x on branch-1; principal-a2 on timeline-a, whose summary mentions food.
SELECT pg_temp.act_as('tenant-a', 'principal-a2');
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-a', 'principal-a2');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-m2', 'principal-a2', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (tenant_id, session_id, world_id, timeline_id, partition_id,
  space_id, actor_id, voice_mode)
  VALUES ('tenant-a', 'session-m2', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'actor-x', 'cognitive');
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-m1', 'principal-a', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (tenant_id, session_id, world_id, timeline_id, partition_id,
  space_id, actor_id, voice_mode)
  VALUES ('tenant-a', 'session-m1', 'world-a', 'branch-1', 'partition-a', 'space-a', 'actor-x', 'cognitive');
INSERT INTO clockgrove.document_change_sets (tenant_id, change_set_id, world_id, timeline_id, actor_id,
  proposer, principal_id, status, operation_count)
  VALUES ('tenant-a', 'cs-memory', 'world-a', 'timeline-a', 'actor-x', 'operator', 'principal-a', 'committed', 1);
INSERT INTO clockgrove.actor_documents (tenant_id, document_id, world_id, timeline_id, actor_id, path, kind,
  write_class, session_id)
  VALUES ('tenant-a', 'doc-memory-m2', 'world-a', 'timeline-a', 'actor-x', 'sessions/session-m2/summary.md',
          'session_summary', 'actor_writable', 'session-m2');
INSERT INTO clockgrove.actor_document_versions (tenant_id, document_id, version, world_id, timeline_id,
  actor_id, session_id, state, content, byte_length, source_hash, change_set_id)
  VALUES ('tenant-a', 'doc-memory-m2', 1, 'world-a', 'timeline-a', 'actor-x', 'session-m2', 'active',
          'snack dish food', 15, encode(sha256(convert_to('snack dish food', 'UTF8')), 'hex'), 'cs-memory');

-- Test-only adapter for pgvector's index scan, which needs the authorized vectors as a relation.
-- The participant and the candidate set are resolved by the ordinary retrieval boundary.
RESET ROLE;
CREATE FUNCTION clockgrove.eval_turn_vectors(t text, sid text, scope_name text, q text, route_alias text, route_version text)
RETURNS TABLE (item_key jsonb, embedding public.vector)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
  WITH admitted AS MATERIALIZED (
    SELECT candidate, session.world_id,
           coalesce(candidate->>'_origin_timeline',session.timeline_id) AS origin
    FROM clockgrove.conversation_sessions session
    CROSS JOIN LATERAL jsonb_array_elements(clockgrove.turn_retrieval_candidates_private(t,sid,scope_name,q)) candidate
    WHERE session.tenant_id=t AND session.session_id=sid
  )
  SELECT jsonb_build_array(e.source_kind,e.source_id,e.revision,e.chunk_ordinal,e.source_hash),
         e.embedding
  FROM admitted a JOIN clockgrove.cognitive_embeddings e
    ON e.tenant_id=t AND e.world_id=a.world_id AND e.timeline_id=a.origin
   AND e.source_kind=a.candidate->>'source_kind' AND e.source_id=a.candidate->>'source_id'
   AND e.revision=(a.candidate->>'revision')::integer
   AND e.chunk_ordinal=coalesce((a.candidate->>'chunk_ordinal')::integer,0)
   AND e.source_hash=a.candidate->>'source_hash' AND e.alias=route_alias AND e.version=route_version
$$;
REVOKE ALL ON FUNCTION clockgrove.eval_turn_vectors(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.eval_turn_vectors(text,text,text,text,text,text) TO clockgrove_runtime;
