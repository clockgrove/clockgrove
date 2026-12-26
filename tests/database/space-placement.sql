-- Space confinement of private actor data (issue 1236), as the superuser over seed.sql: one attack per
-- way a space member could reach an actor outside its spaces, each run as the runtime role. timeline-a
-- gets a second space, space-a2; branch-a is forked from it at partition-a's sequence 1 and installs
-- partition-a only. principal-sa is a member of space-a and principal-sa2 of space-a2, on timeline-a;
-- principal-ph is a member of space-a on timeline-a, which branch-a's cut records as its physical member.
-- The failure names every attack that still gets through.
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id, head_sequence)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a2', 'space-a2', 0),
         ('tenant-a', 'world-a', 'branch-a', 'partition-a', 'space-a', 0);
UPDATE clockgrove.fork_manifests SET manifest = jsonb_build_object('partitionHeads', jsonb_build_array(
    jsonb_build_object('partitionId', 'partition-a', 'spaceId', 'space-a', 'headSequence', '1'))),
  physical_members = '{"space-a":{"principal-ph":{"membership":"membership-principal-ph-timeline-a",
    "categories":["public_scene"],"grants":["runtime:world-inspect"]}}}'
 WHERE tenant_id = 'tenant-a' AND branch_timeline_id = 'branch-a';
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
  SELECT 'tenant-a', p FROM unnest(ARRAY['principal-sa', 'principal-sa2', 'principal-sb', 'principal-rv', 'principal-shelter', 'principal-ph']) p;
INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
    membership_id, persona_id, roles, grants, privacy_ceiling, committed_at, revoked_at)
  SELECT 'tenant-a', 'world-a', m.timeline_id, m.space_id, m.principal_id, 'membership-' || m.principal_id || '-' || m.timeline_id,
    'persona-' || m.principal_id, '{}',
    ARRAY['runtime:world-inspect', 'runtime:world-command', 'runtime:actor-govern'],
    '{"version":1,"allowedCategories":["public_scene","private_cognition","conversation"]}',
    statement_timestamp() - interval '1 minute', m.revoked_at
  FROM (VALUES ('principal-sa', 'timeline-a', 'space-a', NULL::timestamptz),
               ('principal-sa2', 'timeline-a', 'space-a2', NULL),
               ('principal-sb', 'branch-a', 'space-a', NULL),
               ('principal-shelter', 'branch-a', 'space-a', NULL),
               ('principal-rv', 'timeline-a', 'space-a', NULL),
               ('principal-ph', 'timeline-a', 'space-a', NULL),
               ('principal-rv', 'branch-a', 'space-a', statement_timestamp() - interval '30 seconds')) AS m (principal_id, timeline_id, space_id, revoked_at);
-- The graph. actor-a stands in space-a and actor-b2 in space-a2 (through room-1). actor-mv stood in
-- space-a until partition-a's sequence 2 moved it to space-a2, after branch-a's cut. On branch-a,
-- branch-born stands in shelter-a, which only timeline-a places in space-a.
INSERT INTO clockgrove.graph_nodes (tenant_id, world_id, timeline_id, node_id, node_kind,
    first_event_id, access_class, principal_id)
  SELECT 'tenant-a', 'world-a', n.timeline_id, n.node_id, n.node_kind, 'event-a-public', 'public_scene', 'system:world:world-a'
  FROM (VALUES ('timeline-a', 'space-a2', 'space'), ('timeline-a', 'actor-a', 'actor'), ('timeline-a', 'actor-b2', 'actor'),
               ('timeline-a', 'room-1', 'object'), ('timeline-a', 'actor-mv', 'actor'), ('timeline-a', 'shelter-a', 'object'),
               ('branch-a', 'shelter-a', 'object'), ('branch-a', 'branch-born', 'actor')) AS n (timeline_id, node_id, node_kind);
