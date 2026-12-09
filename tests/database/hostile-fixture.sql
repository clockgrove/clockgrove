-- Hostile identifiers stored as real data. Each tenant looks like "tenant-a" to a naive
-- comparison (SQL metacharacters, LIKE wildcards, case, whitespace, confusable or invisible
-- Unicode, oversized). The runtime principal "principal-a" is a member of every one, so only the
-- exact tenant match can keep them apart. authorization.sql keeps the same list in sync.
DO $$
DECLARE
  hostile text;
  birth_table text;
BEGIN
  FOREACH hostile IN ARRAY ARRAY[
    'tenant-a'' OR ''1''=''1',
    'tenant-a''; DROP TABLE clockgrove.events; --',
    'tenant-a%',
    'tenant_a',
    'TENANT-A',
    'tenant-a ',
    'tenant' || chr(8209) || 'a',
    't' || chr(1077) || 'nant-a',
    'tenant-a' || chr(8203),
    'tenant-a' || chr(769),
    'tenant-a"\',
    repeat('tenant-a-', 100)
  ] LOOP
    INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES (hostile, 'Hostile');
    INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
      VALUES (hostile, 'principal-a');
    INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
      VALUES (hostile, hostile, 'ready');
    INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
      VALUES (hostile, hostile, hostile);
    INSERT INTO clockgrove.preview_installation_denials (
      tenant_id, world_id, timeline_id, space_id, principal_id, installation_digest
    ) VALUES (hostile, hostile, hostile, hostile, 'principal-a', decode(repeat('a1', 32), 'hex'));
    INSERT INTO clockgrove.timeline_partitions (
      tenant_id, world_id, timeline_id, partition_id, space_id, head_sequence
    ) VALUES (hostile, hostile, hostile, hostile, hostile, 1);
    INSERT INTO clockgrove.streams (
      tenant_id, world_id, timeline_id, partition_id, space_id, stream_id, current_sequence
    ) VALUES (hostile, hostile, hostile, hostile, hostile, hostile, 1);
    INSERT INTO clockgrove.partition_states (
      tenant_id, world_id, timeline_id, partition_id, space_id, revision, covered_head_sequence,
      simulation_time, document_version, document, document_hash, state_hash
    ) VALUES (
      hostile, hostile, hostile, hostile, hostile, 1, 1, 0, 2, '[]', repeat('a', 64), repeat('a', 64)
    );
    IF to_regclass('clockgrove.perception_cursors') IS NOT NULL THEN
      INSERT INTO clockgrove.perception_cursors (
        tenant_id, world_id, timeline_id, partition_id, covered_sequence
      ) VALUES (hostile, hostile, hostile, hostile, 1);
    END IF;
    INSERT INTO clockgrove.clock_admissions
      (tenant_id, timeline_id, partition_id, activation_id, policy_version, horizon, admitted)
      VALUES (hostile, hostile, hostile, 'activation-fixture', 1, 100, 100);
    INSERT INTO clockgrove.partition_schedules (
      tenant_id, world_id, timeline_id, partition_id, space_id, schedule_id, idempotency_key,
      owner_partition_id, due_at, priority, tie_break_key, kind, payload_version, catch_up_class,
      item, item_hash, status, scheduled_by_command_id
    ) VALUES (
      hostile, hostile, hostile, hostile, hostile, hostile, hostile, hostile, 60000, 10, hostile,
      'world.decision', 1, 'exact', '[]', repeat('a', 64), 'pending', 'command-hostile'
    );
    INSERT INTO clockgrove.command_receipts (
      tenant_id, command_id, request_hash, command_bytes, target_address, status, provenance,
      attribution, action_id, correlation_id, expected
    ) VALUES (
      hostile, 'command-hostile', 'hash-hostile', convert_to('command-hostile', 'UTF8'), '{}',
      'pending', 'attributed', '{"effectiveActorId":"hostile","causalRootActionId":"action-hostile"}',
      'action-hostile', 'correlation-hostile', '{}'
    );
    INSERT INTO clockgrove.authority_decisions (
      tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id,
      attribution, inputs
    ) VALUES (
      hostile, 'authority:command-hostile', 'command-hostile', 'allow', hostile, hostile,
      'action-hostile', '{"effectiveActorId":"hostile","causalRootActionId":"action-hostile"}',
      '{"principalId":"principal-a","roles":[],"grants":[],"privacyCeiling":{"version":1,"allowedCategories":[]}}'
    );
    UPDATE clockgrove.command_receipts
       SET status = 'committed', authority_decision_id = 'authority:command-hostile',
           committed_at = statement_timestamp(), canonical_event_ids = ARRAY['event-' || hostile]
     WHERE tenant_id = hostile AND command_id = 'command-hostile';
    INSERT INTO clockgrove.events (
      event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
      stream_sequence, partition_sequence, event_type, schema_version, simulation_time,
      command_id, correlation_id, principal_id, privacy_class, payload_hash, attribution,
      policy_versions, payload, event_bytes
    ) VALUES (
      'event-' || hostile, hostile, hostile, hostile, hostile, hostile, hostile,
      1, 1, 'PublicFixture', 2, 0,
      'command-hostile', 'correlation-hostile', 'principal-a', 'public_scene', 'hash-hostile',
      '{}', '{}', '{}', convert_to('{"schemaVersion":2}', 'UTF8')
    );
    INSERT INTO clockgrove.world_memberships (
      tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id,
      roles, grants, privacy_ceiling, committed_at
    ) VALUES (
      hostile, hostile, hostile, hostile, 'principal-a', 'world-membership-' || hostile,
      'persona-hostile', ARRAY['member'], ARRAY['read'],
      '{"version":1,"allowedCategories":["public_scene"]}', statement_timestamp()
    );
    INSERT INTO clockgrove_management.workspace_memberships (
      tenant_id, principal_id, membership_id, roles, grants
    ) VALUES (
      hostile, 'principal-a', 'workspace-membership-' || hostile, ARRAY['member'], ARRAY['read']
    );
    -- World birth rows: the seeded tenant-a row of each birth table, re-keyed to this tenant.
    -- Parents come first so foreign keys hold. Requires seed.sql to have run.
    FOREACH birth_table IN ARRAY ARRAY[
      'pack_artifacts', 'pack_artifact_resources', 'provisioning_cases', 'pack_installations',
      'world_birth_states', 'birth_state_sections', 'birth_space_state', 'birth_schedules',
      'birth_random_streams', 'birth_cognitive_seed_refs'
    ] LOOP
      EXECUTE format(
        $q$INSERT INTO clockgrove_birth.%1$I
           SELECT (jsonb_populate_record(
             NULL::clockgrove_birth.%1$I,
             to_jsonb(source) || coalesce((
               SELECT jsonb_object_agg(key, to_jsonb(%2$L::text))
               FROM jsonb_object_keys(to_jsonb(source)) AS key
               WHERE key IN (
                 'tenant_id', 'world_id', 'timeline_id', 'partition_id', 'space_id',
                 'state_partition_id'
               )
             ), '{}')
           )).*
           FROM clockgrove_birth.%1$I AS source WHERE tenant_id = 'tenant-a'$q$,
        birth_table, hostile
      );
    END LOOP;
  END LOOP;
