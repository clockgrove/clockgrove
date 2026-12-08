INSERT INTO clockgrove.tenants (tenant_id, display_name)
VALUES ('tenant-a', 'Tenant A'), ('tenant-b', 'Tenant B');

INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
VALUES ('tenant-a', 'principal-a'), ('tenant-b', 'principal-b');

INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
VALUES ('tenant-a', 'world-a', 'ready'), ('tenant-b', 'world-b', 'ready');

INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
VALUES
  ('tenant-a', 'world-a', 'timeline-a'),
  ('tenant-b', 'world-b', 'timeline-b');

INSERT INTO clockgrove.preview_installation_denials (
  tenant_id, world_id, timeline_id, space_id, principal_id, installation_digest
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', decode(repeat('a1', 32), 'hex')),
  ('tenant-b', 'world-b', 'timeline-b', 'space-b', 'principal-b', decode(repeat('b1', 32), 'hex'));

INSERT INTO clockgrove.timeline_partitions (
  tenant_id, world_id, timeline_id, partition_id, space_id, head_sequence
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 2),
  ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 1);

INSERT INTO clockgrove.streams (
  tenant_id, world_id, timeline_id, partition_id, space_id, stream_id, current_sequence
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'stream-a', 2),
  ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 'stream-b', 1);

-- Attributed receipts: pending, then their allow decisions, then committed.
INSERT INTO clockgrove.command_receipts (
  tenant_id, command_id, request_hash, command_bytes, target_address, status, provenance,
  attribution, action_id, correlation_id, expected
) VALUES
  ('tenant-a', 'command-a', 'hash-a', convert_to('command-a', 'UTF8'), '{"worldId":"world-a"}', 'pending',
   'attributed', '{"effectiveActorId":"world-a","causalRootActionId":"action-a"}', 'action-a',
   'correlation-a', '{}'),
  ('tenant-b', 'command-b', 'hash-b', convert_to('command-b', 'UTF8'), '{"worldId":"world-b"}', 'pending',
   'attributed', '{"effectiveActorId":"world-b","causalRootActionId":"action-b"}', 'action-b',
   'correlation-b', '{}');

INSERT INTO clockgrove.authority_decisions (
  tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id,
  attribution, inputs
) VALUES
  ('tenant-a', 'authority:command-a', 'command-a', 'allow', 'world-a', 'timeline-a', 'action-a',
   '{"effectiveActorId":"world-a","causalRootActionId":"action-a"}',
   '{"principalId":"principal-a","roles":[],"grants":[],"privacyCeiling":{"version":1,"allowedCategories":["private_cognition"]}}'),
  ('tenant-b', 'authority:command-b', 'command-b', 'allow', 'world-b', 'timeline-b', 'action-b',
   '{"effectiveActorId":"world-b","causalRootActionId":"action-b"}',
   '{"principalId":"principal-b","roles":[],"grants":[],"privacyCeiling":{"version":1,"allowedCategories":[]}}');

UPDATE clockgrove.command_receipts
   SET status = 'committed', authority_decision_id = 'authority:' || command_id,
       committed_at = statement_timestamp(),
       canonical_event_ids = CASE command_id
         WHEN 'command-a' THEN ARRAY['event-a-public', 'event-a-private']
         ELSE ARRAY['event-b-public']
       END
 WHERE command_id IN ('command-a', 'command-b');

INSERT INTO clockgrove.events (
  event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
  stream_sequence, partition_sequence, event_type, schema_version, simulation_time,
  command_id, correlation_id, principal_id, privacy_class, payload_hash, attribution,
  policy_versions, payload, event_bytes
) VALUES
  ('event-a-public', 'tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a',
   'stream-a', 1, 1, 'PublicFixture', 2, 0, 'command-a', 'correlation-a', 'principal-a',
   'public_scene', 'hash-event-a-public', '{}', '{}', '{}', convert_to('{"schemaVersion":2}', 'UTF8')),
  ('event-a-private', 'tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a',
   'stream-a', 2, 2, 'PrivateFixture', 2, 1, 'command-a', 'correlation-a', 'principal-a',
   'conversation', 'hash-event-a-private', '{}', '{}', '{}', convert_to('{"schemaVersion":2}', 'UTF8')),
  ('event-b-public', 'tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b',
   'stream-b', 1, 1, 'PublicFixture', 2, 0, 'command-b', 'correlation-b', 'principal-b',
   'public_scene', 'hash-event-b-public', '{}', '{}', '{}', convert_to('{"schemaVersion":2}', 'UTF8'));

