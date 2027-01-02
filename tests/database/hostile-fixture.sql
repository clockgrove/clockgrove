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
    INSERT INTO clockgrove.player_mutes VALUES (hostile, hostile, 'principal-a', 'other', 'persona', 'Peer');
    INSERT INTO clockgrove.media_search_items (destination,thing)
      VALUES (sha256(convert_to(hostile,'UTF8') || '\x00'::bytea || convert_to(hostile,'UTF8')), 'search-fixture');
    INSERT INTO clockgrove.earlier_places
      (tenant_id, world_id, space_id, principal_id, persona_id, room, observation, taken)
      VALUES (hostile, hostile, 'space', 'principal-a', 'persona', 'hall', '["object",[]]', '[]');
    INSERT INTO clockgrove.referee_budgets VALUES (hostile, hostile, false, 0);
    INSERT INTO clockgrove.rerun_budgets VALUES (hostile, hostile, 0);
    INSERT INTO clockgrove.rerun_budgets VALUES (hostile, hostile, 1, 1, 'media');
    INSERT INTO clockgrove.player_media_checks(tenant_id,world_id,sender,kind,mode,budget_world,ceiling,state,expires_at)
      VALUES (hostile, hostile, 'viewer', 'photo', 'open', hostile, 1, 'file', NULL);
    INSERT INTO clockgrove.player_media_counts VALUES (hostile, hostile, 'held', 1);
    INSERT INTO clockgrove.player_media_removals(tenant_id,digest,job)
      VALUES (hostile,clockgrove.media_world_digest(hostile,hostile),gen_random_uuid());
    INSERT INTO clockgrove.world_media(tenant_id,world_id,dispatch,holder,medium,moment,ceiling,budget_world)
      VALUES (hostile, hostile, '00000000-0000-0000-0000-000000000001', 'viewer', 'picture', 'turn', 1, hostile);
    INSERT INTO clockgrove.media_counters VALUES (hostile,hostile,'painting','made','first',1,1);
    INSERT INTO clockgrove.media_shelf_withdrawals VALUES (hostile, hostile, 'withdrawn');
    INSERT INTO clockgrove.media_shelf
      (tenant_id,world_id,kind,key,dispatch,origin_world,budget_world,state,ceiling,spent,frame,
       personas,things,place,light,scene)
      VALUES (hostile,hostile,'painting','scene',gen_random_uuid(),hostile,hostile,'kept',1,1,'frame',
              '{}','{}','hall','day','{}');
    INSERT INTO clockgrove.pilot_world_budgets VALUES (hostile, hostile, 1);
    INSERT INTO clockgrove.pilot_turn_budgets VALUES (hostile, 'session', 'message', 1);
    INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
      VALUES (hostile, hostile, hostile);
    INSERT INTO clockgrove.turn_media (tenant_id,world_id,timeline_id,holder,clip,things)
      VALUES (hostile,hostile,hostile,'["principal-a","persona"]','clip','{}');
    INSERT INTO clockgrove.living_reports
      (tenant_id, world_id, timeline_id, space_id, principal_id, persona_id, report_id, operation, receipt, has_words)
      VALUES (hostile, hostile, hostile, 'space', 'principal-a', 'persona', '00000000-0000-4000-8000-000000000001', 'not-understood', '{}', true);
    INSERT INTO clockgrove.living_report_words
      VALUES (hostile, hostile, hostile, 'space', 'principal-a', '00000000-0000-4000-8000-000000000001', 'hostile');
    INSERT INTO clockgrove.model_delivery_heads VALUES (hostile, hostile, hostile, hostile, 1);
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
      hostile, hostile, hostile, hostile, hostile, 1, 1, 0, 3, '[]', repeat('a', 64), repeat('a', 64)
    );
    IF to_regclass('clockgrove.perception_cursors') IS NOT NULL THEN
      INSERT INTO clockgrove.perception_cursors (
        tenant_id, world_id, timeline_id, partition_id, covered_sequence
      ) VALUES (hostile, hostile, hostile, hostile, 1);
    END IF;
    INSERT INTO clockgrove.partition_state_rows (tenant_id, timeline_id, partition_id, collection, row_key, value)
      VALUES (hostile, hostile, hostile, 'thing', hostile, '["record", []]');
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
    INSERT INTO clockgrove_birth.expired_play (digest) VALUES (clockgrove.media_world_digest(hostile, 'gone'));
    INSERT INTO clockgrove_birth.expired_owners (tenant_id, digest, kind, route_ids) VALUES
      (hostile, clockgrove.media_world_digest(hostile, 'gone'), 'world', ARRAY['gone']);

    -- World birth rows: the seeded tenant-a row of each birth table, re-keyed to this tenant.
    -- Parents come first so foreign keys hold. Requires seed.sql to have run.
    FOREACH birth_table IN ARRAY ARRAY[
      'pack_artifacts', 'pack_artifact_resources', 'provisioning_cases', 'pack_installations',
      'world_birth_states', 'birth_state_sections', 'birth_space_state', 'birth_schedules',
      'birth_random_streams', 'birth_cognitive_seed_refs', 'pack_births', 'world_start_rules',
      'guest_limits', 'kept_worlds', 'expired_objects'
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
    INSERT INTO clockgrove_birth.owner_events (tenant_id, town, world_id, timeline_id, kind, at_ms)
    VALUES (hostile, hostile, hostile, hostile, 'started', 1);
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

-- A second tenant's pinned edge under each hostile actor name.
INSERT INTO clockgrove.fork_relationship_decay
SELECT 'tenant-b', 'branch-promotion-fixture', t.tenant_id, r.relationship_id,
       r.revision_event_id, 4
  FROM clockgrove.tenants t CROSS JOIN clockgrove.actor_relationships r
 WHERE t.display_name='Hostile' AND r.tenant_id='tenant-b';

-- Two tenants with the same recall subject. Use the seeded event keys so this
-- policy fixture leaves the actor streams and their sequence numbers intact.
INSERT INTO clockgrove.resident_recall
  (tenant_id, world_id, timeline_id, actor_id, subject, actor_sequence, event_id, episode_id)
SELECT tenant_id, world_id, timeline_id, actor_id, 'recent', actor_sequence, event_id, 'episode-' || event_id
  FROM clockgrove.cognitive_events WHERE event_id IN ('cognitive-a-1', 'cognitive-b-1');