INSERT INTO clockgrove.graph_edges (tenant_id, world_id, timeline_id, edge_id, edge_type, from_node,
    to_node, source_event_id, valid_from, recorded_from, valid_to, recorded_to, ended_by_event_id, access_class, principal_id)
  SELECT 'tenant-a', 'world-a', e.timeline_id, e.edge_id, 'located-in', e.from_node, e.to_node, e.source_event_id, 0,
    statement_timestamp(), e.valid_to, CASE WHEN e.valid_to IS NULL THEN NULL ELSE statement_timestamp() END,
    e.ended_by, 'public_scene', 'system:world:world-a'
  FROM (VALUES ('timeline-a', 'sc-actor-a', 'actor-a', 'space-a', 'event-a-public', NULL::bigint, NULL),
               ('timeline-a', 'sc-actor-b2', 'actor-b2', 'room-1', 'event-a-public', NULL, NULL),
               ('timeline-a', 'sc-room-1', 'room-1', 'space-a2', 'event-a-public', NULL, NULL),
               ('timeline-a', 'sc-mv-before', 'actor-mv', 'space-a', 'event-a-public', 1, 'event-a-private'),
               ('timeline-a', 'sc-mv-after', 'actor-mv', 'space-a2', 'event-a-private', NULL, NULL),
               ('timeline-a', 'sc-shelter-a', 'shelter-a', 'space-a', 'event-a-public', NULL, NULL),
               ('branch-a', 'sc-branch-born', 'branch-born', 'shelter-a', 'event-a-public', NULL, NULL))
    AS e (timeline_id, edge_id, from_node, to_node, source_event_id, valid_to, ended_by);
-- Private rows: copies of a seeded perception of actor-a, one per actor and timeline under attack.
INSERT INTO clockgrove.cognitive_events
  SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(c) || jsonb_build_object(
    'timeline_id', x.timeline_id, 'actor_id', x.actor_id, 'event_id', 'sc-' || x.timeline_id || '-' || x.actor_id,
    'payload', jsonb_set(c.payload, '{provenance,ownerActorId}', to_jsonb(x.actor_id))))).*
    FROM (SELECT * FROM clockgrove.cognitive_events WHERE tenant_id = 'tenant-a' AND actor_id = 'actor-a'
            AND timeline_id = 'timeline-a' AND event_type = 'PerceptionRecorded' ORDER BY actor_sequence LIMIT 1) AS c,
         (VALUES ('timeline-a', 'actor-b2'), ('branch-a', 'actor-a'), ('branch-a', 'actor-b2'),
                 ('branch-a', 'actor-mv'), ('branch-a', 'branch-born')) AS x (timeline_id, actor_id);
INSERT INTO clockgrove.cognitive_events
  SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(c) || jsonb_build_object(
    'event_id', 'sc-episode-a', 'event_type', 'EpisodeRecorded', 'actor_sequence', 900000,
    'payload', c.payload || '{"episodeId":"sc-episode-a","sourceEventId":"sc-source"}'))).*
    FROM clockgrove.cognitive_events AS c WHERE c.tenant_id = 'tenant-a' AND c.event_id = 'cognitive-a-1';
INSERT INTO clockgrove.decision_utility_inputs (tenant_id, timeline_id, partition_id, command_id, draft_index,
    principal_id, authority_decision_id, document, input_hash)
  VALUES ('tenant-a', 'timeline-a', 'partition-a', 'command-a', 0, 'principal-a', 'authority:command-a', '[]', repeat('a', 64));
INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome,
    world_id, timeline_id, action_id, attribution, inputs)
  VALUES ('tenant-a', 'authority:sc-write', 'sc-write', 'allow', 'world-a', 'timeline-a', 'action-sc-write',
    '{"effectiveActorId":"world-a","causalRootActionId":"action-sc-write"}',
    '{"privacyCeiling":{"version":1,"allowedCategories":["private_cognition"]}}');
INSERT INTO clockgrove.conversation_sessions
    (tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode)
  VALUES ('tenant-a', 'sc-session', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'actor-a', 'cognitive');
