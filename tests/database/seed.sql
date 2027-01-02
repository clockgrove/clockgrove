INSERT INTO clockgrove.tenants (tenant_id, display_name)
VALUES ('tenant-a', 'Tenant A'), ('tenant-b', 'Tenant B');

INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
VALUES ('tenant-a', 'principal-a'), ('tenant-b', 'principal-b'), ('tenant-a', 'principal-a2');

INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
VALUES ('tenant-a', 'world-a', 'ready'), ('tenant-b', 'world-b', 'ready');

INSERT INTO clockgrove.earlier_places
  (tenant_id, world_id, space_id, principal_id, persona_id, room, observation, taken)
  VALUES ('tenant-b', 'world-b', 'space', 'principal-a', 'persona', 'hall', '["object",[]]', '[]');
INSERT INTO clockgrove.referee_budgets VALUES ('tenant-b', 'world-b', false, 0);
INSERT INTO clockgrove.rerun_budgets VALUES ('tenant-b', 'world-b', 0);
INSERT INTO clockgrove.rerun_budgets VALUES ('tenant-b', 'world-b', 1, 1, 'media');
INSERT INTO clockgrove.player_media_checks(tenant_id,world_id,sender,kind,mode,budget_world,ceiling,state,expires_at)
  VALUES ('tenant-b', 'world-b', 'viewer', 'photo', 'open', 'world-b', 1, 'file', NULL);
INSERT INTO clockgrove.player_media_counts VALUES ('tenant-b', 'world-b', 'held', 1);
INSERT INTO clockgrove.player_media_removals(tenant_id,digest,job)
  VALUES ('tenant-b',clockgrove.media_world_digest('tenant-b','world-b'),gen_random_uuid());
INSERT INTO clockgrove.world_media(tenant_id,world_id,dispatch,holder,medium,moment,ceiling,budget_world)
  VALUES ('tenant-b', 'world-b', '00000000-0000-0000-0000-000000000001', 'viewer', 'picture', 'turn', 1, 'world-b');
INSERT INTO clockgrove.media_counters VALUES ('tenant-b','world-b','painting','made','first',1,1);
INSERT INTO clockgrove.media_shelf_withdrawals VALUES ('tenant-b', 'world-b', 'withdrawn');
INSERT INTO clockgrove.media_shelf
  (tenant_id,world_id,kind,key,dispatch,origin_world,budget_world,state,ceiling,spent,frame,
   personas,things,place,light,scene)
  VALUES ('tenant-b','world-b','painting','scene',gen_random_uuid(),'world-b','world-b','kept',1,1,'frame',
          '{}','{}','hall','day','{}');
INSERT INTO clockgrove.pilot_world_budgets VALUES ('tenant-b', 'world-b', 1);
INSERT INTO clockgrove.pilot_turn_budgets VALUES ('tenant-b', 'session-b', 'message-b', 1);

INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
VALUES
  ('tenant-a', 'world-a', 'timeline-a'),
  ('tenant-b', 'world-b', 'timeline-b');

INSERT INTO clockgrove.turn_media (tenant_id,world_id,timeline_id,holder,clip,things)
  VALUES ('tenant-b','world-b','timeline-b','["principal-b","persona"]','clip','{}');

INSERT INTO clockgrove.living_reports
  (tenant_id, world_id, timeline_id, space_id, principal_id, persona_id, report_id, operation, receipt, has_words)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'persona', '00000000-0000-4000-8000-000000000001', 'not-understood', '{}', true);