-- Contract-valid cognitive events (docs/protocols/cognitive-events.md), each attributed to its
-- tenant's seeded command and authority decision.
-- Some tests apply this seed to an older schema (before 0088), so the rows are added only when
-- the table exists.
DO $$
BEGIN
  IF to_regclass('clockgrove.cognitive_events') IS NOT NULL THEN
    INSERT INTO clockgrove.cognitive_events (
      tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
      schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id, command_id,
      authority_decision_id
    )
    SELECT tenant, world, timeline, 'actor-' || suffix, sequence, 'cognitive-' || suffix || '-' || sequence,
           'PerceptionRecorded', 2,
           sequence, 'private_cognition',
           jsonb_build_object('perceptionId', 'perception-' || suffix || '-' || sequence,
             'sourceEventId', 'event-' || suffix || '-public', 'sourceEventType', 'PublicFixture',
             'sourceRevision', 1, 'reasonCode', 'in-view', 'detailLevel', 'full', 'modality', 'sight',
             'resolverVersion', 'clockgrove-audience-resolver@3',
             'perceived', jsonb_build_object('simulationTime', sequence, 'spaceId', 'space-' || suffix,
               'regionIds', jsonb_build_array()),
             'provenance', jsonb_build_object(
               'ownerActorId', 'actor-' || suffix,
               'sources', jsonb_build_array(jsonb_build_object(
                 'kind', 'event', 'id', 'event-' || suffix || '-public', 'revision', 1)),
               'acquisition', 'direct-perception', 'epistemic', 'direct', 'policyVersion', 'p1',
               'modelVersion', 'none')),
           'hash-cognitive-' || suffix || '-' || sequence, 'principal-' || suffix, 'command-' || suffix,
           'authority:command-' || suffix
      FROM (VALUES ('tenant-a', 'world-a', 'timeline-a', 'a', 1), ('tenant-a', 'world-a', 'timeline-a', 'a', 2),
                   ('tenant-b', 'world-b', 'timeline-b', 'b', 1)) AS fixture (tenant, world, timeline, suffix, sequence);
  END IF;
END;
$$;

-- One contract-valid belief revision per tenant, by its world's system principal, and the actor's
-- current belief it leaves (0095), after the tenant's perceptions on the actor's stream.
DO $$
BEGIN
  IF to_regclass('clockgrove.actor_beliefs') IS NOT NULL THEN
    WITH fixture AS (
      SELECT tenant, world, timeline, suffix, sequence,
             jsonb_build_object('beliefId', 'belief:' || repeat(suffix, 64),
               'proposition', jsonb_build_object('subject', 'dish-' || suffix, 'relation', 'relieves-hunger',
                 'object', 'actor-' || suffix),
               'confidence', 7500, 'status', 'active', 'revision', 1, 'previousRevisionId', null,
               'episodeId', 'episode-' || suffix, 'evidence', 'supports', 'simulationTime', 3,
               'provenance', jsonb_build_object(
                 'ownerActorId', 'actor-' || suffix,
                 'sources', jsonb_build_array(jsonb_build_object(
                   'kind', 'perception', 'id', 'perception-' || suffix || '-1', 'revision', 1)),
                 'acquisition', 'direct-perception', 'epistemic', 'direct', 'policyVersion', 'p1',
                 'modelVersion', 'none')) AS payload
        FROM (VALUES ('tenant-a', 'world-a', 'timeline-a', 'a', 3), ('tenant-b', 'world-b', 'timeline-b', 'b', 2))
          AS seeded (tenant, world, timeline, suffix, sequence)
    ), revisions AS (
      INSERT INTO clockgrove.cognitive_events (
        tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
        schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id, command_id,
        authority_decision_id
      )
      SELECT tenant, world, timeline, 'actor-' || suffix, sequence, 'belief-revision:' || repeat(suffix, 64),
             'BeliefRevised', 2, 3, 'private_cognition', payload, 'hash-belief-revision-' || suffix,
             'system:world:' || world, 'command-' || suffix, 'authority:command-' || suffix
        FROM fixture
      RETURNING tenant_id, world_id, timeline_id, actor_id, event_id, payload, principal_id
    )
    INSERT INTO clockgrove.actor_beliefs (
      tenant_id, world_id, timeline_id, actor_id, belief_id, revision, revision_event_id, confidence,
      status, payload, principal_id
    )
    SELECT tenant_id, world_id, timeline_id, actor_id, payload ->> 'beliefId', 1, event_id, 7500, 'active',
           payload, principal_id
      FROM revisions;
  END IF;
END;
$$;

-- One requested consolidation job per tenant, opened by its world's system principal (issue 551).
DO $$
BEGIN
  IF to_regclass('clockgrove.consolidation_jobs') IS NOT NULL THEN
    INSERT INTO clockgrove.consolidation_jobs (
      tenant_id, world_id, timeline_id, space_id, actor_id, consolidation_id, slot, simulation_time,
      policy_version, state, reserved_microusd, principal_id
    ) VALUES
      ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'actor-a', 'consolidation:' || repeat('a', 64), 0, 3,
       'consolidation@1', 'requested', 1000, 'system:world:world-a'),
      ('tenant-b', 'world-b', 'timeline-b', 'space-b', 'actor-b', 'consolidation:' || repeat('b', 64), 0, 2,
       'consolidation@1', 'requested', 1000, 'system:world:world-b');
  END IF;
END;
$$;