END;
$$;

-- Scratch tenants without world birth or membership dependants, so the runtime role can delete their
-- rows and authorization.sql can count blind and unscoped DELETEs exactly. 'scratch%' looks like a
-- LIKE pattern that would also match 'scratch-victim'.
DO $$
DECLARE
  scratch text;
BEGIN
  FOREACH scratch IN ARRAY ARRAY['scratch-victim', 'scratch%'] LOOP
    INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES (scratch, 'Scratch');
    INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (scratch, 'principal-a');
    INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
      VALUES (scratch, 'world-scratch', 'ready');
    INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
      VALUES (scratch, 'world-scratch', 'timeline-scratch');
    INSERT INTO clockgrove.timeline_partitions (
      tenant_id, world_id, timeline_id, partition_id, space_id, head_sequence
    ) VALUES (scratch, 'world-scratch', 'timeline-scratch', 'partition-scratch', 'space-scratch', 1);
  END LOOP;
END;
$$;

-- A muted actor of tenant-b (0078), so authorization.sql proves actor_muted answers nothing about
-- another tenant's mute rather than about an empty table.
INSERT INTO clockgrove.actor_mutes (
  tenant_id, world_id, timeline_id, actor_id, session_id, muted, principal_id, version, changed_at
) VALUES ('tenant-b', 'world-b', 'timeline-b', 'muted-b', '', true, 'principal-b', 1, now());
INSERT INTO clockgrove.actor_mute_changes (
  tenant_id, world_id, timeline_id, space_id, actor_id, session_id, muted, version, principal_id,
  changed_at
) VALUES ('tenant-b', 'world-b', 'timeline-b', 'space-b', 'muted-b', '', true, 1, 'principal-b', now());