INSERT INTO clockgrove.living_report_words
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', '00000000-0000-4000-8000-000000000001', 'words-a');
INSERT INTO clockgrove.model_delivery_heads VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'space-a', 1),
  ('tenant-b', 'world-b', 'timeline-b', 'space-b', 1);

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
       'system:world:world-a'),
      -- The actors the conversation fixtures address stand in space-a: a session reaches only an
      -- actor placed in its own space (issue 1236).
      ('tenant-a', 'world-a', 'timeline-a', 'keeper', 'actor', 'event-a-public', 'public_scene',
       'system:world:world-a'),
      ('tenant-a', 'world-a', 'timeline-a', 'actor-x', 'actor', 'event-a-public', 'public_scene',
       'system:world:world-a'),
      ('tenant-a', 'world-a', 'timeline-a', 'actor', 'actor', 'event-a-public', 'public_scene',
       'system:world:world-a'),
      ('tenant-a', 'world-a', 'timeline-a', 'other-actor', 'actor', 'event-a-public', 'public_scene',
       'system:world:world-a');
    INSERT INTO clockgrove.graph_edges (
      tenant_id, world_id, timeline_id, edge_id, edge_type, from_node, to_node, source_event_id,
      valid_from, recorded_from, access_class, principal_id
    )
    SELECT tenant_id, world_id, timeline_id, edge.edge_id, 'located-in', edge.from_node, 'space-a', event_id,
           simulation_time, recorded_at, privacy_class, 'system:world:world-a'
      FROM clockgrove.events,
           (VALUES ('edge-a', 'object-a'), ('edge-keeper', 'keeper'), ('edge-actor-x', 'actor-x'),
                   ('edge-actor', 'actor'), ('edge-other-actor', 'other-actor'))
             AS edge (edge_id, from_node)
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
VALUES ('principal-a'), ('principal-b'), ('principal-a2');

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
   '{"version":1,"allowedCategories":["public_scene"]}', statement_timestamp()),
  -- principal-a2, the second conversation participant in space-a: a session is opened only by a
  -- member of its space (issue 1236).
  ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a2', 'world-membership-a2',
   'persona-a', ARRAY['member'], ARRAY['read'],
   '{"version":1,"allowedCategories":["public_scene","conversation"]}', statement_timestamp());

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

INSERT INTO clockgrove_birth.pack_births (
  tenant_id, pack_id, pack_version, birth, graph, genesis_event_id
) VALUES
  ('tenant-a', 'pack', '1', '{}', '{}', 'birth-a'),
  ('tenant-b', 'pack', '1', '{}', '{}', 'birth-b');

INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person) VALUES
  ('tenant-a', 1), ('tenant-b', 2);

INSERT INTO clockgrove_birth.guest_limits (tenant_id, guest_limit) VALUES
  ('tenant-a', 10), ('tenant-b', 20);

INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest) VALUES
  ('tenant-a', 'world-a', 'person-a', false),
  ('tenant-b', 'world-b', 'person-b', true);

INSERT INTO clockgrove_birth.owner_events (tenant_id, town, world_id, timeline_id, kind, at_ms) VALUES
  ('tenant-a', 'town-a', 'world-a', 'timeline-a', 'started', 1),
  ('tenant-b', 'town-b', 'world-b', 'timeline-b', 'started', 2);

-- Each of those worlds can go back, so it has a line. In each a player has acted, another act was
-- taken back, and one question is open.
INSERT INTO clockgrove.undo_points (tenant_id, world_id, timeline_id, principal_id, entry, xid, seen)
  SELECT tenant_id, world_id, timeline_id, 'principal-a', false, pg_current_xact_id(), pg_current_snapshot() FROM clockgrove.undo_lines;
INSERT INTO clockgrove.undo_images (tenant_id, timeline_id, store, row_key)
  SELECT tenant_id, timeline_id, 'partition_states', '{}' FROM clockgrove.undo_lines;
INSERT INTO clockgrove.undo_requests (tenant_id, world_id, timeline_id, request_id, point_id, asked_by, agreed)
  SELECT tenant_id, world_id, timeline_id, 'undo', 1, 'persona-a', '{}' FROM clockgrove.undo_lines;
INSERT INTO clockgrove.taken_back (tenant_id, world_id, timeline_id, partition_id, after_sequence, through_sequence)
  SELECT tenant_id, world_id, timeline_id, 'left-behind', 1, 2 FROM clockgrove.undo_lines;