-- One suppressed rule firing per seeded tenant (issue 526), recorded by its world's system principal
-- after the tenant's seeded command committed.
DO $$
BEGIN
  IF to_regclass('clockgrove.rule_firings') IS NOT NULL THEN
    INSERT INTO clockgrove.rule_firings (
      tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
      trigger_command_id, simulation_time, depth, trigger, evidence, disposition, reason,
      principal_id, settled_at
    )
    SELECT tenant, 'world-' || suffix, 'timeline-' || suffix, 'partition-' || suffix,
           'rule-firing:seed-' || suffix, 'rule-seed', 1, 'command-' || suffix, 0, 0,
           '{"eventType":"PublicFixture"}',
           jsonb_build_object('firingKey', 'rule-seed@1/0/0', 'outcome', 'depth-exceeded',
             'eventIds', jsonb_build_array('event-' || suffix || '-public'), 'ordinal', 0, 'evaluation',
             '{"bindings":null,"condition":null,"budget":{"maxDepth":1,"maxFanout":1,"cooldownMs":"0","lastFiredAt":null,"candidateIntents":null}}'::text),
           'suppressed', 'depth-limit', 'system:world:world-' || suffix, statement_timestamp()
      FROM (VALUES ('tenant-a', 'a'), ('tenant-b', 'b')) AS seeded (tenant, suffix);
  END IF;
END;
$$;

-- One contract-valid relationship revision per tenant, by its world's system principal, and the
-- actor's current relationship it leaves (issue 542), after the tenant's belief revision.
DO $$
BEGIN
  IF to_regclass('clockgrove.actor_relationships') IS NOT NULL THEN
    WITH fixture AS (
      SELECT tenant, world, timeline, suffix, sequence,
             jsonb_build_object('relationshipId', 'relationship:' || repeat(suffix, 64),
               'fromActorId', 'actor-' || suffix, 'toActorId', 'actor-' || suffix || '-friend',
               'type', 'trust', 'magnitude', 2500, 'revision', 1, 'previousRevisionId', null,
               'cause', 'evidence',
               'evidence', jsonb_build_object('kind', 'presence', 'perceptionId', 'perception-' || suffix || '-1',
                 'sourceEventId', 'event-' || suffix || '-public'),
               'reinforcedAt', 4, 'simulationTime', 4,
               'provenance', jsonb_build_object(
                 'ownerActorId', 'actor-' || suffix,
                 'sources', jsonb_build_array(
                   jsonb_build_object('kind', 'perception', 'id', 'perception-' || suffix || '-1', 'revision', 1),
                   jsonb_build_object('kind', 'event', 'id', 'event-' || suffix || '-public', 'revision', 1)),
                 'acquisition', 'direct-perception', 'epistemic', 'direct', 'policyVersion', 'p1',
                 'modelVersion', 'none')) AS payload
        FROM (VALUES ('tenant-a', 'world-a', 'timeline-a', 'a', 4), ('tenant-b', 'world-b', 'timeline-b', 'b', 3))
          AS seeded (tenant, world, timeline, suffix, sequence)
    ), revisions AS (
      INSERT INTO clockgrove.cognitive_events (
        tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
        schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id, command_id,
        authority_decision_id
      )
      SELECT tenant, world, timeline, 'actor-' || suffix, sequence, 'relationship-revision:' || repeat(suffix, 64),
             'RelationshipRevised', 1, 4, 'private_cognition', payload, 'hash-relationship-revision-' || suffix,
             'system:world:' || world, 'command-' || suffix, 'authority:command-' || suffix
        FROM fixture
      RETURNING tenant_id, world_id, timeline_id, actor_id, event_id, payload, principal_id
    )
    INSERT INTO clockgrove.actor_relationships (
      tenant_id, world_id, timeline_id, actor_id, relationship_id, to_actor_id, relationship_type, revision,
      revision_event_id, magnitude, payload, principal_id
    )
    SELECT tenant_id, world_id, timeline_id, actor_id, payload ->> 'relationshipId', payload ->> 'toActorId',
           payload ->> 'type', 1, event_id, 2500, payload, principal_id
      FROM revisions;
  END IF;
END;
$$;

-- The rule pass cursor of each seeded partition (issue 526), moved by its world's system principal.
DO $$
BEGIN
  IF to_regclass('clockgrove.rule_pass_cursors') IS NOT NULL THEN
    INSERT INTO clockgrove.rule_pass_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 2),
           ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 1);
  END IF;
END;
$$;

-- The world graph of tenant-a (0097), as its world's system principal projects it from the seeded
-- public event: an object node located in its space node, with the edge's source evidence.
DO $$
BEGIN
  IF to_regclass('clockgrove.graph_nodes') IS NOT NULL THEN
    INSERT INTO clockgrove.graph_nodes (
      tenant_id, world_id, timeline_id, node_id, node_kind, first_event_id, access_class, principal_id
    ) VALUES
      ('tenant-a', 'world-a', 'timeline-a', 'object-a', 'object', 'event-a-public', 'public_scene',
       'system:world:world-a'),
      ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'space', 'event-a-public', 'public_scene',
       'system:world:world-a');
    INSERT INTO clockgrove.graph_edges (
      tenant_id, world_id, timeline_id, edge_id, edge_type, from_node, to_node, source_event_id,
      valid_from, recorded_from, access_class, principal_id
    )
    SELECT tenant_id, world_id, timeline_id, 'edge-a', 'located-in', 'object-a', 'space-a', event_id,
           simulation_time, recorded_at, privacy_class, 'system:world:world-a'
      FROM clockgrove.events
     WHERE tenant_id = 'tenant-a' AND event_id = 'event-a-public';
    INSERT INTO clockgrove.graph_evidence (
      tenant_id, world_id, timeline_id, edge_id, event_id, role, access_class, principal_id
    ) VALUES
      ('tenant-a', 'world-a', 'timeline-a', 'edge-a', 'event-a-public', 'source', 'public_scene',
       'system:world:world-a');
  END IF;