INSERT INTO clockgrove.actor_activation_policies (tenant_id, world_id, timeline_id, space_id, actor_id, principal_id, configurations)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a2', 'actor-a', 'principal-sa2', '[{"kind":"perception","enabled":true}]');
-- N1: a chain of 20 forks below timeline-a, each installing only partition-a, with a member of
-- space-a on c4 alone and actor-b2's perception on c20.
DO $$
DECLARE depth integer;
BEGIN
  FOR depth IN 1..20 LOOP
    INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, parent_timeline_id)
      VALUES ('tenant-a', 'world-a', 'sc-c' || depth, 'branch', CASE depth WHEN 1 THEN 'timeline-a' ELSE 'sc-c' || (depth - 1) END);
    INSERT INTO clockgrove.fork_manifests
      SELECT (jsonb_populate_record(NULL::clockgrove.fork_manifests, to_jsonb(f) || jsonb_build_object(
        'branch_timeline_id', 'sc-c' || depth, 'parent_timeline_id', CASE depth WHEN 1 THEN 'timeline-a' ELSE 'sc-c' || (depth - 1) END,
        'fork_request_id', 'sc-fork-' || depth, 'command_id', 'trusted:fork:sc-fork-' || depth))).*
        FROM clockgrove.fork_manifests AS f WHERE f.tenant_id = 'tenant-a' AND f.branch_timeline_id = 'branch-a';
    INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id, head_sequence)
      VALUES ('tenant-a', 'world-a', 'sc-c' || depth, 'partition-a', 'space-a', 0);
  END LOOP;
END $$;
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
  VALUES ('tenant-a', 'principal-deep'), ('tenant-a', 'principal-gov'), ('tenant-a', 'principal-wide'),
         ('tenant-a', 'principal-nm');
-- N3-system: another world of the same tenant, whose system principal is no principal of world-a.
INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-sc-other', 'ready');
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id, system_world_id)
  VALUES ('tenant-a', 'system:world:world-sc-other', 'world-sc-other'), ('tenant-a', 'system:world:world-a', 'world-a')
  ON CONFLICT DO NOTHING;
INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
    membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
  VALUES ('tenant-a', 'world-a', 'sc-c4', 'space-a', 'principal-deep', 'membership-deep', 'persona-deep', '{}',
    ARRAY['runtime:world-inspect'], '{"version":1,"allowedCategories":["private_cognition"]}', statement_timestamp() - interval '1 minute'),
  -- N3: principal-wide is a member of both spaces of timeline-a.
         ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-wide', 'membership-wide-a', 'persona-wide', '{}',
    ARRAY['runtime:world-inspect'], '{"version":1,"allowedCategories":["private_cognition"]}', statement_timestamp() - interval '1 minute'),
         ('tenant-a', 'world-a', 'timeline-a', 'space-a2', 'principal-wide', 'membership-wide-a2', 'persona-wide', '{}',
    ARRAY['runtime:world-inspect'], '{"version":1,"allowedCategories":["private_cognition"]}', statement_timestamp() - interval '1 minute'),
  -- N2: principal-gov governs space-a and only inspects space-a2.
         ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-gov', 'membership-gov-a', 'persona-gov', '{}',
    ARRAY['runtime:world-inspect', 'runtime:actor-govern'], '{"version":1,"allowedCategories":["private_cognition"]}', statement_timestamp() - interval '1 minute'),
         ('tenant-a', 'world-a', 'timeline-a', 'space-a2', 'principal-gov', 'membership-gov-a2', 'persona-gov', '{}',
    ARRAY['runtime:world-inspect'], '{"version":1,"allowedCategories":["private_cognition"]}', statement_timestamp() - interval '1 minute');
INSERT INTO clockgrove.cognitive_events
  SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(c) || jsonb_build_object(
    'timeline_id', 'sc-c20', 'event_id', 'sc-sc-c20-actor-b2'))).*
    FROM clockgrove.cognitive_events AS c WHERE c.event_id = 'sc-timeline-a-actor-b2';
INSERT INTO clockgrove.conversation_sessions
    (tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode)
  VALUES ('tenant-a', 'sc-session-b2', 'world-a', 'timeline-a', 'partition-a2', 'space-a2', 'actor-b2', 'cognitive');
SET LOCAL session_replication_role = origin;

CREATE FUNCTION pg_temp.act(principal text, step_world text DEFAULT '', step_timeline text DEFAULT '') RETURNS void
  LANGUAGE sql AS $$
  SELECT set_config('app.tenant_id', 'tenant-a', true), set_config('app.principal_id', principal, true),
    set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["public_scene","private_cognition","conversation","operator_evidence"]}', true),
    set_config('app.world_step', step_world, true), set_config('app.world_step_timeline', step_timeline, true);