INSERT INTO clockgrove.taken_back_rows (tenant_id, world_id, timeline_id, store, held, line)
  SELECT tenant_id, world_id, timeline_id, 'cognitive_events', '{}', 0 FROM clockgrove.undo_lines;


INSERT INTO clockgrove_birth.expired_play (digest) VALUES (clockgrove.media_world_digest('tenant-a', 'gone'));
INSERT INTO clockgrove_birth.expired_owners (tenant_id, digest, kind, route_ids) VALUES
  ('tenant-a', clockgrove.media_world_digest('tenant-a', 'gone'), 'world', ARRAY['gone']);
INSERT INTO clockgrove_birth.expired_objects (tenant_id, storage_key) VALUES
  ('tenant-a', 'object-a'), ('tenant-b', 'object-b');

-- The live partition state of each seeded world (one row per tenant). hostile-fixture.sql adds one
-- for each hostile tenant.
INSERT INTO clockgrove.partition_states (
  tenant_id, world_id, timeline_id, partition_id, space_id, revision, covered_head_sequence,
  simulation_time, document_version, document, document_hash, state_hash
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 2, 2, 0, 3, '[]',
   repeat('a', 64), repeat('a', 64)),
  ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 1, 1, 0, 3, '[]',
   repeat('b', 64), repeat('b', 64));

-- One world row per seeded partition state. hostile-fixture.sql adds one for each hostile tenant.
INSERT INTO clockgrove.partition_state_rows (tenant_id, timeline_id, partition_id, collection, row_key, value)
VALUES ('tenant-a', 'timeline-a', 'partition-a', 'thing', 'thing-a', '["record", []]'),
  ('tenant-b', 'timeline-b', 'partition-b', 'thing', 'thing-b', '["record", []]');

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
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'branch-a', 'fork-a', 'trusted:fork:fork-a', 1,
    '{"cognitiveHeads":[{"actorId":"actor-a","actorSequence":"4"}]}',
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
INSERT INTO clockgrove_management.identity_links (issuer, subject, external_identity_id, principal_id)
VALUES ('test', 'subject-later', 'identity-later', 'principal-later');
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-a', 'principal-later');
INSERT INTO clockgrove.world_memberships (
  tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
  roles, grants, privacy_ceiling, committed_at
) VALUES
  ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-later', 'world-membership-later',
   'persona-later', ARRAY['member'], ARRAY['read', 'runtime:world-ingest', 'runtime:actor-govern'],
   '{"version":1,"allowedCategories":["conversation","private_cognition"]}', statement_timestamp() + interval '1 hour');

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