END;
$$;

-- The search projection row of each seeded belief revision (0098), rendered as its backfill does.
DO $$
BEGIN
  IF to_regclass('clockgrove.cognitive_search') IS NOT NULL THEN
    INSERT INTO clockgrove.cognitive_search (
      tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind, source_id,
      revision, epistemic, content, byte_length, source_hash, principal_id)
    SELECT tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind, source_id,
           revision, epistemic, content, byte_length, source_hash, principal_id
      FROM clockgrove.cognitive_search_journal;
  END IF;
END;
$$;

-- Authority storage the runtime role has no privilege on. The attack suite proves it can neither
-- read nor write these rows.
INSERT INTO clockgrove_management.principals (principal_id)
VALUES ('principal-a'), ('principal-b');

INSERT INTO clockgrove_management.identity_links (
  issuer, subject, external_identity_id, principal_id
) VALUES
  ('test', 'subject-a', 'identity-a', 'principal-a'),
  ('test', 'subject-b', 'identity-b', 'principal-b');

INSERT INTO clockgrove_management.workspace_memberships (
  tenant_id, principal_id, membership_id, roles, grants
) VALUES
  ('tenant-a', 'principal-a', 'workspace-membership-a', ARRAY['member'], ARRAY['read']),
  ('tenant-b', 'principal-b', 'workspace-membership-b', ARRAY['member'], ARRAY['read']);

INSERT INTO clockgrove.world_memberships (
  tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
  roles, grants, privacy_ceiling, committed_at
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'world-membership-a',
   'persona-a', ARRAY['member'], ARRAY['read'],
   '{"version":1,"allowedCategories":["public_scene"]}', statement_timestamp()),
  ('tenant-b', 'world-b', 'timeline-b', 'space-b', 'principal-b', 'world-membership-b',
   'persona-b', ARRAY['member'], ARRAY['read'],
   '{"version":1,"allowedCategories":["public_scene"]}', statement_timestamp());

-- World birth state for the seeded tenants: one installed pack, one provisioning case and one row
-- in every birth table. hostile-fixture.sql copies the tenant-a rows for each hostile tenant.
INSERT INTO clockgrove_birth.pack_artifacts (
  tenant_id, pack_id, pack_version, content_hash, engine_compatibility, resource_manifest_hash,
  asset_manifest_hash, migration_set_hash, build_tool_version
) VALUES
  ('tenant-a', 'pack', '1', repeat('a', 64), 'engine-1', repeat('a', 64), repeat('a', 64),
   repeat('a', 64), 'tool-1'),
  ('tenant-b', 'pack', '1', repeat('b', 64), 'engine-1', repeat('b', 64), repeat('b', 64),
   repeat('b', 64), 'tool-1');

INSERT INTO clockgrove_birth.pack_artifact_resources (
  tenant_id, pack_id, pack_version, resource_kind, resource_id, resource_version, path, sha256,
  content
) SELECT tenant_id, 'pack', '1', 'cognitiveSeeds', 'seed-1', 1, 'seeds/seed-1.json',
         encode(sha256(convert_to(tenant_id, 'UTF8')), 'hex'), convert_to(tenant_id, 'UTF8')
  FROM (VALUES ('tenant-a'), ('tenant-b')) AS seeded (tenant_id);

INSERT INTO clockgrove_birth.provisioning_cases (
  tenant_id, case_id, request_hash, pack_id, pack_version, content_hash, status, world_id
) VALUES
  ('tenant-a', 'case-1', repeat('a', 64), 'pack', '1', repeat('a', 64), 'seeding', 'world-a'),
  ('tenant-b', 'case-1', repeat('b', 64), 'pack', '1', repeat('b', 64), 'seeding', 'world-b');

INSERT INTO clockgrove_birth.pack_installations (
  tenant_id, installation_id, case_id, world_id, pack_id, pack_version, content_hash, status
) VALUES
  ('tenant-a', 'installation-1', 'case-1', 'world-a', 'pack', '1', repeat('a', 64), 'installed'),
  ('tenant-b', 'installation-1', 'case-1', 'world-b', 'pack', '1', repeat('b', 64), 'installed');

INSERT INTO clockgrove_birth.world_birth_states (
  tenant_id, world_id, timeline_id, birth_version, pack_id, pack_version, content_hash,
  state_schema_version, state_partition_id, scalars, clock_policy, simulation_epoch,
  seed_projection_hash
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 1, 'pack', '1', repeat('a', 64), 1, 'partition-a',
   '{}', '{}', 0, repeat('a', 64)),
  ('tenant-b', 'world-b', 'timeline-b', 1, 'pack', '1', repeat('b', 64), 1, 'partition-b',
   '{}', '{}', 0, repeat('b', 64));

INSERT INTO clockgrove_birth.birth_state_sections (
  tenant_id, world_id, timeline_id, birth_version, section, section_version, node
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 1, 'environment', 1, '{}'),
  ('tenant-b', 'world-b', 'timeline-b', 1, 'environment', 1, '{}');

