-- Representative current-schema data. This is not a fabricated predecessor schema.
INSERT INTO clockgrove.tenants (tenant_id, display_name)
VALUES ('tenant-fixture', 'Representative tenant');

INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
VALUES ('tenant-fixture', 'principal-fixture');

INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
VALUES ('tenant-fixture', 'world-fixture', 'ready');

-- Live history has no branch retention deadline.
INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, archived_at)
VALUES ('tenant-fixture', 'world-fixture', 'timeline-fixture', NULL);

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

-- Representative retained policy adoption: the source check and binding are written together.
DO $$
DECLARE
  fixture record;
  bytes bytea := convert_to('["clockgrove-canonical-v1",["record",[["fallback",["string","return-to-cognition"]],["inputs",["array",[["record",[["bands",["array",[["string","3"]]]],["feature",["string","hunger"]],["kind",["string","need"]],["name",["string","appetite"]]]]]]],["requiredCapabilities",["array",[]]],["rules",["array",[["record",[["proposal",["record",[["kind",["string","stay"]]]]],["when",["array",[["record",[["band",["string","3"]],["field",["string","appetite"]]]]]]]]]]]],["schemaVersion",["integer","1"]],["source",["record",[["documentId",["string","policy-source"]],["path",["string","skills/snack-dish/SKILL.md"]],["sourceHash",["string","38a67f9d623c1012c1b983718b7a6a5a3d6fdf4797418893af0584740b0e7f17"]],["version",["integer","1"]]]]]]]]', 'UTF8');
BEGIN
  PERFORM set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["private_cognition"]}', true);
  FOR fixture IN SELECT 'tenant-fixture' AS tenant, 'world-fixture' AS world, 'timeline-fixture' AS timeline,
    'actor-fixture' AS actor, 'principal-fixture' AS principal LOOP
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
        '[]'::jsonb, 7500, '["array",[["record",[["bands",["array",[["string","3"]]]],["feature",["string","hunger"]],["kind",["string","need"]],["name",["string","appetite"]]]]]]', 4, 86400004,
        'system:world:' || fixture.world);
    INSERT INTO clockgrove.actor_policy_retirements (tenant_id, binding_id, world_id,
      timeline_id, actor_id, space_id, principal_id, retired_at)
      VALUES (fixture.tenant, 'policy-binding', fixture.world, fixture.timeline, fixture.actor,
        'space-fixture', fixture.principal, 5);
  END LOOP;
END;
$$;

-- One authored preview with its immutable cut and the first registered operation still pending.
DO $$
DECLARE
  t constant text := 'tenant-fixture'; w constant text := 'world-fixture';
  parent constant text := 'timeline-fixture'; b constant text := 'branch-authoring-fixture';
  p constant text := 'principal-fixture'; s constant text := 'space-fixture'; m constant text := 'membership-authoring-fixture';
  source bytea := convert_to('{"version":1,"value":["object",[["changeset",["object",[["assumptions",["array",[]]],["base",["object",[["heads",["array",[["object",[["partitionId",["string","partition-fixture"]],["revision",["bigint","1"]]]]]]],["timelineId",["string","timeline-fixture"]]]]],["changesetId",["string","fixture-rain"]],["compiler",["object",[["name",["string","hand"]],["version",["string","1"]]]]],["expectedEffects",["array",[]]],["intentSummary",["string","Seed rain in the preview."]],["operations",["array",[["object",[["action",["string","seed"]],["field",["string","weather.rainIntensity"]],["kind",["string","environment"]],["opId",["string","rain"]],["value",["number",2500]]]]]]],["questions",["array",[]]],["requiredGrants",["array",[["object",[["grant",["string","world.author.resources"]]]]]]],["risks",["array",[]]],["source",["object",[["authorRef",["string","principal-fixture"]],["kind",["string","hand-authored"]]]]]]]],["schemaVersion",["number",1]]]]}','UTF8');
  heads jsonb := '[{"partitionId":"partition-fixture","revision":"1"}]';
  manifest jsonb := '{"partitionHeads":[{"partitionId":"partition-fixture","stateRevision":"1"}]}';
  cut text := encode(sha256(convert_to(manifest::text,'UTF8')),'hex');
  h text := 'sha256:' || encode(sha256(source),'hex');
  cmd text; inputs jsonb; decision_id text; target_timeline text; operations jsonb;