-- Successful confirmed promotion evidence, including the ready preview's original receipt.
-- Fixture construction uses the same insertion trigger that guards ordinary runtime decisions.
CREATE OR REPLACE FUNCTION pg_temp.promotion_fixture_node(v jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE result jsonb;
BEGIN
  CASE jsonb_typeof(v)
    WHEN 'object' THEN
      SELECT coalesce(jsonb_agg(jsonb_build_array(key,CASE WHEN key='revision' THEN
        jsonb_build_array('bigint',value #>> '{}') ELSE pg_temp.promotion_fixture_node(value) END) ORDER BY key COLLATE "C"),'[]')
        INTO result FROM jsonb_each(v);
      RETURN jsonb_build_array('record',result);
    WHEN 'array' THEN
      SELECT coalesce(jsonb_agg(pg_temp.promotion_fixture_node(value) ORDER BY ord),'[]')
        INTO result FROM jsonb_array_elements(v) WITH ORDINALITY item(value,ord);
      RETURN jsonb_build_array('array',result);
    WHEN 'number' THEN RETURN jsonb_build_array('integer',v::text);
    WHEN 'null' THEN RETURN '["null"]'::jsonb;
    ELSE RETURN jsonb_build_array(jsonb_typeof(v),v);
  END CASE;
END;
$$;
DO $$
DECLARE f record; b text := 'branch-promotion-fixture'; cmd text; decision text; destination text;
  source bytea := convert_to('promotion-fixture-source','UTF8');
  source_hash text := 'sha256:'||encode(sha256(source),'hex');
  cut text := repeat('7',64); heads jsonb; manifest jsonb; payload jsonb;
  document text; answers text; evidence jsonb; command_node jsonb; operation text;
BEGIN
  FOR f IN SELECT * FROM clockgrove.world_memberships WHERE tenant_id IN ('tenant-a','tenant-b') AND principal_id IN ('principal-a','principal-b') LOOP
    PERFORM set_config('app.tenant_id',f.tenant_id,true),set_config('app.principal_id',f.principal_id,true),
      set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
    UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(
      grants||ARRAY['runtime:world-author','runtime:world-command']))
      WHERE tenant_id=f.tenant_id AND membership_id=f.membership_id;
    INSERT INTO clockgrove.partition_states(tenant_id,world_id,timeline_id,partition_id,space_id,revision,
      covered_head_sequence,simulation_time,document_version,document,document_hash,state_hash)
      SELECT h.tenant_id,h.world_id,h.timeline_id,h.partition_id,h.space_id,h.head_sequence,h.head_sequence,
        0,3,'[]',repeat('a',64),repeat('a',64) FROM clockgrove.timeline_partitions h
        WHERE (h.tenant_id,h.world_id,h.timeline_id)=(f.tenant_id,f.world_id,f.timeline_id)
      ON CONFLICT DO NOTHING;
    SELECT jsonb_agg(jsonb_build_object('partitionId',partition_id,'revision',revision::text) ORDER BY partition_id COLLATE "C")
      INTO heads FROM clockgrove.partition_states WHERE
      (tenant_id,world_id,timeline_id)=(f.tenant_id,f.world_id,f.timeline_id);
    manifest:=jsonb_build_object('partitionHeads',(SELECT jsonb_agg(jsonb_build_object(
      'partitionId',h->>'partitionId','stateRevision',h->>'revision')) FROM jsonb_array_elements(heads) h));
    payload:=jsonb_build_object('opId','rain','field','weather.rainIntensity','value',2500);
    operation:='trusted:changeset:'||repeat('8',64);
    -- The fork, its admitted application, and the live promotion have distinct decisions.
    FOREACH cmd IN ARRAY ARRAY['trusted:fork:promotion-fixture',operation,'trusted:promotion:'||repeat('9',64)] LOOP
      decision:='authority:'||cmd;
      destination:=CASE WHEN cmd=operation THEN b ELSE f.timeline_id END;
      command_node:=pg_temp.promotion_fixture_node(jsonb_build_object('commandId',cmd,'type','world.environment.seed','payload',payload));
      INSERT INTO clockgrove.command_receipts(tenant_id,command_id,request_hash,command_bytes,target_address,status,
        provenance,attribution,action_id,correlation_id,expected,routed_space_id)
        VALUES(f.tenant_id,cmd,source_hash,convert_to(jsonb_build_array('clockgrove-canonical-v1',command_node)::text,'UTF8'),
          jsonb_build_object('worldId',f.world_id,'timelineId',destination),'pending','attributed',
          jsonb_build_object('effectiveActorId',f.principal_id,'causalRootActionId',cmd),cmd,cmd,'{}',f.space_id);
      evidence:=jsonb_build_object('principalId',f.principal_id,'worldMembershipId',f.membership_id,
        'grants',ARRAY['runtime:world-author','runtime:world-command']);
      IF cmd LIKE 'trusted:promotion:%' THEN
        document:=jsonb_build_array('clockgrove-canonical-v1',pg_temp.promotion_fixture_node(jsonb_build_array(
          jsonb_build_object('principalId',f.principal_id,'tenantId',f.tenant_id,'worldId',f.world_id,
            'liveTimelineId',f.timeline_id,'branchTimelineId',b,'originalHash',source_hash,'promotionId','fixture-promotion'),
          jsonb_build_object('timelineId',f.timeline_id,'heads',heads),source_hash,'[]'::jsonb,
          jsonb_build_array(jsonb_build_object('commandId',cmd,'opId','rain','type','world.environment.seed','payload',payload)))))::text;
        answers:=jsonb_build_array('clockgrove-canonical-v1',pg_temp.promotion_fixture_node(jsonb_build_object(
          'answers','[]'::jsonb,'confirmation',jsonb_build_object('decision','confirm',
          'operationsHash','sha256:'||encode(sha256(convert_to(document,'UTF8')),'hex')))))::text;
        evidence:=evidence||jsonb_build_object('promotion',jsonb_build_object('id','fixture-promotion',
          'branchTimelineId',b,'changesetId','fixture-promotion-source','originalHash',source_hash,'manifestHash',cut,
          'rebasedHash',source_hash,'confirmationDocument',document,'answersDocument',answers,
          'operationsHash','sha256:'||encode(sha256(convert_to(document,'UTF8')),'hex'),'requestHash',source_hash));
      END IF;
      INSERT INTO clockgrove.authority_decisions(tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,
        action_id,attribution,inputs) VALUES(f.tenant_id,decision,cmd,'allow',f.world_id,destination,cmd,
        jsonb_build_object('effectiveActorId',f.principal_id,'causalRootActionId',cmd),evidence);
      IF cmd LIKE 'trusted:fork:%' THEN
        INSERT INTO clockgrove.timelines(tenant_id,world_id,timeline_id,kind,parent_timeline_id)
          VALUES(f.tenant_id,f.world_id,b,'branch',f.timeline_id);
        INSERT INTO clockgrove.fork_manifests(tenant_id,world_id,parent_timeline_id,branch_timeline_id,fork_request_id,
          command_id,schema_version,manifest,manifest_hash,barrier_pause_ms,barrier_snapshot,principal_id,authority_decision_id)
          VALUES(f.tenant_id,f.world_id,f.timeline_id,b,'promotion-fixture',cmd,1,manifest,cut,0,pg_current_snapshot(),f.principal_id,decision);
      ELSIF cmd=operation THEN
        INSERT INTO clockgrove.changesets(tenant_id,world_id,branch_timeline_id,changeset_id,principal_id,
          authority_decision_id,parent_timeline_id,manifest_hash,base_heads,canonical_bytes)
          VALUES(f.tenant_id,f.world_id,b,'fixture-promotion-source',f.principal_id,decision,f.timeline_id,cut,heads,source);
        INSERT INTO clockgrove.changeset_applications(tenant_id,branch_timeline_id,changeset_id,ordinal,op_id,
          command_id,command_type,command_version,required_grant,payload_hash)
          VALUES(f.tenant_id,b,'fixture-promotion-source',1,'rain',cmd,'world.environment.seed',1,'world.author.resources',repeat('a',64));
      END IF;
      UPDATE clockgrove.command_receipts SET status='committed',authority_decision_id=decision,committed_at=statement_timestamp()
        WHERE tenant_id=f.tenant_id AND command_id=cmd;
    END LOOP;
    IF clockgrove.read_transfer_promotion(f.tenant_id,f.world_id,f.timeline_id,f.space_id,f.membership_id,'fixture-promotion')->>'status'
       IS DISTINCT FROM 'committed' THEN RAISE EXCEPTION 'confirmed promotion fixture missing'; END IF;
  END LOOP;
END;
$$;
DROP FUNCTION pg_temp.promotion_fixture_node(jsonb);

INSERT INTO clockgrove.member_feed_cursors VALUES
 ('tenant-a','world-a','timeline-a','principal-a',0),
 ('tenant-b','world-b','timeline-b','principal-b',0);

INSERT INTO clockgrove.owner_placements (tenant_id,world_id,timeline_id,route_name,kind) VALUES
 ('tenant-a','world-a','timeline-a','v1-world-a','world'),
 ('tenant-b','world-b','timeline-b','v1-world-b','world');

INSERT INTO clockgrove.waiting_acts
 (tenant_id,world_id,timeline_id,space_id,command_id,principal_id,persona_id,act,takes,request_hash,request) VALUES
 ('tenant-a','world-a','timeline-a','space-a','waiting-a','principal-a','persona-a','move',60000,repeat('a',64),'[]'),
 ('tenant-b','world-b','timeline-b','space-b','waiting-b','principal-b','persona-b','move',60000,repeat('b',64),'[]');

INSERT INTO clockgrove.media_search_items (destination,thing)
  VALUES (sha256(convert_to('tenant-a','UTF8') || '\x00'::bytea || convert_to('world-a','UTF8')), 'search-fixture');
INSERT INTO clockgrove.media_items (tenant_id,world_id,item_id,principal_id,kind,state,words) VALUES
 ('tenant-a','world-a','00000000-0000-4000-8000-00000000000a','principal-a','photo','kept','a sender''s photo'),
 ('tenant-a','world-a','00000000-0000-4000-8000-0000000000a2','cursor-peer','sound','words','a peer''s sound'),
 ('tenant-b','world-b','00000000-0000-4000-8000-00000000000b','principal-b','sound','kept','another tenant''s sound');

INSERT INTO clockgrove.media_consents (tenant_id,world_id,principal_id,notice) VALUES
 ('tenant-a','world-a','principal-a',repeat('a',64)),
 ('tenant-b','world-b','principal-b',repeat('b',64));

INSERT INTO clockgrove.media_uploads
 (tenant_id,world_id,upload_id,principal_id,kind,state,outcome,item_id,issued_at,expires_at) VALUES
 ('tenant-a','world-a','00000000-0000-4000-8000-0000000000c1','principal-a','photo','checking',NULL,NULL,now(),now() + interval '600 seconds'),
 ('tenant-a','world-a','00000000-0000-4000-8000-0000000000c2','cursor-peer','photo','checking',NULL,NULL,now(),now() + interval '600 seconds'),
 ('tenant-b','world-b','00000000-0000-4000-8000-0000000000c3','principal-b','sound','unchecked','unreachable',NULL,now(),now());

INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('tenant-a','cursor-peer');
INSERT INTO clockgrove.world_memberships
 (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
VALUES ('tenant-a','world-a','timeline-a','space-a','cursor-peer','cursor-peer-membership','cursor-peer-persona',
 ARRAY['member'],ARRAY['runtime:world-observe'],'{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp());
INSERT INTO clockgrove.member_feed_cursors VALUES ('tenant-a','world-a','timeline-a','cursor-peer',42);
INSERT INTO clockgrove.player_mutes VALUES ('tenant-a','world-a','cursor-peer','principal-a','persona-a','Alice');

INSERT INTO clockgrove.worlds (tenant_id,world_id,lifecycle_status) VALUES ('tenant-a','cursor-other-world','ready');
INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id) VALUES ('tenant-a','cursor-other-world','cursor-other-timeline');
INSERT INTO clockgrove.member_feed_cursors VALUES ('tenant-a','cursor-other-world','cursor-other-timeline','principal-a',9);
INSERT INTO clockgrove.world_memberships
 (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
SELECT tenant_id,world_id,'branch-a',space_id,principal_id,'branch-a-membership',persona_id,
 roles,grants,privacy_ceiling,committed_at FROM clockgrove.world_memberships
WHERE tenant_id='tenant-a' AND world_id='world-a' AND timeline_id='timeline-a' AND principal_id='principal-a';

UPDATE clockgrove.world_memberships SET grants=array_append(grants, 'runtime:world-observe')
 WHERE tenant_id='tenant-a' AND principal_id='principal-later';
INSERT INTO clockgrove.member_feed_cursors
 VALUES ('tenant-a','world-a','timeline-a','principal-later',10);

DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM clockgrove.world_memberships WHERE principal_id='principal-later'
   AND grants @> ARRAY['runtime:world-ingest','runtime:world-observe']) THEN
   RAISE EXCEPTION 'future membership fixture retains ingestion and observation grants';
 END IF;
END $$;

-- The attack login stays unprivileged; this fixture changes only one fixed test membership.
CREATE SCHEMA clockgrove_test;
GRANT USAGE ON SCHEMA clockgrove_test TO clockgrove_runtime;
CREATE FUNCTION clockgrove_test.cursor_authority(attack text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE original clockgrove.world_memberships;
BEGIN
 IF attack='copy' THEN
   INSERT INTO clockgrove.world_memberships
    (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    SELECT tenant_id,world_id,'cursor-physical',space_id,principal_id,'cursor-physical-member',persona_id,
     roles,grants,privacy_ceiling,committed_at FROM clockgrove.world_memberships
    WHERE tenant_id='tenant-a' AND world_id='world-a' AND timeline_id='timeline-a' AND principal_id='principal-a';
   RETURN;
 END IF;
 IF attack NOT IN ('grant','privacy','revoked','banned','identity') THEN
   RAISE EXCEPTION 'unknown cursor authority fixture attack';
 END IF;
 SELECT * INTO STRICT original FROM clockgrove.world_memberships
 WHERE tenant_id='tenant-a' AND world_id='world-a' AND timeline_id='cursor-physical' AND principal_id='principal-a';
 UPDATE clockgrove.world_memberships SET
   grants=CASE WHEN attack='grant' THEN array_remove(original.grants,'runtime:world-observe') ELSE original.grants END,
   privacy_ceiling=CASE WHEN attack='privacy' THEN '{"version":1,"allowedCategories":[]}'::jsonb ELSE original.privacy_ceiling END,
   revoked_at=CASE WHEN attack IN ('revoked','banned') THEN statement_timestamp() ELSE NULL END,
   banned_at=CASE WHEN attack='banned' THEN statement_timestamp() ELSE NULL END,
   membership_id=CASE WHEN attack='identity' THEN 'cursor-replaced-membership' ELSE 'world-membership-a' END
 WHERE tenant_id='tenant-a' AND world_id='world-a' AND timeline_id='timeline-a' AND principal_id='principal-a';
END $$;
REVOKE ALL ON FUNCTION clockgrove_test.cursor_authority(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove_test.cursor_authority(text) TO clockgrove_runtime;

-- Settings isolation controls: inside a transaction the suite rolls back, principal-a governs
-- world-a's actors ('governor'), or principal-b observes tenant-b's conversations ('recipient-b').
CREATE FUNCTION clockgrove_test.settings_authority(fixture text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
 IF fixture='governor' THEN
   UPDATE clockgrove.world_memberships SET grants=grants||ARRAY['runtime:actor-govern'],
     privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',
       (privacy_ceiling->'allowedCategories')||'["private_cognition"]')
   WHERE tenant_id='tenant-a' AND world_id='world-a' AND timeline_id='timeline-a'
     AND space_id='space-a' AND principal_id='principal-a';
 ELSIF fixture='recipient-b' THEN
   UPDATE clockgrove.world_memberships SET grants=grants||ARRAY['runtime:world-observe'],
     privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',
       (privacy_ceiling->'allowedCategories')||'["conversation"]')
   WHERE tenant_id='tenant-b' AND world_id='world-b' AND timeline_id='timeline-b'
     AND space_id='space-b' AND principal_id='principal-b';
 ELSE
   RAISE EXCEPTION 'unknown settings authority fixture';
 END IF;
 IF NOT FOUND THEN RAISE EXCEPTION 'settings authority fixture % changed no membership',fixture; END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove_test.settings_authority(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove_test.settings_authority(text) TO clockgrove_runtime;

-- Private rows follow the actor's space (issue 1236): the seeded members' memberships admit the
-- private ceiling the attack suite reads under.
UPDATE clockgrove.world_memberships
   SET privacy_ceiling = jsonb_set(privacy_ceiling, '{allowedCategories}',
     (privacy_ceiling->'allowedCategories') || '["private_cognition"]')
 WHERE principal_id IN ('principal-a', 'principal-b')
   AND NOT privacy_ceiling->'allowedCategories' ? 'private_cognition';