INSERT INTO clockgrove_birth.birth_space_state (
  tenant_id, world_id, timeline_id, birth_version, partition_id, space_id, element_kind,
  element_key, ordinal, node
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 1, 'partition-a', 'space-a', 'frame', 'frame-a', 0, '{}'),
  ('tenant-b', 'world-b', 'timeline-b', 1, 'partition-b', 'space-b', 'frame', 'frame-b', 0, '{}');

INSERT INTO clockgrove_birth.birth_schedules (
  tenant_id, world_id, timeline_id, birth_version, ordinal, node
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 1, 0, '{}'),
  ('tenant-b', 'world-b', 'timeline-b', 1, 0, '{}');

INSERT INTO clockgrove_birth.birth_random_streams (
  tenant_id, world_id, timeline_id, birth_version, stream_name, algorithm, algorithm_version,
  draws, state_words
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 1, 'stream', 'algorithm', 1, 0, ARRAY['0']),
  ('tenant-b', 'world-b', 'timeline-b', 1, 'stream', 'algorithm', 1, 0, ARRAY['0']);

INSERT INTO clockgrove_birth.birth_cognitive_seed_refs (
  tenant_id, world_id, timeline_id, birth_version, ordinal, pack_id, pack_version, seed_id,
  seed_version, sha256
) SELECT tenant_id, world_id, timeline_id, 1, 0, 'pack', '1', 'seed-1', 1,
         encode(sha256(convert_to(tenant_id, 'UTF8')), 'hex')
  FROM (VALUES ('tenant-a', 'world-a', 'timeline-a'), ('tenant-b', 'world-b', 'timeline-b'))
    AS seeded (tenant_id, world_id, timeline_id);

-- The live partition state of each seeded world (one row per tenant). hostile-fixture.sql adds one
-- for each hostile tenant.
INSERT INTO clockgrove.partition_states (
  tenant_id, world_id, timeline_id, partition_id, space_id, revision, covered_head_sequence,
  simulation_time, document_version, document, document_hash, state_hash
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 2, 2, 0, 2, '[]',
   repeat('a', 64), repeat('a', 64)),
  ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 1, 1, 0, 2, '[]',
   repeat('b', 64), repeat('b', 64));

-- One pending schedule row per seeded partition state. hostile-fixture.sql adds one for each hostile
-- tenant.
INSERT INTO clockgrove.partition_schedules (
  tenant_id, world_id, timeline_id, partition_id, space_id, schedule_id, idempotency_key,
  owner_partition_id, due_at, priority, tie_break_key, kind, payload_version, catch_up_class, item,
  item_hash, status, scheduled_by_command_id
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'schedule-a', 'schedule-a:60000',
   'partition-a', 60000, 10, 'object-a', 'world.decision', 1, 'exact', '[]', repeat('a', 64),
   'pending', 'command-a'),
  ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 'schedule-b', 'schedule-b:60000',
   'partition-b', 60000, 10, 'object-b', 'world.decision', 1, 'exact', '[]', repeat('b', 64),
   'pending', 'command-b');

-- Artifacts in both tenants: public rows stored inline, and a private tenant-a row whose ciphertext
-- is spilled to its content-addressed key under the tenant's wrapped data key. The bytes are
-- arbitrary; only their hash, length and location must agree.
INSERT INTO clockgrove.artifact_data_keys (
  tenant_id, world_id, privacy_class, key_version, kek_id, wrapped_key
) VALUES
  ('tenant-a', 'world-a', 'operator_evidence', 1, 'kek-test', decode(repeat('a1', 61), 'hex')),
  ('tenant-b', 'world-b', 'operator_evidence', 1, 'kek-test', decode(repeat('b1', 61), 'hex'));

INSERT INTO clockgrove.artifact_references (
  tenant_id, world_id, timeline_id, partition_id, space_id, artifact_id, content_hash, media_type,
  inline_content, storage_key, byte_length, privacy_class, retention_class, encryption,
  data_key_version
) SELECT tenant_id, world_id, timeline_id, partition_id, space_id, artifact_id,
         'sha256:' || encode(sha256(bytes), 'hex'), media_type,
         CASE WHEN version IS NULL THEN bytes END,
         CASE WHEN version IS NOT NULL
           THEN 'durable/' || encode(convert_to(tenant_id, 'UTF8'), 'hex') || '/sha256/'
                || encode(sha256(bytes), 'hex') END,
         octet_length(bytes), privacy_class, 'durable', encryption, version
  FROM (VALUES
    ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'artifact-a-public',
     convert_to('{}', 'UTF8'), 'application/json', 'public_scene', 'none', NULL::integer),
    ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'artifact-a-private',
     decode(repeat('a2', 64), 'hex'), 'application/json', 'operator_evidence', 'aes-256-gcm-v1', 1),
    ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 'artifact-b-public',
     convert_to('{}', 'UTF8'), 'application/json', 'public_scene', 'none', NULL)
  ) AS seeded (tenant_id, world_id, timeline_id, partition_id, space_id, artifact_id, bytes,
               media_type, privacy_class, encryption, version);