BEGIN
  operations := jsonb_build_array(jsonb_build_object('opId','rain','commandId','trusted:changeset:'||repeat('1',64),
    'type','world.environment.seed','version',1,'grant','world.author.resources','payloadHash',repeat('2',64)));
  INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,
    roles,grants,privacy_ceiling,committed_at) VALUES(t,w,parent,s,p,m,'persona-authoring-fixture',
    ARRAY['member'],ARRAY['runtime:world-author'],'{"version":1,"allowedCategories":["public_scene"]}',statement_timestamp());
  PERFORM set_config('app.tenant_id',t,true),set_config('app.principal_id',p,true);
  FOREACH cmd IN ARRAY ARRAY['trusted:fork:fixture-authoring','trusted:application:fixture-authoring'] LOOP
    decision_id := 'decision:' || cmd;
    target_timeline := CASE WHEN cmd='trusted:fork:fixture-authoring' THEN parent ELSE b END;
    inputs := jsonb_build_object('principalId',p,'worldMembershipId',m,'grants',ARRAY['runtime:world-author'],
      'changeset',jsonb_build_object('id','fixture-rain','hash',h,'manifestHash',cut,
        'grants',ARRAY['world.author.resources'],'commands',operations));
    INSERT INTO clockgrove.command_receipts (tenant_id,command_id,request_hash,command_bytes,target_address,status,
      provenance,attribution,action_id,correlation_id,expected)
      VALUES(t,cmd,h,source,jsonb_build_object('worldId',w,'timelineId',target_timeline),'pending','attributed',
        jsonb_build_object('effectiveActorId',p,'causalRootActionId',cmd),cmd,cmd,'{}');
    INSERT INTO clockgrove.authority_decisions (tenant_id,authority_decision_id,command_id,outcome,world_id,timeline_id,
      action_id,attribution,inputs) VALUES(t,decision_id,cmd,'allow',w,target_timeline,cmd,
        jsonb_build_object('effectiveActorId',p,'causalRootActionId',cmd),inputs);
    IF target_timeline=parent THEN
      INSERT INTO clockgrove.timelines(tenant_id,world_id,timeline_id,kind,parent_timeline_id) VALUES(t,w,b,'branch',parent);
      INSERT INTO clockgrove.fork_manifests(tenant_id,world_id,parent_timeline_id,branch_timeline_id,fork_request_id,
        command_id,schema_version,manifest,manifest_hash,barrier_pause_ms,barrier_snapshot,principal_id,authority_decision_id)
        VALUES(t,w,parent,b,'fixture-authoring',cmd,1,manifest,cut,0,pg_current_snapshot(),p,decision_id);
    ELSIF clockgrove.register_changeset_application(t,w,b,s,m,'fixture-rain',decision_id,parent,cut,heads,source,h,operations)<>'registered' THEN
      RAISE EXCEPTION 'expected a registered fixture application';
    END IF;
    UPDATE clockgrove.command_receipts SET status='committed',authority_decision_id=decision_id,committed_at=statement_timestamp()
      WHERE tenant_id=t AND command_id=cmd;
  END LOOP;
  IF clockgrove.read_changeset_application(t,w,b,s,m,'fixture-rain')->>'status' IS DISTINCT FROM 'applying' THEN
    RAISE EXCEPTION 'pending fixture operation was not preserved';
  END IF;
  IF EXISTS (SELECT 1 FROM clockgrove.promotions pr WHERE pr.tenant_id=t AND pr.branch_timeline_id=b)
    OR clockgrove.read_transfer_promotion(t,w,parent,s,m,'fixture-rain') IS NOT NULL THEN
    RAISE EXCEPTION 'the pending preview acquired a live promotion';
  END IF;
END;
$$;
