-- Representative current-schema data. This is not a fabricated predecessor schema.
INSERT INTO clockgrove.tenants (tenant_id, display_name)
VALUES ('tenant-fixture', 'Representative tenant');

INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
VALUES ('tenant-fixture', 'principal-fixture');

INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
VALUES ('tenant-fixture', 'world-fixture', 'ready');

INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
VALUES ('tenant-fixture', 'world-fixture', 'timeline-fixture');

INSERT INTO clockgrove.timeline_partitions (
  tenant_id, world_id, timeline_id, partition_id, space_id
) VALUES (
  'tenant-fixture', 'world-fixture', 'timeline-fixture', 'partition-fixture', 'space-fixture'
);

INSERT INTO clockgrove.streams (
  tenant_id, world_id, timeline_id, partition_id, space_id, stream_id, current_sequence
) VALUES (
  'tenant-fixture', 'world-fixture', 'timeline-fixture',
  'partition-fixture', 'space-fixture', 'stream-fixture', 1
);

-- An attributed receipt moves pending -> committed after its allow decision is recorded.
INSERT INTO clockgrove.command_receipts (
  tenant_id, command_id, request_hash, command_bytes, target_address, status, provenance,
  attribution, action_id, correlation_id, expected
) VALUES (
  'tenant-fixture',
  'command-fixture',
  'sha256:request-fixture',
  convert_to('{"commandId":"command-fixture"}', 'UTF8'),
  '{"version":1,"tenantId":"tenant-fixture","worldId":"world-fixture","timelineId":"timeline-fixture","kind":"world","id":"world-fixture"}',
  'pending',
  'attributed',
  '{"effectiveActorId":"world-fixture","causalRootActionId":"action-fixture"}',
  'action-fixture',
  'correlation-fixture',
  '{}'
);

INSERT INTO clockgrove.authority_decisions (
  tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id,
  attribution, inputs
) VALUES (
  'tenant-fixture', 'decision-fixture', 'command-fixture', 'allow', 'world-fixture',
  'timeline-fixture', 'action-fixture',
  '{"effectiveActorId":"world-fixture","causalRootActionId":"action-fixture"}',
  '{"principalId":"principal-fixture","roles":[],"grants":[],"privacyCeiling":{"version":1,"allowedCategories":["public_scene"]}}'
);

UPDATE clockgrove.command_receipts
   SET status = 'committed', canonical_event_ids = ARRAY['event-fixture'],
       result = '{"status":"accepted"}', authority_decision_id = 'decision-fixture',
       committed_at = statement_timestamp()
 WHERE tenant_id = 'tenant-fixture' AND command_id = 'command-fixture';

INSERT INTO clockgrove.events (
  event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
  stream_sequence, partition_sequence, event_type, schema_version, simulation_time,
  command_id, correlation_id, privacy_class, payload_hash, attribution, policy_versions,
  payload, event_bytes
) VALUES (
  'event-fixture', 'tenant-fixture', 'world-fixture', 'timeline-fixture',
  'partition-fixture', 'space-fixture', 'stream-fixture', 1, 1, 'FixtureRecorded', 2, 0,
  'command-fixture', 'correlation-fixture', 'public_scene', 'sha256:event-fixture',
  '{"effectiveActorId":"world-fixture","causalRootActionId":"action-fixture","authorityDecisionId":"decision-fixture"}',
  '{"fixture":"1"}', '{"fixture":true}', convert_to('{"schemaVersion":2}', 'UTF8')
);

-- A relationship revision by the world's system principal and the current relationship it leaves.
WITH revision AS (
  INSERT INTO clockgrove.cognitive_events (
    tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type, schema_version,
    simulation_time, privacy_class, payload, payload_hash, principal_id, command_id, authority_decision_id
  ) VALUES (
    'tenant-fixture', 'world-fixture', 'timeline-fixture', 'actor-fixture', 1,
    'relationship-revision:' || repeat('f', 64), 'RelationshipRevised', 1, 0, 'private_cognition',
    jsonb_build_object(
      'relationshipId', 'relationship:' || repeat('f', 64), 'fromActorId', 'actor-fixture',
      'toActorId', 'actor-fixture-friend', 'type', 'familiarity', 'magnitude', 1500, 'revision', 1,
      'previousRevisionId', null, 'cause', 'evidence',
      'evidence', '{"kind":"presence","perceptionId":"perception-fixture","sourceEventId":"event-fixture"}'::jsonb,
      'reinforcedAt', 0, 'simulationTime', 0,
      'provenance', '{"ownerActorId":"actor-fixture","sources":[{"kind":"perception","id":"perception-fixture","revision":1},{"kind":"event","id":"event-fixture","revision":1}],"acquisition":"direct-perception","epistemic":"direct","policyVersion":"p1","modelVersion":"none"}'::jsonb),
    'sha256:relationship-fixture', 'system:world:world-fixture', 'command-fixture', 'decision-fixture'
  )
  RETURNING tenant_id, world_id, timeline_id, actor_id, event_id, payload, principal_id
)
INSERT INTO clockgrove.actor_relationships (
  tenant_id, world_id, timeline_id, actor_id, relationship_id, to_actor_id, relationship_type, revision,
  revision_event_id, magnitude, payload, principal_id
)
SELECT tenant_id, world_id, timeline_id, actor_id, payload ->> 'relationshipId', payload ->> 'toActorId',
       payload ->> 'type', 1, event_id, 1500, payload, principal_id
  FROM revision;