$$;
CREATE FUNCTION pg_temp.fail(finding text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('space.failed', coalesce(nullif(current_setting('space.failed', true), ''), '') || ' ' || finding, true);
$$;
-- Whether `principal` may open a session (N3, N3b); a refusal is P0002 and rolls back its rows. An
-- empty principal opens as the superuser, which bypasses row security, with the tenant set.
CREATE FUNCTION pg_temp.opens(principal text, sid text, tl text, part text, space text, actor text) RETURNS boolean
  LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(principal);
  IF principal = '' THEN
    RESET ROLE;
  ELSE
    INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
      VALUES ('tenant-a', sid, principal, 'persona-' || principal);
  END IF;
  INSERT INTO clockgrove.conversation_sessions
      (tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode)
    VALUES ('tenant-a', sid, 'world-a', tl, part, space, actor, 'cognitive');
  SET LOCAL ROLE clockgrove_runtime;
  RETURN true;
EXCEPTION WHEN sqlstate 'P0002' THEN RETURN false;
END $$;
-- What `principal` reaches of actor-a through its session `sid` (M1): the memory reader, a document, a
-- search row, the mute bit without a refusal, and the session's context candidates.
CREATE FUNCTION pg_temp.reach(principal text, sid text) RETURNS boolean[] LANGUAGE plpgsql AS $$
DECLARE mute boolean := true;
BEGIN
  PERFORM pg_temp.act(principal);
  BEGIN
    PERFORM clockgrove.actor_muted('tenant-a', 'world-a', 'timeline-a', 'actor-a', '');
  EXCEPTION WHEN insufficient_privilege THEN mute := false;
  END;
  RETURN ARRAY[clockgrove.runtime_actor_memory_reader('tenant-a', 'world-a', 'timeline-a', 'actor-a'),
    EXISTS (SELECT 1 FROM clockgrove.actor_documents WHERE (world_id, timeline_id, actor_id) = ('world-a', 'timeline-a', 'actor-a')),
    EXISTS (SELECT 1 FROM clockgrove.cognitive_search WHERE (world_id, timeline_id, actor_id) = ('world-a', 'timeline-a', 'actor-a')),
    mute, EXISTS (SELECT 1 FROM clockgrove.actor_context_candidates('tenant-a', sid))];
END $$;
CREATE FUNCTION pg_temp.events(timeline text, actor text) RETURNS bigint LANGUAGE sql AS $$
  SELECT count(*) FROM clockgrove.cognitive_events WHERE tenant_id = 'tenant-a' AND timeline_id = timeline AND actor_id = actor;
$$;
CREATE FUNCTION pg_temp.append(actor text, sequence bigint) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO clockgrove.cognitive_events
    SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(source) || jsonb_build_object(
      'event_id', 'sc-write-' || sequence, 'actor_id', actor,
      'payload', jsonb_set(source.payload, '{provenance,ownerActorId}', to_jsonb(actor)),
      'actor_sequence', sequence, 'principal_id', current_setting('app.principal_id'), 'command_id', 'sc-write',
      'authority_decision_id', 'authority:sc-write'))).*
      FROM pg_temp.sc_source AS source;
  RETURN true;
EXCEPTION WHEN insufficient_privilege THEN RETURN false;
END $$;
CREATE TEMP TABLE sc_source AS SELECT * FROM clockgrove.cognitive_events WHERE event_id = 'sc-timeline-a-actor-b2';
GRANT SELECT ON pg_temp.sc_source TO clockgrove_runtime;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO clockgrove_runtime;
SET LOCAL ROLE clockgrove_runtime;

-- Placement through a fork: the branch-born actor in the shelter only the parent places in space-a
-- is in space-a on branch-a, for a branch-a member of space-a who is not world-wide.
SELECT pg_temp.act('principal-shelter');
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM clockgrove.runtime_private_timelines())
     OR pg_temp.events('branch-a', 'branch-born') <> 1 THEN PERFORM pg_temp.fail('placement'); END IF;
END $$;