INSERT INTO clockgrove.snapshots (
  tenant_id, world_id, timeline_id, partition_id, space_id, snapshot_id, stream_id,
  covered_sequence, covered_partition_sequence, state_hash, artifact_id, privacy_class, compatibility
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'snapshot-a', 'stream-a',
   2, 2, repeat('a', 64), 'artifact-a-public', 'public_scene', '{"codec":1}'),
  ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 'snapshot-b', 'stream-b',
   1, 1, repeat('b', 64), 'artifact-b-public', 'public_scene', '{"codec":1}');

-- The perception cursor of each seeded partition (0091).
DO $$
BEGIN
  IF to_regclass('clockgrove.perception_cursors') IS NOT NULL THEN
    INSERT INTO clockgrove.perception_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 2),
           ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 1);
  END IF;
END;
$$;

-- Private cognition records of each seeded partition and snapshot. Some tests apply this seed to an
-- older schema (before 0089), so the rows are added only when the tables exist, and a partition record
-- names its writer only from 0094 on.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute
              WHERE attrelid = to_regclass('clockgrove.partition_cognition')
                AND attname = 'authority_decision_id' AND NOT attisdropped) THEN
    EXECUTE $insert$
      INSERT INTO clockgrove.partition_cognition (
        tenant_id, timeline_id, partition_id, privacy_class, document_version, document, cognition_hash,
        principal_id, command_id, authority_decision_id
      ) VALUES
        ('tenant-a', 'timeline-a', 'partition-a', 'private_cognition', 1, '[]', repeat('a', 64),
         'principal-a', 'command-a', 'authority:command-a'),
        ('tenant-b', 'timeline-b', 'partition-b', 'private_cognition', 1, '[]', repeat('b', 64),
         'principal-b', 'command-b', 'authority:command-b')
    $insert$;
  ELSIF to_regclass('clockgrove.partition_cognition') IS NOT NULL THEN
    INSERT INTO clockgrove.partition_cognition (
      tenant_id, timeline_id, partition_id, privacy_class, document_version, document, cognition_hash
    ) VALUES
      ('tenant-a', 'timeline-a', 'partition-a', 'private_cognition', 1, '[]', repeat('a', 64)),
      ('tenant-b', 'timeline-b', 'partition-b', 'private_cognition', 1, '[]', repeat('b', 64));
  END IF;
  IF to_regclass('clockgrove.snapshot_cognition') IS NOT NULL THEN
    INSERT INTO clockgrove.snapshot_cognition (
      tenant_id, snapshot_id, privacy_class, document_version, document, cognition_hash
    ) VALUES
      ('tenant-a', 'snapshot-a', 'private_cognition', 1, '[]', repeat('a', 64)),
      ('tenant-b', 'snapshot-b', 'private_cognition', 1, '[]', repeat('b', 64));
  END IF;
  IF to_regclass('clockgrove.decision_cognition_reads') IS NOT NULL THEN
    INSERT INTO clockgrove.decision_cognition_reads (
      tenant_id, timeline_id, partition_id, command_id, draft_index, object_id, simulation_time,
      privacy_class, document_version, document, reads_hash, principal_id, authority_decision_id
    ) VALUES
      ('tenant-a', 'timeline-a', 'partition-a', 'command-a', 0, 'actor', 0, 'private_cognition', 1,
       '[]', repeat('a', 64), 'principal-a', 'authority:command-a'),
      ('tenant-b', 'timeline-b', 'partition-b', 'command-b', 0, 'actor', 0, 'private_cognition', 1,
       '[]', repeat('b', 64), 'principal-b', 'authority:command-b');
  END IF;
END;
$$;

-- Admission receipts participate in every generic forced-RLS attack.
INSERT INTO clockgrove.clock_admissions
  (tenant_id, timeline_id, partition_id, activation_id, policy_version, horizon, admitted)
VALUES ('tenant-a', 'timeline-a', 'partition-a', 'activation-fixture', 1, 100, 100),
       ('tenant-b', 'timeline-b', 'partition-b', 'activation-fixture', 1, 100, 100);

-- Inspector audit rows in both tenants, so the no-privilege probes run against real rows.
INSERT INTO clockgrove.inspector_accesses
  (tenant_id, principal_id, world_id, timeline_id, space_id, command_id, decision, reason_code)
VALUES ('tenant-a', 'principal-a', 'world-a', 'timeline-a', 'space-a', 'command-a', 'allow', 'served'),
       ('tenant-b', 'principal-b', 'world-b', 'timeline-b', 'space-b', 'command-b', 'deny',
        'runtime-grant-missing');

-- Operator action audit rows in both tenants, for the same no-privilege probes.
INSERT INTO clockgrove.runtime_operator_actions (tenant_id, principal_id, world_id, timeline_id,
  space_id, action, message_id, decision, reason_code)
VALUES ('tenant-a', 'principal-a', 'world-a', 'timeline-a', 'space-a', 'repair-publication',
        'message-a', 'allow', 'repaired'),
       ('tenant-b', 'principal-b', 'world-b', 'timeline-b', 'space-b', 'replay-message',
        'message-b', 'deny', 'runtime-grant-missing');

-- Activation attacks require a live command-authorized fixture participant.
UPDATE clockgrove.world_memberships
   SET grants = array_append(grants, 'runtime:world-command'),
       privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'
 WHERE tenant_id = 'tenant-a' AND principal_id = 'principal-a';