INSERT INTO clockgrove.event_dispatches (
  tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id, event_id,
  channel, status, privacy_class, payload
) VALUES (
  'tenant-fixture', 'world-fixture', 'timeline-fixture', 'partition-fixture',
  'space-fixture', 'dispatch-fixture', 'event-fixture', 'world-reactions', 'pending',
  'public_scene', '{"eventId":"event-fixture"}'
);

INSERT INTO clockgrove.artifact_references (
  tenant_id, world_id, timeline_id, partition_id, space_id, artifact_id,
  content_hash, media_type, inline_content, byte_length, privacy_class, retention_class, encryption
) VALUES (
  'tenant-fixture', 'world-fixture', 'timeline-fixture', 'partition-fixture',
  'space-fixture', 'artifact-fixture',
  'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  'application/json', convert_to('{}', 'UTF8'), 2, 'public_scene', 'durable', 'none'
);

INSERT INTO clockgrove.snapshots (
  tenant_id, world_id, timeline_id, partition_id, space_id, snapshot_id,
  stream_id, covered_sequence, covered_partition_sequence, state_hash, artifact_id, privacy_class,
  compatibility
) VALUES (
  'tenant-fixture', 'world-fixture', 'timeline-fixture', 'partition-fixture',
  'space-fixture', 'snapshot-fixture', 'stream-fixture', 1, 1, repeat('0', 64),
  'artifact-fixture', 'public_scene', '{"schemaVersion":1,"codeVersion":"fixture"}'
);

-- The rule pass of the world's system principal after command-fixture committed (issue 526): one
-- firing recorded pending, then settled by its rule command's committed receipt, and one suppressed.
INSERT INTO clockgrove.command_receipts (
  tenant_id, command_id, request_hash, command_bytes, target_address, status, provenance,
  attribution, action_id, correlation_id, causation_id, expected
) VALUES (
  'tenant-fixture',
  'command-fixture-rule',
  'sha256:request-fixture-rule',
  convert_to('{"commandId":"command-fixture-rule"}', 'UTF8'),
  '{"version":1,"tenantId":"tenant-fixture","worldId":"world-fixture","timelineId":"timeline-fixture","kind":"world","id":"world-fixture"}',
  'pending',
  'attributed',
  '{"effectiveActorId":"world-fixture","causalRootActionId":"action-fixture"}',
  'action-fixture',
  'correlation-fixture',
  'command-fixture',
  '{}'
);

INSERT INTO clockgrove.rule_firings (
  tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id, rule_version,
  trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id, disposition,
  reason, principal_id, settled_at
) VALUES (
  'tenant-fixture', 'world-fixture', 'timeline-fixture', 'partition-fixture',
  'rule-firing:fixture-committed', 'rule-fixture', 1, 'command-fixture', 0, 0,
  '{"eventType":"FixtureRecorded"}',
  jsonb_build_object('firingKey', 'rule-fixture@1/0/0', 'outcome', 'emitted',
    'eventIds', '["event-fixture"]'::jsonb, 'ordinal', 0, 'evaluation',
    '{"bindings":[],"condition":null,"budget":{"maxDepth":1,"maxFanout":1,"cooldownMs":"0","lastFiredAt":null,"candidateIntents":1}}'::text),
  '{"kind":"fixture"}',
  'command-fixture-rule', 'pending', NULL, 'system:world:world-fixture', NULL
), (
  'tenant-fixture', 'world-fixture', 'timeline-fixture', 'partition-fixture',
  'rule-firing:fixture-suppressed', 'rule-fixture', 1, 'command-fixture', 0, 1,
  '{"eventType":"FixtureRecorded"}',
  jsonb_build_object('firingKey', 'rule-fixture@1/0/1', 'outcome', 'depth-exceeded',
    'eventIds', '["event-fixture"]'::jsonb, 'ordinal', 1, 'evaluation',
    '{"bindings":null,"condition":null,"budget":{"maxDepth":1,"maxFanout":1,"cooldownMs":"0","lastFiredAt":null,"candidateIntents":null}}'::text),
  NULL,
  NULL, 'suppressed', 'depth-limit', 'system:world:world-fixture', statement_timestamp()
);

INSERT INTO clockgrove.authority_decisions (
  tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id,
  attribution, inputs
) VALUES (
  'tenant-fixture', 'decision-fixture-rule', 'command-fixture-rule', 'allow', 'world-fixture',
  'timeline-fixture', 'action-fixture',
  '{"effectiveActorId":"world-fixture","causalRootActionId":"action-fixture"}',
  '{"principalId":"system:world:world-fixture","roles":[],"grants":[],"privacyCeiling":{"version":1,"allowedCategories":["public_scene"]}}'
);

UPDATE clockgrove.command_receipts
   SET status = 'committed', result = '{"status":"accepted"}',
       authority_decision_id = 'decision-fixture-rule', committed_at = statement_timestamp()
 WHERE tenant_id = 'tenant-fixture' AND command_id = 'command-fixture-rule';

UPDATE clockgrove.rule_firings
   SET disposition = 'committed', settled_at = statement_timestamp()
 WHERE tenant_id = 'tenant-fixture' AND firing_id = 'rule-firing:fixture-committed';

-- The rule pass's cursor of the fixture partition (issue 526), moved past command-fixture's transition.
INSERT INTO clockgrove.rule_pass_cursors (
  tenant_id, world_id, timeline_id, partition_id, covered_sequence, carry
) VALUES (
  'tenant-fixture', 'world-fixture', 'timeline-fixture', 'partition-fixture', 1, '{}'
);