-- F1: a space-a2 governor neither reads nor sets the mute of actor-a in space-a, nor learns its bit.
SELECT pg_temp.act('principal-sa2');
DO $$ BEGIN
  BEGIN
    PERFORM clockgrove.set_actor_mute('world-a', 'timeline-a', 'space-a2', 'actor-a', '', false);
    PERFORM pg_temp.fail('F1-set');
  EXCEPTION WHEN sqlstate 'P0002' THEN NULL; END;
  BEGIN
    PERFORM clockgrove.read_actor_mute('world-a', 'timeline-a', 'space-a2', 'actor-a', '');
    PERFORM pg_temp.fail('F1-read');
  EXCEPTION WHEN sqlstate 'P0002' THEN NULL; END;
  BEGIN
    PERFORM clockgrove.actor_muted('tenant-a', 'world-a', 'timeline-a', 'actor-a', '');
    PERFORM pg_temp.fail('F1-bit');
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
SELECT pg_temp.act('principal-sa');
DO $$ BEGIN
  IF clockgrove.read_actor_mute('world-a', 'timeline-a', 'space-a', 'actor-a', '') IS NULL THEN
    PERFORM pg_temp.fail('F1-own');
  END IF;
END $$;

-- F2: a branch-a member of space-a alone is not world-wide on a branch that has installed only
-- partition-a: timeline-a's space-a2 still counts.
SELECT pg_temp.act('principal-sb');
DO $$ BEGIN
  IF pg_temp.events('branch-a', 'actor-b2') <> 0 THEN PERFORM pg_temp.fail('F2'); END IF;
END $$;

-- F3: on branch-a actor-mv stands where the cut left it, in space-a; a membership revoked on branch-a
-- withdraws the reach timeline-a's membership gives there.
SELECT pg_temp.act('principal-sa2');
DO $$ BEGIN
  IF pg_temp.events('branch-a', 'actor-mv') <> 0 OR pg_temp.events('timeline-a', 'actor-b2') <> 1 THEN
    PERFORM pg_temp.fail('F3-cut');
  END IF;
END $$;
SELECT pg_temp.act('principal-sa');
DO $$ BEGIN
  IF pg_temp.events('branch-a', 'actor-mv') <> 1 THEN PERFORM pg_temp.fail('F3-cut-own'); END IF;
END $$;
SELECT pg_temp.act('principal-rv');
DO $$ BEGIN
  IF pg_temp.events('branch-a', 'actor-a') <> 0 OR pg_temp.events('timeline-a', 'actor-a') = 0 THEN
    PERFORM pg_temp.fail('F3-revoked');
  END IF;
END $$;

-- F4: partition-keyed private rows of partition-a are space-a's.
SELECT pg_temp.act('principal-sa2');
DO $$ BEGIN
  IF (SELECT count(*) FROM clockgrove.partition_cognition WHERE partition_id = 'partition-a') <> 0
     OR (SELECT count(*) FROM clockgrove.snapshot_cognition WHERE snapshot_id = 'snapshot-a') <> 0
     OR (SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE partition_id = 'partition-a') <> 0
     OR (SELECT count(*) FROM clockgrove.decision_utility_inputs WHERE partition_id = 'partition-a') <> 0 THEN
    PERFORM pg_temp.fail('F4');
  END IF;
END $$;
SELECT pg_temp.act('principal-sa');
DO $$ BEGIN
  IF (SELECT count(*) FROM clockgrove.partition_cognition WHERE partition_id = 'partition-a') = 0
     OR (SELECT count(*) FROM clockgrove.snapshot_cognition WHERE snapshot_id = 'snapshot-a') = 0
     OR (SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE partition_id = 'partition-a') = 0
     OR (SELECT count(*) FROM clockgrove.decision_utility_inputs WHERE partition_id = 'partition-a') = 0 THEN
    PERFORM pg_temp.fail('F4-own');
  END IF;
END $$;

-- F5: no append to a hidden actor's stream. The guards that run before row security are off, so
-- only the policy decides.
RESET ROLE;
SET LOCAL session_replication_role = replica;
SET LOCAL ROLE clockgrove_runtime;
SELECT pg_temp.act('principal-sa2');
DO $$ BEGIN
  IF pg_temp.append('actor-a', 1000000) THEN PERFORM pg_temp.fail('F5'); END IF;
END $$;
SELECT pg_temp.act('principal-sa');
DO $$ BEGIN
  IF NOT pg_temp.append('actor-a', 1000001) THEN PERFORM pg_temp.fail('F5-own'); END IF;
END $$;
RESET ROLE;
SET LOCAL session_replication_role = origin;
SET LOCAL ROLE clockgrove_runtime;