-- Delivery attacks exercise the existing observer-authorized private conversation surface.
UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')
 WHERE tenant_id='tenant-a' AND principal_id='principal-a';

-- A branch forked from tenant-a's live timeline (0096): the fork's receipt, its allowing world-author
-- decision, the branch row and its manifest, in one transaction. Skipped before 0096.
DO $$
BEGIN
  IF to_regclass('clockgrove.fork_manifests') IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes,
    target_address, status, provenance, attribution, action_id, correlation_id, expected)
  VALUES ('tenant-a', 'trusted:fork:fork-a', 'hash-fork-a', convert_to('fork-a', 'UTF8'),
    '{"worldId":"world-a"}', 'pending', 'attributed',
    '{"effectiveActorId":"world-a","causalRootActionId":"action-fork-a"}', 'action-fork-a',
    'correlation-fork-a', '{}');
  INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome,
    world_id, timeline_id, action_id, attribution, inputs)
  VALUES ('tenant-a', 'authority:fork-a', 'trusted:fork:fork-a', 'allow', 'world-a', 'timeline-a',
    'action-fork-a', '{"effectiveActorId":"world-a","causalRootActionId":"action-fork-a"}',
    '{"principalId":"principal-a","roles":[],"grants":["runtime:world-author"],"privacyCeiling":{"version":1,"allowedCategories":[]}}');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, parent_timeline_id)
  VALUES ('tenant-a', 'world-a', 'branch-a', 'branch', 'timeline-a');
  INSERT INTO clockgrove.fork_manifests (tenant_id, world_id, parent_timeline_id, branch_timeline_id,
    fork_request_id, command_id, schema_version, manifest, manifest_hash, barrier_pause_ms,
    barrier_snapshot, principal_id, authority_decision_id)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'branch-a', 'fork-a', 'trusted:fork:fork-a', 1, '{}',
    repeat('f', 64), 0, pg_current_snapshot(), 'principal-a', 'authority:fork-a');
  UPDATE clockgrove.command_receipts
     SET status = 'committed', authority_decision_id = 'authority:fork-a',
         committed_at = statement_timestamp()
   WHERE tenant_id = 'tenant-a' AND command_id = 'trusted:fork:fork-a';
END;
$$;

-- Ingestion attacks (0102) need a requester holding the ingest grant, and no operate grant.
UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-ingest')
 WHERE tenant_id='tenant-a' AND principal_id='principal-a';

-- An ingest membership not yet committed (committed_at an hour ahead): it admits no request (0102).
INSERT INTO clockgrove_management.principals (principal_id) VALUES ('principal-later');
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-a', 'principal-later');
INSERT INTO clockgrove.world_memberships (
  tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
  roles, grants, privacy_ceiling, committed_at
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-later', 'world-membership-later',
   'persona-later', ARRAY['member'], ARRAY['read', 'runtime:world-ingest'],
   '{"version":1,"allowedCategories":["conversation"]}', statement_timestamp() + interval '1 hour');

-- Representative retained policy adoption: the source check and binding are written together.
DO $$
DECLARE
  fixture record;
  bytes bytea := convert_to('["clockgrove-canonical-v1",["record",[["fallback",["string","return-to-cognition"]],["inputs",["array",[["record",[["bands",["array",[["string","3"]]]],["feature",["string","hunger"]],["kind",["string","need"]],["name",["string","appetite"]]]]]]],["requiredCapabilities",["array",[]]],["rules",["array",[["record",[["proposal",["record",[["kind",["string","stay"]]]]],["when",["array",[["record",[["band",["string","3"]],["field",["string","appetite"]]]]]]]]]]]],["schemaVersion",["integer","1"]],["source",["record",[["documentId",["string","policy-source"]],["path",["string","skills/snack-dish/SKILL.md"]],["sourceHash",["string","38a67f9d623c1012c1b983718b7a6a5a3d6fdf4797418893af0584740b0e7f17"]],["version",["integer","1"]]]]]]]]', 'UTF8');