-- Representative retained policy adoption: the source check and binding are written together.
DO $$
DECLARE
  fixture record;
  bytes bytea := convert_to('["clockgrove-canonical-v1",["record",[["fallback",["string","return-to-cognition"]],["inputs",["array",[["record",[["bands",["array",[["string","3"]]]],["feature",["string","hunger"]],["kind",["string","need"]],["name",["string","appetite"]]]]]]],["requiredCapabilities",["array",[]]],["rules",["array",[["record",[["proposal",["record",[["kind",["string","stay"]]]]],["when",["array",[["record",[["band",["string","3"]],["field",["string","appetite"]]]]]]]]]]]],["schemaVersion",["integer","1"]],["source",["record",[["documentId",["string","policy-source"]],["path",["string","skills/snack-dish/SKILL.md"]],["sourceHash",["string","38a67f9d623c1012c1b983718b7a6a5a3d6fdf4797418893af0584740b0e7f17"]],["version",["integer","1"]]]]]]]]', 'UTF8');
BEGIN
  PERFORM set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["private_cognition"]}', true);
  FOR fixture IN SELECT tenant_id AS tenant, tenant_id AS world, tenant_id AS timeline,
    'policy-actor' AS actor, 'principal-a' AS principal FROM clockgrove.tenants WHERE display_name = 'Hostile' LOOP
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
  END LOOP;
END;
$$;

-- Populated graph attribution fixtures exercise the generic hostile-context sweep.
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT tenant_id, world_id, timeline_id, space_id, event_id, principal_id
    FROM clockgrove.events WHERE tenant_id IN (SELECT tenant_id FROM clockgrove.tenants WHERE display_name='Hostile') LOOP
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
  FOR f IN SELECT m.* FROM clockgrove.world_memberships m JOIN clockgrove.tenants t USING (tenant_id) WHERE t.display_name='Hostile' LOOP
    PERFORM set_config('app.tenant_id',f.tenant_id,true),set_config('app.principal_id',f.principal_id,true),
      set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
    UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(
      grants||ARRAY['runtime:world-author','runtime:world-command']))
      WHERE tenant_id=f.tenant_id AND membership_id=f.membership_id;
    INSERT INTO clockgrove.partition_states(tenant_id,world_id,timeline_id,partition_id,space_id,revision,
      covered_head_sequence,simulation_time,document_version,document,document_hash,state_hash)
      SELECT h.tenant_id,h.world_id,h.timeline_id,h.partition_id,h.space_id,h.head_sequence,h.head_sequence,
        0,2,'[]',repeat('a',64),repeat('a',64) FROM clockgrove.timeline_partitions h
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