-- F6: the owner step reads its own timeline and the timelines it was forked from, not its branches.
SELECT pg_temp.act('principal-sa2', 'world-a', 'timeline-a');
DO $$ BEGIN
  IF pg_temp.events('branch-a', 'actor-a') <> 0 OR pg_temp.events('timeline-a', 'actor-a') = 0 THEN
    PERFORM pg_temp.fail('F6');
  END IF;
END $$;
SELECT pg_temp.act('principal-sa2', 'world-a', 'branch-a');
DO $$ BEGIN
  IF pg_temp.events('branch-a', 'actor-a') <> 1 OR pg_temp.events('timeline-a', 'actor-a') = 0 THEN
    PERFORM pg_temp.fail('F6-own');
  END IF;
END $$;

-- F7: an activation policy in space-a2 reads no perception of actor-a, which stands in space-a.
SELECT pg_temp.act('principal-sa2');
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM clockgrove.activation_perceptions('tenant-a', 'world-a', 'timeline-a', 'actor-a', 0, 8)) THEN
    PERFORM pg_temp.fail('F7');
  END IF;
END $$;
RESET ROLE;
SET LOCAL session_replication_role = replica;
UPDATE clockgrove.actor_activation_policies SET space_id = 'space-a', principal_id = 'principal-sa'
 WHERE tenant_id = 'tenant-a' AND actor_id = 'actor-a' AND timeline_id = 'timeline-a';
SET LOCAL session_replication_role = origin;
SET LOCAL ROLE clockgrove_runtime;
SELECT pg_temp.act('principal-sa');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM clockgrove.activation_perceptions('tenant-a', 'world-a', 'timeline-a', 'actor-a', 0, 8)) THEN
    PERFORM pg_temp.fail('F7-own');
  END IF;
END $$;

-- F8: the lookups that read past row security name no revision or episode of an actor whose events the
-- caller may not read.
CREATE FUNCTION pg_temp.named() RETURNS text[] LANGUAGE sql AS $$
  SELECT ARRAY[clockgrove.actor_relationship_revision_at('tenant-a', 'world-a', 'timeline-a', 'actor-a',
      'relationship:' || repeat('a', 64), 900000),
    (SELECT id FROM clockgrove.actor_episodes_of('tenant-a', 'world-a', 'timeline-a', 'actor-a', 'sc-source') AS id)];
$$;
SELECT pg_temp.act('principal-sa2');
DO $$ BEGIN
  IF pg_temp.named() <> ARRAY[NULL, NULL]::text[] THEN PERFORM pg_temp.fail('F8'); END IF;
END $$;
SELECT pg_temp.act('principal-sa');
DO $$ BEGIN
  IF pg_temp.named() <> ARRAY['relationship-revision:' || repeat('a', 64), 'sc-episode-a'] THEN
    PERFORM pg_temp.fail('F8-own');
  END IF;
END $$;

-- N1: a space-a member 20 forks down is not world-wide: its ancestry walk never reaches the root.
SELECT pg_temp.act('principal-deep');
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM clockgrove.runtime_private_timelines()) OR pg_temp.events('sc-c20', 'actor-b2') <> 0 THEN
    PERFORM pg_temp.fail('N1');
  END IF;
END $$;

-- N2: a govern grant in space-a does not reach actor-b2, which stands in space-a2.
SELECT pg_temp.act('principal-gov');
DO $$ BEGIN
  BEGIN
    PERFORM clockgrove.set_actor_mute('world-a', 'timeline-a', 'space-a', 'actor-b2', '', true);
    PERFORM pg_temp.fail('N2-set');
  EXCEPTION WHEN sqlstate 'P0002' THEN NULL; END;
  BEGIN
    PERFORM clockgrove.read_actor_mute('world-a', 'timeline-a', 'space-a', 'actor-b2', '');
    PERFORM pg_temp.fail('N2-read');
  EXCEPTION WHEN sqlstate 'P0002' THEN NULL; END;
  IF clockgrove.read_actor_mute('world-a', 'timeline-a', 'space-a', 'actor-a', '') IS NULL THEN
    PERFORM pg_temp.fail('N2-own');
  END IF;
END $$;