BEGIN
  PERFORM set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["private_cognition"]}', true);
  FOR fixture IN SELECT * FROM (VALUES
    ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 'principal-a', 'a'),
    ('tenant-b', 'world-b', 'timeline-b', 'actor-b', 'principal-b', 'b'))
    AS rows(tenant, world, timeline, actor, principal, suffix) LOOP
    PERFORM set_config('app.tenant_id', fixture.tenant, true);
    PERFORM set_config('app.principal_id', 'system:world:' || fixture.world, true);
    INSERT INTO clockgrove.document_change_sets (tenant_id, change_set_id, world_id, timeline_id,
      actor_id, proposer, principal_id, status, operation_count)
      VALUES (fixture.tenant, 'policy-source-change', fixture.world, fixture.timeline, fixture.actor,
        'operator', 'system:world:' || fixture.world, 'committed', 1);
    INSERT INTO clockgrove.actor_documents (tenant_id, document_id, world_id, timeline_id, actor_id,
      path, kind, write_class)
      VALUES (fixture.tenant, 'policy-source', fixture.world, fixture.timeline, fixture.actor,
        'skills/snack-dish/SKILL.md', 'skill', 'governed');
    INSERT INTO clockgrove.actor_document_versions (tenant_id, document_id, version, world_id,
      timeline_id, actor_id, state, content, byte_length, source_hash, change_set_id)
      VALUES (fixture.tenant, 'policy-source', 1, fixture.world, fixture.timeline, fixture.actor,
        'active', E'# Fixture skill\n', 16, '38a67f9d623c1012c1b983718b7a6a5a3d6fdf4797418893af0584740b0e7f17', 'policy-source-change');
    INSERT INTO clockgrove.compiled_policy_artifacts (tenant_id, world_id, artifact_hash,
      artifact_bytes, principal_id)
      VALUES (fixture.tenant, fixture.world, encode(sha256(bytes), 'hex'), bytes, 'system:world:' || fixture.world);
    INSERT INTO clockgrove.actor_policy_bindings (tenant_id, world_id, timeline_id, actor_id,
      binding_id, artifact_hash, source_document_id, source_version, source_hash, adoption_ordinal,
      belief_citations, confidence, validity_envelope, adopted_at, expires_at, principal_id)
      VALUES (fixture.tenant, fixture.world, fixture.timeline, fixture.actor, 'policy-binding',
        encode(sha256(bytes), 'hex'), 'policy-source', 1, '38a67f9d623c1012c1b983718b7a6a5a3d6fdf4797418893af0584740b0e7f17', 1,
        jsonb_build_array(jsonb_build_object('eventId', 'belief-revision:' || repeat(fixture.suffix, 64),
          'beliefId', 'belief:' || repeat(fixture.suffix, 64), 'revision', 1, 'confidence', 7500)), 7500, '["array",[["record",[["bands",["array",[["string","3"]]]],["feature",["string","hunger"]],["kind",["string","need"]],["name",["string","appetite"]]]]]]', 4, 86400004,
        'system:world:' || fixture.world);
    INSERT INTO clockgrove.actor_policy_retirements (tenant_id, binding_id, world_id,
      timeline_id, actor_id, space_id, principal_id, retired_at)
      VALUES (fixture.tenant, 'policy-binding', fixture.world, fixture.timeline, fixture.actor,
        'space-' || fixture.suffix, fixture.principal, 5);
  END LOOP;
END;
$$;

-- A reviewer can decide only public proposals for this space.
INSERT INTO clockgrove_management.principals (principal_id) VALUES ('principal-graph-reviewer');
INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('tenant-a','principal-graph-reviewer');
INSERT INTO clockgrove.world_memberships
  (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,
   roles,grants,privacy_ceiling,committed_at)
VALUES ('tenant-a','world-a','timeline-a','space-a','principal-graph-reviewer','graph-reviewer',
  'graph-reviewer',ARRAY['member'],ARRAY['runtime:world-operate'],
  '{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp());

INSERT INTO clockgrove_management.principals (principal_id) VALUES ('principal-graph-reader');
INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('tenant-a','principal-graph-reader');
INSERT INTO clockgrove.world_memberships
  (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,
   roles,grants,privacy_ceiling,committed_at)
VALUES
  ('tenant-a','world-a','timeline-a','space-a','principal-graph-reader','graph-private-reader','graph-reader',
    ARRAY['member'],ARRAY['runtime:world-operate'],'{"version":1,"allowedCategories":["conversation"]}',statement_timestamp()),
  ('tenant-a','world-a','timeline-a','another-space','principal-graph-reviewer','graph-other-space','graph-reviewer',
    ARRAY['member'],ARRAY['runtime:world-operate'],'{"version":1,"allowedCategories":["conversation"]}',statement_timestamp());

-- Populated graph attribution fixtures exercise the generic hostile-context sweep.
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT tenant_id, world_id, timeline_id, space_id, event_id, principal_id
    FROM clockgrove.events WHERE event_id IN ('event-a-public','event-b-public') LOOP
    INSERT INTO clockgrove.graph_proposals
      (tenant_id,world_id,timeline_id,space_id,source_id,proposal_id,source_hash,extractor,
       extractor_version,byte_start,byte_end,confidence,content,access_class,principal_id)
    VALUES (f.tenant_id,f.world_id,f.timeline_id,f.space_id,'source-hostile-sweep',repeat('e',64),
      repeat('a',64),'scripted','1',0,8,9500,
      '{"kind":"claim","statement":"Fixture assertion"}','public_scene','system:world:'||f.world_id);
    INSERT INTO clockgrove.graph_claims
      (tenant_id,world_id,timeline_id,source_id,proposal_id,claim_id,statement,source_event_id,access_class,principal_id)
    VALUES (f.tenant_id,f.world_id,f.timeline_id,'source-hostile-sweep',repeat('e',64),
      'claim-hostile-sweep','Fixture assertion',f.event_id,'public_scene','system:world:'||f.world_id);
    INSERT INTO clockgrove.graph_proposal_decisions
      (tenant_id,world_id,timeline_id,source_id,proposal_id,decision,principal_id)
    VALUES (f.tenant_id,f.world_id,f.timeline_id,'source-hostile-sweep',repeat('e',64),'accept',f.principal_id);
  END LOOP;
END;
$$;