-- N3, N3b: a session addresses an actor the timeline places in its own space, opened by a caller who
-- may act there. actor-b2 stands in space-a2 and actor-un nowhere; principal-sa belongs to space-a
-- only, principal-wide to both spaces, principal-nm to none; world-sc-other is another world. On
-- branch-a, principal-rv's membership is revoked, principal-ph is a physical member and principal-sa
-- is not; the empty principal has a tenant and no principal.
SELECT pg_temp.fail(t.finding) FROM (VALUES
    ('N3', 'principal-sa', 'sc-session-sa-b2', 'timeline-a', 'partition-a', 'space-a', 'actor-b2', false),
    ('N3-unplaced', 'principal-sa', 'sc-session-sa-un', 'timeline-a', 'partition-a', 'space-a', 'actor-un', false),
    ('N3-wide', 'principal-wide', 'sc-session-wide-un', 'timeline-a', 'partition-a', 'space-a', 'actor-un', true),
    ('N3-other-system', 'system:world:world-sc-other', 'sc-session-other-system-un', 'timeline-a', 'partition-a', 'space-a', 'actor-un', false),
    ('N3-system', 'system:world:world-a', 'sc-session-system-un', 'timeline-a', 'partition-a', 'space-a', 'actor-un', true),
    ('N3b-space', 'principal-sa', 'sc-session-sa-a2', 'timeline-a', 'partition-a2', 'space-a2', 'actor-b2', false),
    ('N3b-own', 'principal-sa', 'sc-session-sa-own', 'timeline-a', 'partition-a', 'space-a', 'actor-a', true),
    ('N3b-none', 'principal-nm', 'sc-session-nm', 'timeline-a', 'partition-a', 'space-a', 'actor-a', false),
    ('N3b-revoked', 'principal-rv', 'sc-session-rv', 'branch-a', 'partition-a', 'space-a', 'actor-a', false),
    ('N3b-physical', 'principal-ph', 'sc-session-ph', 'branch-a', 'partition-a', 'space-a', 'actor-a', true),
    ('N3b-unrecorded', 'principal-sa', 'sc-session-sa-branch', 'branch-a', 'partition-a', 'space-a', 'actor-a', false),
    ('N3b-no-principal', '', 'sc-session-no-principal', 'timeline-a', 'partition-a', 'space-a', 'actor-a', false),
    ('M1-session', 'principal-a2', 'sc-session-a2', 'timeline-a', 'partition-a', 'space-a', 'actor-a', true))
  AS t (finding, principal, sid, tl, part, space, actor, admitted)
 WHERE pg_temp.opens(t.principal, t.sid, t.tl, t.part, t.space, t.actor) IS DISTINCT FROM t.admitted;

-- M1: reach through a surviving session ends with the caller's membership of its space. principal-sa's
-- membership of space-a ends; principal-a2, a space-a member without the private class, keeps it.
RESET ROLE;
SET LOCAL session_replication_role = replica;
UPDATE clockgrove.world_memberships SET revoked_at = statement_timestamp() WHERE principal_id = 'principal-sa';
SET LOCAL session_replication_role = origin;
SET LOCAL ROLE clockgrove_runtime;
SELECT pg_temp.fail(t.finding) FROM (VALUES ('M1', 'principal-sa', 'sc-session-sa-own', false),
    ('M1-member', 'principal-a2', 'sc-session-a2', true)) AS t (finding, principal, sid, reach)
 WHERE pg_temp.reach(t.principal, t.sid) IS DISTINCT FROM array_fill(t.reach, ARRAY[5]);
-- M1-unavailable (issue 1294): the turn's retrieval tells principal-sa, now without any membership,
-- that it is unavailable rather than answering "no matches"; principal-a2 still reads.
SELECT pg_temp.fail(t.finding) FROM (VALUES ('M1-unavailable', 'principal-sa', 'sc-session-sa-own', 'unavailable'),
    ('M1-readable', 'principal-a2', 'sc-session-a2', 'readable')) AS t (finding, principal, sid, access)
 WHERE (SELECT clockgrove.actor_memory_access('tenant-a', t.sid) FROM pg_temp.act(t.principal))
   IS DISTINCT FROM t.access;

DO $$ BEGIN
  IF coalesce(current_setting('space.failed', true), '') <> '' THEN
    RAISE EXCEPTION 'space confinement attacks got through:%', current_setting('space.failed');
  END IF;
END $$;
SELECT 'space_placement_ok';
ROLLBACK;
