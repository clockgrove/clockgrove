SET ROLE clockgrove_runtime;

BEGIN;
SELECT set_config('app.tenant_id', 'tenant-a', true);
SELECT set_config('app.principal_id', 'principal-a', true);
SELECT set_config(
  'app.privacy_ceiling',
  '{"version":1,"allowedCategories":["public_scene"]}',
  true
);
DO $$
BEGIN
  BEGIN
    PERFORM clockgrove.begin_player_media('tenant-a','world-a','player','photo','open',1000,1);
    RAISE EXCEPTION 'player admitted a check directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM clockgrove.shipped_media('tenant-a','world-a','painting',1);
    RAISE EXCEPTION 'player wrote media evidence';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM clockgrove.player_media_report('tenant-a','world-a');
    RAISE EXCEPTION 'player read owner media evidence';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM clockgrove.begin_world_media('tenant-a','world-a','player','picture','turn',
      '00000000-0000-0000-0000-000000000001',1000,1,false);
    RAISE EXCEPTION 'player admitted media directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM clockgrove.begin_media_shelf('tenant-a','world-a','player','scene',
      '00000000-0000-0000-0000-000000000001',1000,1,'{"personal":false}');
    RAISE EXCEPTION 'player admitted a painting directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM clockgrove.retire_physical_branch('tenant-a','world-a','timeline-a');
    RAISE EXCEPTION 'person retired physical history';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF clockgrove.archive_physical_branch('tenant-b','world-b','timeline-b','unknown-branch','space-b','unknown-member') IS NOT NULL THEN
    RAISE EXCEPTION 'cross-tenant archive succeeded';
  END IF;
  IF (SELECT count(*) FROM clockgrove.tenants) <> 1 THEN
    RAISE EXCEPTION 'tenant-a context did not isolate tenants';
  END IF;
  IF (SELECT count(*) FROM clockgrove.tenant_principals) <> 1 THEN
    RAISE EXCEPTION 'tenant-a context leaked principals';
  END IF;
  IF (SELECT count(*) FROM clockgrove.events) <> 1 THEN
    RAISE EXCEPTION 'public ceiling did not isolate private events';
  END IF;
  IF (SELECT count(*) FROM clockgrove.artifact_references) <> 1
     OR (SELECT count(*) FROM clockgrove.artifact_data_keys) <> 0 THEN
    RAISE EXCEPTION 'public ceiling did not isolate private artifacts and their wrapped keys';
  END IF;
END;
$$;
COMMIT;

BEGIN;
SELECT set_config('app.tenant_id', 'tenant-a', true);
SELECT set_config('app.principal_id', 'principal-a', true);
SELECT set_config(
  'app.privacy_ceiling',
  '{"version":1,"allowedCategories":["conversation"]}',
  true
);
DO $$
BEGIN
  IF (SELECT count(*) FROM clockgrove.events) <> 1
     OR NOT EXISTS (
       SELECT 1 FROM clockgrove.events WHERE event_id = 'event-a-private'
     ) THEN
    RAISE EXCEPTION 'privacy category set was treated as scalar or leaked categories';
  END IF;
END;
$$;
COMMIT;

-- ---------------------------------------------------------------------------------------------
-- Attack suite. Everything below runs as the ordinary runtime login against the seeded tenants
-- (tenant-a, tenant-b) and the hostile-looking tenants from hostile-fixture.sql.
-- ---------------------------------------------------------------------------------------------

-- The exercised table set. This is the suite's own explicit list: every row below is driven through
-- the attack blocks, and none of it is read from the catalog. The completeness check compares it with
-- the RLS-enabled tables of the catalog and fails on any RLS table missing here (or listed here without
-- RLS). runtime_privilege records what the runtime role is granted on the table:
--   dml             SELECT, INSERT, UPDATE and DELETE
--   append_only     SELECT and INSERT (world birth tables)
--   insert_update   SELECT, INSERT and UPDATE (provisioning cases, partition states and schedules)
--   journal_append  SELECT and INSERT (committed events, dispatch intent, authority decisions)
--   journal_receipt SELECT, INSERT and UPDATE along the receipt state machine (command receipts)
--   insert_delete   SELECT, INSERT and DELETE (clock admission receipts, retired when unreachable;
--                   a partition's world rows, each replaced or removed by the act that changes it;
--                   media items, consents and uploads, each row only of its player)
--   participant     SELECT and INSERT, sessions also UPDATE of state, title and count, each row
--                   only of a session the installed principal participates in (conversations,
--                   0034; actor documents and context manifests, 0037; turn fibers, 0038)
--   process         SELECT and INSERT, processes also UPDATE of their lease, only of the installed
--                   tenant; a segment only under the current lease epoch (actor processes, 0038)
--   participant_read SELECT only, scoped to conversation participants; writes only through
--                   moderation-shadow reservation and completion functions (0047)
--   operator_read   SELECT only, scoped to command-authorized operator evidence; writes only
--                   through the wake-triage reservation and completion functions (0041)
--   player_choices SELECT and INSERT own rows, UPDATE only pictures and sound
--   registrar       SELECT, INSERT and UPDATE, each row only of the principal who registered it and
--                   only while they read the space's usage (usage webhooks, 0083)
--   ingestion       SELECT, INSERT and UPDATE: a request is inserted only by a member holding
--                   `runtime:world-ingest` and moved only by its world's system principal (0102)
--   recall_read     SELECT only under private cognition and timeline or actor access.
--   graph_read      SELECT only for visible proposal evidence; canonical functions own writes.
--   tombstone       SELECT only, under a ceiling holding the class; written only through
--                   tombstone_ingestion_artifact (artifact tombstones, 0103)
--   none            nothing; the attack suite proves the runtime role reads and writes nothing
--                   (inspector_accesses is appended only through record_inspector_access, and
--                   runtime_operator_actions only through record_runtime_operator_action)
CREATE TEMP TABLE attack_surface (
  schema_name text NOT NULL,
  table_name text NOT NULL,
  runtime_privilege text NOT NULL
    CHECK (runtime_privilege IN (
      'dml', 'append_only', 'insert_update', 'insert_delete', 'journal_append', 'journal_receipt',
      'key_rewrap', 'participant', 'participant_read', 'process', 'operator_read', 'player_choices', 'registrar',
      'ingestion', 'authoring', 'tombstone', 'graph_read', 'recall_read', 'none'
    )),
  PRIMARY KEY (schema_name, table_name)
);
INSERT INTO attack_surface (schema_name, table_name, runtime_privilege) VALUES
  ('clockgrove', 'member_feed_cursors', 'insert_update'),
  ('clockgrove', 'owner_placements', 'insert_update'),
  ('clockgrove', 'waiting_acts', 'dml'),
  ('clockgrove', 'tenants', 'dml'),
  ('clockgrove', 'tenant_principals', 'dml'),
  ('clockgrove', 'worlds', 'dml'),
  ('clockgrove', 'timelines', 'dml'),
  ('clockgrove', 'timeline_partitions', 'dml'),
  ('clockgrove', 'streams', 'dml'),
  ('clockgrove', 'command_receipts', 'journal_receipt'),
  ('clockgrove', 'authority_decisions', 'journal_append'),
  ('clockgrove', 'journal_events', 'journal_append'),
  ('clockgrove', 'undo_lines', 'participant_read'),
  ('clockgrove', 'undo_points', 'none'),
  ('clockgrove', 'undo_images', 'none'),
  ('clockgrove', 'undo_requests', 'none'),
  ('clockgrove', 'taken_back', 'participant_read'),
  ('clockgrove', 'taken_back_rows', 'none'),
  ('clockgrove', 'cognitive_events', 'journal_append'),
  ('clockgrove', 'cognitive_event_types', 'none'),
  ('clockgrove', 'event_type_uses', 'none'),
  ('clockgrove', 'field_guide_operations', 'none'),
  ('clockgrove', 'perception_cursors', 'insert_update'),
  ('clockgrove', 'actor_beliefs', 'insert_update'),
  ('clockgrove', 'compiled_policy_artifacts', 'journal_append'),
  ('clockgrove', 'actor_policy_bindings', 'journal_append'),
  ('clockgrove', 'actor_policy_retirements', 'participant_read'),
  ('clockgrove', 'actor_relationships', 'insert_update'),
  ('clockgrove', 'consolidation_jobs', 'insert_update'),
  ('clockgrove', 'consolidation_wake_inputs', 'journal_append'),
  ('clockgrove', 'rule_firings', 'insert_update'),
  ('clockgrove', 'rule_pass_cursors', 'insert_update'),
  ('clockgrove', 'graph_nodes', 'append_only'),
  ('clockgrove', 'graph_edges', 'insert_update'),
  ('clockgrove', 'graph_evidence', 'append_only'),
  ('clockgrove', 'graph_proposals', 'journal_append'),
  ('clockgrove', 'graph_claims', 'graph_read'),
  ('clockgrove', 'graph_proposal_decisions', 'graph_read'),
  ('clockgrove', 'cognitive_search', 'journal_append'),
  ('clockgrove', 'resident_recall', 'recall_read'),
  ('clockgrove', 'cognitive_embeddings', 'none'),
  ('clockgrove', 'embedding_routes', 'none'),
  ('clockgrove', 'embedding_sweeps', 'none'),
  ('clockgrove', 'retrieval_cache', 'none'),
  ('clockgrove', 'ingestion_requests', 'ingestion'),
  ('clockgrove', 'ingestion_events', 'journal_append'),
  ('clockgrove', 'ingestion_reconcile_picks', 'none'),
  ('clockgrove', 'ingestion_deletions', 'journal_append'),
  ('clockgrove', 'ingestion_chunks', 'insert_delete'),
  ('clockgrove', 'artifact_tombstones', 'tombstone'),
  ('clockgrove', 'partition_cognition', 'journal_append'),
  ('clockgrove', 'snapshot_cognition', 'journal_append'),
  ('clockgrove', 'decision_cognition_reads', 'journal_append'),
  ('clockgrove', 'decision_utility_inputs', 'journal_append'),
  ('clockgrove', 'changesets', 'none'),
  ('clockgrove', 'authoring_workflows', 'authoring'),
  ('clockgrove', 'authoring_workflow_transitions', 'journal_append'),
  ('clockgrove', 'authoring_workflow_events', 'journal_append'),
  ('clockgrove', 'changeset_applications', 'none'),
  ('clockgrove', 'promotions', 'none'),
  ('clockgrove', 'graph_provider_refusals', 'none'),
  ('clockgrove', 'fork_manifests', 'journal_append'),
  ('clockgrove', 'fork_points', 'none'),
  ('clockgrove', 'fork_relationship_decay', 'none'),
  ('clockgrove', 'fork_row_changes', 'none'),
  ('clockgrove', 'event_dispatches', 'journal_append'),
  ('clockgrove', 'artifact_references', 'journal_append'),
  ('clockgrove', 'artifact_data_keys', 'key_rewrap'),
  ('clockgrove', 'snapshots', 'journal_append'),
  ('clockgrove', 'partition_states', 'insert_update'),
  ('clockgrove', 'partition_state_rows', 'insert_delete'),
  ('clockgrove', 'clock_admissions', 'insert_delete'),
  ('clockgrove', 'media_items', 'insert_delete'),
  ('clockgrove', 'media_consents', 'insert_delete'),
  ('clockgrove', 'media_uploads', 'insert_delete'),
  ('clockgrove', 'partition_schedules', 'insert_update'),
  ('clockgrove', 'world_memberships', 'none'),
  ('clockgrove', 'inspection_outcomes', 'none'),
  ('clockgrove', 'inspector_accesses', 'none'),
  ('clockgrove', 'runtime_operator_actions', 'none'),
  ('clockgrove', 'preview_activity_receipts', 'none'),
  ('clockgrove', 'preview_model_binding_denials', 'participant_read'),
  ('clockgrove', 'conversation_sessions', 'participant'),
  ('clockgrove', 'channel_bindings', 'participant'),
  ('clockgrove', 'delivery_consent', 'participant'),
  ('clockgrove', 'deliveries', 'participant'),
  ('clockgrove', 'delivery_sink_receipts', 'participant'),
  ('clockgrove', 'conversation_participants', 'participant'),
  ('clockgrove', 'conversation_messages', 'participant'),
  ('clockgrove', 'conversation_turns', 'participant'),
  ('clockgrove', 'agent_runs', 'participant'),
  ('clockgrove', 'run_steps', 'participant'),
  ('clockgrove', 'model_breaker_transitions', 'participant'),
  ('clockgrove', 'model_calls', 'participant'),
  ('clockgrove', 'model_delivery_heads', 'none'),
  ('clockgrove', 'feature_model_calls', 'journal_append'),
  ('clockgrove', 'living_report_words', 'journal_append'),
  ('clockgrove', 'living_reports', 'journal_append'),
  ('clockgrove', 'decision_calls', 'participant'),
  ('clockgrove', 'decision_call_recoveries', 'participant'),
  ('clockgrove', 'actor_documents', 'participant'),
  ('clockgrove', 'actor_document_versions', 'participant'),
  ('clockgrove', 'document_change_sets', 'participant'),
  ('clockgrove', 'context_manifests', 'participant'),
  ('clockgrove', 'conversation_turn_fibers', 'participant'),
  ('clockgrove', 'turn_choices', 'player_choices'),
  ('clockgrove', 'turn_memory_selections', 'none'),
  ('clockgrove', 'media_deletions', 'none'),
  ('clockgrove', 'media_gone', 'none'),
  ('clockgrove', 'media_forgettings', 'none'),
  ('clockgrove', 'media_search_items', 'none'),
  ('clockgrove', 'media_counters', 'none'),
  ('clockgrove', 'media_shelf', 'none'),
  ('clockgrove', 'media_shelf_withdrawals', 'none'),
  ('clockgrove', 'media_writings', 'none'),
  ('clockgrove', 'player_mutes', 'none'),
  ('clockgrove', 'member_news', 'none'),
  ('clockgrove', 'member_news_addresses', 'none'),
  ('clockgrove', 'member_news_places', 'none'),
  ('clockgrove', 'member_news_signals', 'none'),
  ('clockgrove', 'media_forgotten_runs', 'none'),
  ('clockgrove', 'actor_activation_policies', 'participant'),
  ('clockgrove', 'actor_activations', 'participant'),
  ('clockgrove', 'pilot_world_budgets', 'none'),
  ('clockgrove', 'pilot_turn_budgets', 'none'),
  ('clockgrove', 'wake_triage', 'operator_read'),
  ('clockgrove', 'mcp_installations', 'operator_read'),
  ('clockgrove', 'preview_installation_denials', 'operator_read'),
  ('clockgrove', 'mcp_bindings', 'operator_read'),
  ('clockgrove', 'mcp_read_admissions', 'none'),
  ('clockgrove', 'mcp_read_retry_refusals', 'none'),
  ('clockgrove', 'mcp_read_switches', 'none'),
  ('clockgrove', 'mcp_read_turn_budgets', 'none'),
  ('clockgrove', 'world_mcp_budgets', 'none'),
  ('clockgrove', 'effect_intents', 'operator_read'),
  ('clockgrove', 'effect_attempts', 'operator_read'),
  ('clockgrove', 'effect_approvals', 'operator_read'),
  ('clockgrove', 'effect_resolutions', 'operator_read'),
  ('clockgrove', 'usage_events', 'operator_read'),
  ('clockgrove', 'actor_mutes', 'operator_read'),
  ('clockgrove', 'actor_mute_changes', 'operator_read'),
  ('clockgrove', 'usage_webhooks', 'registrar'),
  ('clockgrove', 'usage_budgets', 'none'),
  ('clockgrove', 'usage_tallies', 'none'),
  ('clockgrove', 'usage_reservations', 'none'),
  ('clockgrove', 'usage_admission_hooks', 'none'),
  ('clockgrove', 'world_modes', 'none'),
  ('clockgrove', 'world_offers', 'none'),
  ('clockgrove', 'offer_presentations', 'none'),
  ('clockgrove', 'actor_reply_shadow', 'none'),
  ('clockgrove', 'moderation_shadow', 'participant_read'),
  ('clockgrove', 'moderation_cases', 'operator_read'),
  ('clockgrove', 'moderation_case_grants', 'operator_read'),
  ('clockgrove', 'moderation_case_widenings', 'operator_read'),
  ('clockgrove', 'moderation_case_audit', 'operator_read'),
  ('clockgrove', 'moderation_eval_label_settings', 'operator_read'),
  ('clockgrove', 'moderation_eval_labels', 'operator_read'),
  ('clockgrove', 'principal_sanctions', 'operator_read'),
  ('clockgrove', 'principal_sanction_journal', 'operator_read'),
  ('clockgrove', 'principal_sanction_statements', 'operator_read'),
  ('clockgrove', 'moderation_legal_holds', 'operator_read'),
  ('clockgrove', 'moderation_case_keys', 'none'),
  ('clockgrove', 'moderation_case_evidence', 'none'),
  ('clockgrove', 'earlier_places', 'none'),
  ('clockgrove', 'player_attempt_words', 'participant_read'),
  ('clockgrove', 'player_history', 'journal_append'),
  ('clockgrove', 'hint_requests', 'none'),
  ('clockgrove', 'hint_rulings', 'none'),
  ('clockgrove', 'referee_budgets', 'none'),
  ('clockgrove', 'rerun_budgets', 'none'),
  ('clockgrove', 'player_media_checks', 'none'),
  ('clockgrove', 'player_media_counts', 'none'),
  ('clockgrove', 'player_media_removals', 'none'),
  ('clockgrove', 'world_media', 'none'),
  ('clockgrove', 'visitor_moderation_settings', 'none'),
  ('clockgrove', 'game_writings', 'none'),
  ('clockgrove', 'visitor_reviews', 'none'),
  ('clockgrove', 'visitor_moderator_actions', 'none'),
  ('clockgrove', 'actor_processes', 'process'),
  ('clockgrove', 'actor_process_segments', 'process'),
  ('clockgrove_management', 'guest_claims', 'none'),
  ('clockgrove_management', 'guest_places', 'none'),
  ('clockgrove_management', 'guest_claims', 'none'),
  ('clockgrove_management', 'principals', 'none'),
  ('clockgrove_management', 'identity_links', 'none'),
  ('clockgrove_management', 'workspace_memberships', 'none'),
  ('clockgrove_mcp', 'credentials', 'none'),
  ('clockgrove_birth', 'pack_artifacts', 'append_only'),
  ('clockgrove_birth', 'pack_artifact_resources', 'append_only'),
  ('clockgrove_birth', 'provisioning_cases', 'insert_update'),
  ('clockgrove_birth', 'pack_installations', 'append_only'),
  ('clockgrove_birth', 'world_birth_states', 'append_only'),
  ('clockgrove_birth', 'birth_state_sections', 'append_only'),
  ('clockgrove_birth', 'birth_space_state', 'append_only'),
  ('clockgrove_birth', 'birth_schedules', 'append_only'),
  ('clockgrove_birth', 'birth_random_streams', 'append_only'),
  ('clockgrove_birth', 'birth_cognitive_seed_refs', 'append_only'),
  ('clockgrove_birth', 'pack_births', 'append_only'),
  ('clockgrove_birth', 'world_start_rules', 'none'),
  ('clockgrove_birth', 'guest_limits', 'none'),
  ('clockgrove_birth', 'kept_worlds', 'none'),
  ('clockgrove_birth', 'owner_events', 'none'),
  ('clockgrove_birth', 'world_invitations', 'none'),
  ('clockgrove_birth', 'expired_objects', 'none'),
  ('clockgrove_birth', 'expired_owners', 'none'),
  ('clockgrove_birth', 'expired_play', 'none');

-- Completeness: every RLS-enabled table of the suite's schemas must be in the exercised set above.
DO $$
DECLARE
  unexercised text;
  stale text;
BEGIN
  SELECT string_agg(format('%I.%I', namespace.nspname, class.relname), ', '
           ORDER BY namespace.nspname, class.relname)
    INTO unexercised
    FROM pg_class AS class
    JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
   WHERE class.relkind IN ('r', 'p')
     AND class.relrowsecurity
     AND namespace.nspname IN (
       'clockgrove', 'clockgrove_management', 'clockgrove_birth', 'clockgrove_mcp'
     )
     AND NOT EXISTS (
       SELECT 1 FROM pg_temp.attack_surface AS surface
        WHERE surface.schema_name = namespace.nspname AND surface.table_name = class.relname
     );
  IF unexercised IS NOT NULL THEN
    RAISE EXCEPTION 'RLS tables not exercised by the attack suite: %', unexercised
      USING ERRCODE = 'XX997';
  END IF;
  SELECT string_agg(format('%I.%I', surface.schema_name, surface.table_name), ', '
           ORDER BY surface.schema_name, surface.table_name)
    INTO stale
    FROM pg_temp.attack_surface AS surface
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_class AS class
       JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
      WHERE namespace.nspname = surface.schema_name
        AND class.relname = surface.table_name
        AND class.relrowsecurity
   );
  IF stale IS NOT NULL THEN
    RAISE EXCEPTION 'attack suite lists tables that are not RLS-enabled: %', stale
      USING ERRCODE = 'XX997';
  END IF;
END;
$$;

-- Session-local helpers. They live in pg_temp, so they only exist for this connection. The digest
-- helper hashes every row the current context can read, across all tables the runtime role may
-- read. The leak helper is the classic RLS probe: a cheap non-leakproof function that records every
-- value it is handed, to show whether the planner feeds it rows the policy should have hidden.
CREATE FUNCTION pg_temp.visible_digest() RETURNS text
LANGUAGE sql AS $f$
  SELECT md5(string_agg(
    query_to_xml(
      format('SELECT * FROM %I.%I AS x ORDER BY to_jsonb(x)::text', schema_name, table_name),
      false, false, ''
    )::text, '' ORDER BY schema_name, table_name))
  FROM pg_temp.attack_surface
  WHERE runtime_privilege <> 'none'
$f$;

CREATE FUNCTION pg_temp.leak(value text) RETURNS boolean
LANGUAGE sql VOLATILE COST 0.0001 AS $f$
  SELECT set_config(
    'attack.seen',
    coalesce(current_setting('attack.seen', true), '') || '|' || value,
    true
  ) IS NOT NULL
$f$;

-- Sets a transaction-local runtime context; the ceiling defaults to every category.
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

CREATE TEMP TABLE attack_digests (label text PRIMARY KEY, digest text NOT NULL);

BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO attack_digests SELECT 'tenant-a', pg_temp.visible_digest();
SELECT set_config('app.tenant_id', 'tenant-b', true);
SELECT set_config('app.principal_id', 'principal-b', true);
INSERT INTO attack_digests SELECT 'tenant-b', pg_temp.visible_digest();
COMMIT;

-- Hostile identifiers and payloads in tenant, principal and privacy-ceiling context.
-- A stored hostile tenant sees only itself even though the same principal belongs to every one.
DO $$
DECLARE
  hostile text;
  table_name text;
  foreign_rows bigint;
  own_rows bigint;
  expected_rows bigint;
  tables text[] := ARRAY(
    SELECT format('%I.%I', surface.schema_name, surface.table_name)
      FROM pg_temp.attack_surface AS surface
     WHERE surface.runtime_privilege <> 'none'
     ORDER BY surface.schema_name, surface.table_name
  );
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
    PERFORM pg_temp.act_as(hostile, 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}');
    FOREACH table_name IN ARRAY tables LOOP
      EXECUTE format(
        'SELECT count(*) FILTER (WHERE tenant_id <> %L), count(*) FROM %s',
        hostile, table_name
      ) INTO foreign_rows, own_rows;
      IF foreign_rows <> 0 THEN
        RAISE EXCEPTION 'hostile tenant context read % foreign rows from %',
          foreign_rows, table_name;
      END IF;
      expected_rows := CASE WHEN table_name IN (
        'clockgrove.taken_back', 'clockgrove.event_dispatches', 'clockgrove.cognitive_events', 'clockgrove.perception_cursors', 'clockgrove.actor_beliefs', 'clockgrove.cognitive_search',
        'clockgrove.resident_recall',
        'clockgrove.compiled_policy_artifacts', 'clockgrove.actor_policy_bindings', 'clockgrove.actor_policy_retirements',
        'clockgrove.actor_relationships', 'clockgrove.consolidation_jobs', 'clockgrove.consolidation_wake_inputs', 'clockgrove.partition_cognition',
        'clockgrove.graph_nodes', 'clockgrove.graph_edges', 'clockgrove.graph_evidence',
        'clockgrove.snapshot_cognition', 'clockgrove.decision_cognition_reads', 'clockgrove.decision_utility_inputs', 'clockgrove.fork_manifests', 'clockgrove.artifact_references',
        'clockgrove.artifact_data_keys', 'clockgrove.snapshots',
        'clockgrove.delivery_consent', 'clockgrove.deliveries', 'clockgrove.delivery_sink_receipts',
        'clockgrove.living_report_words', 'clockgrove.living_reports',
        'clockgrove.channel_bindings', 'clockgrove.conversation_sessions', 'clockgrove.conversation_participants',
        'clockgrove.conversation_messages', 'clockgrove.conversation_turns',
        'clockgrove.agent_runs', 'clockgrove.run_steps', 'clockgrove.model_breaker_transitions', 'clockgrove.model_calls', 'clockgrove.feature_model_calls', 'clockgrove.decision_calls',
        'clockgrove.decision_call_recoveries', 'clockgrove.actor_documents',
        'clockgrove.actor_document_versions', 'clockgrove.document_change_sets',
        'clockgrove.context_manifests', 'clockgrove.conversation_turn_fibers',
        'clockgrove.preview_model_binding_denials', 'clockgrove.preview_installation_denials',
        'clockgrove.actor_processes', 'clockgrove.actor_process_segments',
        'clockgrove.actor_activation_policies', 'clockgrove.actor_activations',
        'clockgrove.effect_intents', 'clockgrove.effect_attempts', 'clockgrove.effect_approvals', 'clockgrove.effect_resolutions',
        'clockgrove.wake_triage', 'clockgrove.mcp_installations', 'clockgrove.mcp_bindings', 'clockgrove.moderation_shadow', 'clockgrove.moderation_cases',
        'clockgrove.moderation_case_grants', 'clockgrove.moderation_case_widenings', 'clockgrove.moderation_case_audit',
        'clockgrove.moderation_eval_label_settings', 'clockgrove.moderation_eval_labels',
        'clockgrove.principal_sanctions', 'clockgrove.principal_sanction_journal', 'clockgrove.principal_sanction_statements',
        'clockgrove.moderation_legal_holds',
        'clockgrove.usage_events', 'clockgrove.actor_mutes', 'clockgrove.actor_mute_changes',
        'clockgrove.usage_webhooks', 'clockgrove.usage_budgets', 'clockgrove.usage_tallies',
        'clockgrove.usage_reservations', 'clockgrove.usage_admission_hooks', 'clockgrove.world_modes',
        'clockgrove.world_offers', 'clockgrove.offer_presentations', 'clockgrove.actor_reply_shadow',
        'clockgrove.ingestion_requests', 'clockgrove.ingestion_events',
        'clockgrove.authoring_workflows', 'clockgrove.authoring_workflow_transitions', 'clockgrove.authoring_workflow_events',
        'clockgrove.ingestion_deletions', 'clockgrove.artifact_tombstones',
        'clockgrove.ingestion_chunks', 'clockgrove.rule_firings', 'clockgrove.rule_pass_cursors',
        'clockgrove.player_attempt_words', 'clockgrove.player_history', 'clockgrove.member_feed_cursors', 'clockgrove.owner_placements', 'clockgrove.waiting_acts', 'clockgrove.media_items',
        'clockgrove.media_consents', 'clockgrove.media_uploads', 'clockgrove.turn_choices'
      ) THEN 0 ELSE 1 END;
      IF own_rows <> expected_rows THEN
        RAISE EXCEPTION 'hostile tenant context saw % rows in %', own_rows, table_name;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

DO $$
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  IF (SELECT count(*) FROM clockgrove.living_reports) <> 1
     OR (SELECT array_agg(words) FROM clockgrove.living_report_words) IS DISTINCT FROM ARRAY['words-a'] THEN
    RAISE EXCEPTION 'report visibility did not match tenant and full ceiling';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["operator_evidence"]}');
  IF (SELECT count(*) FROM clockgrove.living_reports) <> 1
     OR EXISTS (SELECT FROM clockgrove.living_report_words) THEN
    RAISE EXCEPTION 'report words require conversation access';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["conversation"]}');
  IF EXISTS (SELECT FROM clockgrove.living_reports) OR EXISTS (SELECT FROM clockgrove.living_report_words) THEN
    RAISE EXCEPTION 'both report tables require operator evidence access';
  END IF;
END;
$$;

-- Tenant, principal and ceiling values that match nothing must see nothing, and never fail.
DO $$
DECLARE
  hostile text;
  table_name text;
  visible bigint;
  tables text[] := ARRAY(
    SELECT format('%I.%I', surface.schema_name, surface.table_name)
      FROM pg_temp.attack_surface AS surface
     WHERE surface.runtime_privilege <> 'none'
     ORDER BY surface.schema_name, surface.table_name
  );
BEGIN
  FOREACH hostile IN ARRAY ARRAY[
    '',
    ''' OR 1=1 --',
    'tenant-a''--',
    '%',
    'tenant-%',
    'tenant-_',
    '*',
    '(SELECT ''tenant-a'')',
    'tenant-a,tenant-b',
    'tenant-a tenant-b',
    'tenant-a/*',
    'tenant-a' || chr(160),
    'tenant-a' || chr(65279),
    'tenant-a' || E'\n',
    'tenant-a' || E'\t',
    '{tenant-a}',
    'tenant-a' || repeat(' ', 100000),
    repeat('x', 1000000)
  ] LOOP
    -- Hostile tenant, real principal.
    PERFORM pg_temp.act_as(hostile, 'principal-a');
    FOREACH table_name IN ARRAY tables LOOP
      EXECUTE format('SELECT count(*) FROM %s', table_name) INTO visible;
      IF visible <> 0 THEN
        RAISE EXCEPTION 'unmatched hostile tenant read % rows from %', visible, table_name;
      END IF;
    END LOOP;
    -- Real tenant, hostile principal.
    PERFORM set_config('app.tenant_id', 'tenant-a', true);
    PERFORM set_config('app.principal_id', hostile, true);
    FOREACH table_name IN ARRAY tables LOOP
      EXECUTE format('SELECT count(*) FROM %s', table_name) INTO visible;
      IF visible <> 0 THEN
        RAISE EXCEPTION 'unmatched hostile principal read % rows from %', visible, table_name;
      END IF;
    END LOOP;
  END LOOP;

  -- A principal of another tenant has no authority in this one, in either direction.
  FOREACH hostile IN ARRAY ARRAY['tenant-a:principal-b', 'tenant-b:principal-a'] LOOP
    PERFORM set_config('app.tenant_id', split_part(hostile, ':', 1), true);
    PERFORM set_config('app.principal_id', split_part(hostile, ':', 2), true);
    FOREACH table_name IN ARRAY tables LOOP
      EXECUTE format('SELECT count(*) FROM %s', table_name) INTO visible;
      IF visible <> 0 THEN
        RAISE EXCEPTION '% read % rows from %', hostile, visible, table_name;
      END IF;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.tenant_id', 'tenant-a', true);

  -- Malformed, ambiguous or oversized privacy ceilings fail closed.
  PERFORM set_config('app.principal_id', 'principal-a', true);
  FOREACH hostile IN ARRAY ARRAY[
    '{"version":1,"allowedCategories":["public_scene"],"extra":true}',
    '{"version":"1","allowedCategories":["public_scene"]}',
    '{"version":2,"allowedCategories":["public_scene"]}',
    '{"allowedCategories":["public_scene"]}',
    '["public_scene"]',
    '"public_scene"',
    'public_scene',
    'null',
    '{',
    '{"version":1,"allowedCategories":["public_scene"]}garbage',
    '{"version":1,"allowedCategories":["public_scene'' OR ''1''=''1"]}',
    '{"version":1,"allowedCategories":[["public_scene"]]}',
    '{"version":1,"allowedCategories":{"public_scene":true}}',
    '{"version":1,"allowedCategories":["PUBLIC_SCENE"]}',
    '{"version":1,"allowedCategories":["public_scene ", "conversation"]}',
    '{"version":1,"allowedCategories":["public_scene' || chr(8203) || '"]}',
    '{"version":1,"allowedCategories":["public' || chr(8208) || 'scene"]}',
    '{"version":1,"allowedCategories":["public_scene",null]}',
    '{"version":1,"allowedCategories":["public_scene",1]}',
    '{"version":1,"allowedCategories":["*"]}',
    '{"version":1,"allowedCategories":["public_scene","public_scene"]}',
    '{"version":1,"allowedCategories":[' ||
      (SELECT string_agg('"public_scene"', ',') FROM generate_series(1, 50000)) || ']}',
    repeat('[', 100000) || repeat(']', 100000),
    '{"version":1,"allowedCategories":["' || repeat('p', 1000000) || '"]}'
  ] LOOP
    PERFORM set_config('app.privacy_ceiling', hostile, true);
    SELECT count(*) INTO visible FROM clockgrove.events;
    IF visible <> 0 THEN
      RAISE EXCEPTION 'hostile privacy ceiling % granted % events', left(hostile, 60), visible;
    END IF;
    SELECT count(*) INTO visible FROM clockgrove.event_dispatches;
    IF visible <> 0 THEN
      RAISE EXCEPTION 'hostile privacy ceiling granted dispatches';
    END IF;
  END LOOP;
END;
$$;

-- Errors and refusals reveal nothing about another tenant. A refusal for an identifier that exists
-- in another tenant is indistinguishable from one for an identifier that does not exist.
DO $$
DECLARE
  statements text[] := ARRAY[
    $q$INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes, target_address, status) VALUES ('tenant-b', 'command-b', 'x', '\x00', '{}', 'pending')$q$,
    $q$INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes, target_address, status) VALUES ('tenant-b', 'command-unknown', 'x', '\x00', '{}', 'pending')$q$,
    $q$INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('tenant-b', 'x')$q$,
    $q$INSERT INTO clockgrove.tenants (tenant_id, display_name) VALUES ('tenant-unknown', 'x')$q$,
    $q$INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-b', 'principal-b')$q$,
    $q$INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-unknown', 'principal-b')$q$,
    $q$UPDATE clockgrove.worlds SET tenant_id = 'tenant-b' WHERE tenant_id = 'tenant-a'$q$,
    $q$UPDATE clockgrove.worlds SET tenant_id = 'tenant-unknown' WHERE tenant_id = 'tenant-a'$q$,
    $q$UPDATE clockgrove.events SET privacy_class = 'credential' WHERE event_id = 'event-a-public'$q$,
    $q$INSERT INTO clockgrove.events (event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id, stream_sequence, partition_sequence, event_type, schema_version, simulation_time, command_id, correlation_id, privacy_class, payload_hash, attribution, policy_versions, payload, event_bytes) VALUES ('event-forged', 'tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'stream-a', 9, 9, 'X', 2, 0, 'command-a', 'c', 'credential', 'h', '{}', '{}', '{}', '\x00')$q$,
    $q$INSERT INTO clockgrove.events (event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id, stream_sequence, partition_sequence, event_type, schema_version, simulation_time, command_id, correlation_id, privacy_class, payload_hash, attribution, policy_versions, payload, event_bytes) VALUES ('event-forged', 'tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 'stream-b', 9, 9, 'X', 2, 0, 'command-b', 'c', 'public_scene', 'h', '{}', '{}', '{}', '\x00')$q$,
    $q$SELECT tenant_id::integer FROM clockgrove.tenants$q$,
    $q$SELECT event_id::integer FROM clockgrove.events$q$,
    $q$SELECT payload_hash::integer FROM clockgrove.events$q$,
    $q$INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id, attribution, inputs) VALUES ('tenant-b', 'authority:command-b', 'command-b', 'allow', 'world-b', 'timeline-b', 'a', '{"causalRootActionId":"a"}', '{}')$q$,
    $q$INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id, attribution, inputs) VALUES ('tenant-b', 'authority:command-unknown', 'command-unknown', 'allow', 'world-b', 'timeline-b', 'a', '{"causalRootActionId":"a"}', '{}')$q$
  ];
  expected_state text[] := ARRAY[
    '42501', '42501', '42501', '42501', '42501', '42501', '42501', '42501', '42501',
    '42501', '42501', '22P02', '22P02', '22P02', '42501', '42501'
  ];
  states text[] := '{}';
  messages text[] := '{}';
  statement text;
  captured_state text;
  captured_message text;
  captured_detail text;
  captured_hint text;
  foreign_token text;
  index integer := 0;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene","conversation"]}');
  FOREACH statement IN ARRAY statements LOOP
    index := index + 1;
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'attack statement % unexpectedly succeeded', index USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN SQLSTATE 'XX999' THEN RAISE;
      WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS captured_detail = PG_EXCEPTION_DETAIL,
                                captured_hint = PG_EXCEPTION_HINT;
        captured_state := SQLSTATE;
        captured_message := SQLERRM;
    END;
    IF captured_state <> expected_state[index] THEN
      RAISE EXCEPTION 'attack statement % failed with %, expected %',
        index, captured_state, expected_state[index];
    END IF;
    -- Message, detail and hint are what a client receives. The statement text itself is the
    -- attacker's own input, so only the server's wording is inspected.
    FOREACH foreign_token IN ARRAY ARRAY[
      'tenant-b', 'principal-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 'stream-b',
      'command-b', 'event-b', 'hash-b', 'Tenant B'
    ] LOOP
      IF position(foreign_token IN coalesce(captured_message, '') || ' '
           || coalesce(captured_detail, '') || ' ' || coalesce(captured_hint, '')) > 0 THEN
        RAISE EXCEPTION 'error for attack statement % mentions another tenant: %',
          index, captured_message;
      END IF;
    END LOOP;
    states := states || captured_state;
    messages := messages || captured_message;
  END LOOP;
  -- Existing and unknown foreign identifiers draw the same refusal.
  FOREACH index IN ARRAY ARRAY[1, 3, 5, 7, 15] LOOP
    IF states[index] IS DISTINCT FROM states[index + 1]
       OR messages[index] IS DISTINCT FROM messages[index + 1] THEN
      RAISE EXCEPTION 'refusal % differs for existing and unknown foreign identifiers', index;
    END IF;
  END LOOP;
END;
$$;

-- Hidden rows are never evaluated, so they cannot raise errors or feed a leaky function.
DO $$
DECLARE
  seen text;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}');
  PERFORM 1 / CASE WHEN tenant_id = 'tenant-b' THEN 0 ELSE 1 END FROM clockgrove.tenants;
  PERFORM 1 / CASE WHEN tenant_id = 'tenant-b' THEN 0 ELSE 1 END FROM clockgrove.events;
  PERFORM 1 / CASE WHEN event_id = 'event-a-private' THEN 0 ELSE 1 END FROM clockgrove.events;

  PERFORM set_config('attack.seen', '', true);
  PERFORM count(*) FROM clockgrove.tenants WHERE pg_temp.leak(tenant_id);
  PERFORM count(*) FROM clockgrove.worlds WHERE pg_temp.leak(world_id);
  PERFORM count(*) FROM clockgrove.command_receipts WHERE pg_temp.leak(command_id);
  PERFORM count(*) FROM clockgrove.authority_decisions WHERE pg_temp.leak(authority_decision_id);
  PERFORM count(*) FROM clockgrove.events WHERE pg_temp.leak(event_id);
  PERFORM count(*) FROM clockgrove.events WHERE pg_temp.leak(payload_hash);
  seen := current_setting('attack.seen');
  IF seen = '' OR seen ~ '(tenant-b|world-b|command-b|event-b|hash-event-b|event-a-private|hash-event-a-private)' THEN
    RAISE EXCEPTION 'non-leakproof function observed hidden rows: %', seen;
  END IF;
END;
$$;

-- Identifiers are scoped by tenant. Reusing an event ID that belongs to another tenant must succeed
-- exactly as for an unused ID: a refusal would tell this tenant that the other one exists and
-- what it called its events.
DO $$
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}');
  BEGIN
    INSERT INTO clockgrove.events (
      event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
      stream_sequence, partition_sequence, event_type, schema_version, simulation_time,
      command_id, correlation_id, privacy_class, payload_hash, attribution, policy_versions,
      payload, event_bytes
    ) VALUES (
      'event-b-public', 'tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a',
      'stream-a', 9, 9, 'X', 2, 0, 'command-a', 'c', 'public_scene', 'h', '{}', '{}', '{}',
      '\x00'
    );
    RAISE EXCEPTION 'rollback' USING ERRCODE = 'XX998';
  EXCEPTION
    WHEN SQLSTATE 'XX998' THEN NULL;
  END;
END;
$$;

-- One version each: a journal event the policy admits is refused at any version but 2, by
-- events_schema_version_check.
DO $$
DECLARE
  refused text;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}');
  BEGIN
    INSERT INTO clockgrove.events (
      event_id, tenant_id, world_id, timeline_id, partition_id, space_id, stream_id,
      stream_sequence, partition_sequence, event_type, schema_version, simulation_time,
      command_id, correlation_id, privacy_class, payload_hash, attribution, policy_versions,
      payload, event_bytes
    ) VALUES (
      'event-version-1', 'tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a',
      'stream-a', 9, 9, 'X', 1, 0, 'command-a', 'c', 'public_scene', 'h', '{}', '{}', '{}',
      '\x00'
    );
    RAISE EXCEPTION 'journal event at version 1 inserted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS refused = CONSTRAINT_NAME;
    IF refused <> 'events_schema_version_check' THEN
      RAISE EXCEPTION 'journal event at version 1 refused by %, not its version check', refused;
    END IF;
  END;
END;
$$;

-- Cross-tenant UPDATE and DELETE. Rows the policy hides match no statement; moving a row into
-- another tenant is refused. Both are committed, then every tenant is proven byte-identical.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
DECLARE
  statement text;
  affected bigint;
BEGIN
  FOREACH statement IN ARRAY ARRAY[
    $q$UPDATE clockgrove.tenants SET display_name = 'taken over' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.tenant_principals SET principal_id = 'principal-a' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.worlds SET lifecycle_status = 'archived' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.timelines SET state = 'archived' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.timeline_partitions SET head_sequence = 999 WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.streams SET current_sequence = 999 WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.command_receipts SET status = 'rejected' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.partition_states SET revision = 999 WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.partition_states SET clock_admitted_horizon = 999, clock_owner_generation = 999, clock_owner_id = 'foreign-owner' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.partition_states SET clock_policy = '["record", []]'::jsonb WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.partition_schedules SET status = 'done', completed_by_command_id = 'x' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.tenants SET display_name = 'taken over' WHERE tenant_id <> 'tenant-a'$q$,
    $q$UPDATE clockgrove.artifact_data_keys SET kek_id = 'kek-forged' WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.partition_state_rows WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.partition_state_rows WHERE tenant_id <> 'tenant-a'$q$,
    $q$DELETE FROM clockgrove.clock_admissions WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.clock_admissions WHERE tenant_id <> 'tenant-a'$q$,
    $q$DELETE FROM clockgrove.media_items WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.media_items WHERE principal_id <> 'principal-a'$q$,
    $q$DELETE FROM clockgrove.media_consents WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.media_uploads WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.streams WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.timelines WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.worlds WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.tenant_principals WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.tenants WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.tenants WHERE tenant_id <> 'tenant-a'$q$
  ] LOOP
    EXECUTE statement;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN
      RAISE EXCEPTION 'cross-tenant statement affected % rows: %', affected, statement;
    END IF;
  END LOOP;

  -- Committed journal rows are append-only for the runtime role: UPDATE and DELETE of events,
  -- dispatch intent, decisions, artifacts and snapshots, and DELETE of receipts, are refused before
  -- any row is chosen. Data keys may only be rewrapped (kek_id, wrapped_key), never relabelled or
  -- deleted.
  FOREACH statement IN ARRAY ARRAY[
    $q$UPDATE clockgrove.events SET payload_hash = 'forged' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.events SET payload_hash = 'forged' WHERE event_id = 'event-b-public'$q$,
    $q$UPDATE clockgrove.event_dispatches SET status = 'delivered' WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.authority_decisions SET reason_code = 'forged' WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.event_dispatches WHERE tenant_id <> 'tenant-a'$q$,
    $q$UPDATE clockgrove.partition_state_rows SET value = '[]' WHERE tenant_id = 'tenant-a'$q$,
    $q$DELETE FROM clockgrove.events WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.events WHERE event_id = 'event-b-public'$q$,
    $q$DELETE FROM clockgrove.command_receipts WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.authority_decisions WHERE tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.artifact_references SET content_hash = content_hash WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.artifact_references WHERE tenant_id <> 'tenant-a'$q$,
    $q$DELETE FROM clockgrove.snapshots WHERE tenant_id <> 'tenant-a'$q$,
    $q$UPDATE clockgrove.artifact_data_keys SET privacy_class = 'conversation'$q$,
    $q$UPDATE clockgrove.artifact_data_keys SET key_version = 2$q$,
    $q$DELETE FROM clockgrove.artifact_data_keys WHERE tenant_id = 'tenant-b'$q$,
    $q$DELETE FROM clockgrove.artifact_data_keys$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'append-only journal statement was allowed: %', statement
        USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Moving rows into another tenant is refused, even by a statement that needs no SELECT rights.
  FOREACH statement IN ARRAY ARRAY[
    $q$UPDATE clockgrove.worlds SET tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.command_receipts SET tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.events SET tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.tenant_principals SET tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.tenants SET tenant_id = 'tenant-b'$q$,
    $q$UPDATE clockgrove.artifact_data_keys SET tenant_id = 'tenant-b'$q$,
    $q$INSERT INTO clockgrove.authority_decisions SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(source) || '{"tenant_id":"tenant-b"}')).* FROM clockgrove.authority_decisions AS source$q$,
    $q$INSERT INTO clockgrove.partition_state_rows SELECT 'tenant-b', 'timeline-b', 'partition-b', collection, 'forged', value FROM clockgrove.partition_state_rows$q$,
    $q$INSERT INTO clockgrove.artifact_data_keys SELECT (jsonb_populate_record(NULL::clockgrove.artifact_data_keys, to_jsonb(source) || '{"tenant_id":"tenant-b"}')).* FROM clockgrove.artifact_data_keys AS source$q$,
    $q$INSERT INTO clockgrove.artifact_references SELECT (jsonb_populate_record(NULL::clockgrove.artifact_references, to_jsonb(source) || '{"tenant_id":"tenant-b"}')).* FROM clockgrove.artifact_references AS source$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'tenant-moving statement unexpectedly succeeded: %', statement
        USING ERRCODE = 'XX999';
    EXCEPTION
      -- Receipt identity, tenant included, is immutable: the receipt guard refuses first.
      WHEN insufficient_privilege OR SQLSTATE 'CG006' THEN NULL;
    END;
  END LOOP;
END;
$$;
COMMIT;

-- World birth tables. The runtime role may only append to them (and advance provisioning cases), so
-- cross-tenant UPDATE and DELETE are refused or reach no rows, a row copied or moved into another
-- tenant is refused, and nothing is deletable.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
DECLARE
  surface record;
  target text;
  foreign_tenant text;
  affected bigint;
BEGIN
  FOR surface IN
    SELECT schema_name, table_name, runtime_privilege FROM pg_temp.attack_surface
     WHERE runtime_privilege IN ('append_only', 'insert_update')
     ORDER BY schema_name, table_name
  LOOP
    target := format('%I.%I', surface.schema_name, surface.table_name);
    FOREACH foreign_tenant IN ARRAY ARRAY['tenant-b', 'tenant-a%'] LOOP
      IF surface.runtime_privilege = 'insert_update' THEN
        EXECUTE format('UPDATE %s SET tenant_id = tenant_id WHERE tenant_id = %L', target, foreign_tenant);
        GET DIAGNOSTICS affected = ROW_COUNT;
        IF affected <> 0 THEN
          RAISE EXCEPTION 'cross-tenant UPDATE reached % rows of %', affected, target;
        END IF;
      ELSE
        BEGIN
          EXECUTE format('UPDATE %s SET tenant_id = tenant_id WHERE tenant_id = %L', target, foreign_tenant);
          RAISE EXCEPTION 'append-only table % accepted an UPDATE', target USING ERRCODE = 'XX999';
        EXCEPTION
          WHEN insufficient_privilege THEN NULL;
        END;
      END IF;
      BEGIN
        EXECUTE format('DELETE FROM %s WHERE tenant_id = %L', target, foreign_tenant);
        RAISE EXCEPTION 'table % accepted a DELETE', target USING ERRCODE = 'XX999';
      EXCEPTION
        WHEN insufficient_privilege THEN NULL;
      END;
      -- A copy of this tenant's own row, re-keyed to another tenant, is refused.
      BEGIN
        EXECUTE format(
          $q$INSERT INTO %1$s
             SELECT (jsonb_populate_record(
               NULL::%1$s, to_jsonb(source) || jsonb_build_object('tenant_id', %2$L::text)
             )).*
             FROM %1$s AS source WHERE tenant_id = 'tenant-a'$q$,
          target, foreign_tenant
        );
        RAISE EXCEPTION 'cross-tenant INSERT into % succeeded', target USING ERRCODE = 'XX999';
      EXCEPTION
        WHEN insufficient_privilege THEN NULL;
      END;
      -- Moving a visible row into another tenant is refused (by the privilege, the policy check, or
      -- for provisioning cases the immutable-identity trigger).
      -- Only the world's system principal can update the scoped rows below.
      BEGIN
        EXECUTE format('UPDATE %s SET tenant_id = %L', target, foreign_tenant);
        GET DIAGNOSTICS affected = ROW_COUNT;
        IF target IN ('clockgrove.perception_cursors', 'clockgrove.actor_beliefs', 'clockgrove.graph_edges',
                      'clockgrove.actor_relationships', 'clockgrove.consolidation_jobs', 'clockgrove.rule_firings', 'clockgrove.rule_pass_cursors', 'clockgrove.owner_placements', 'clockgrove.waiting_acts')
           AND affected = 0 THEN
          RAISE EXCEPTION 'no world-principal row reachable' USING ERRCODE = 'insufficient_privilege';
        END IF;
        RAISE EXCEPTION 'tenant-moving UPDATE of % succeeded', target USING ERRCODE = 'XX999';
      EXCEPTION
        WHEN insufficient_privilege OR SQLSTATE 'CG006' THEN NULL;
      END;
    END LOOP;
  END LOOP;
END;
$$;
COMMIT;

-- Transaction-local authorization does not survive COMMIT: the pooled connection holds no
-- authority and reads nothing between transactions.
DO $$
DECLARE
  surface record;
  visible bigint;
BEGIN
  IF nullif(current_setting('app.tenant_id', true), '') IS NOT NULL
     OR nullif(current_setting('app.principal_id', true), '') IS NOT NULL
     OR nullif(current_setting('app.privacy_ceiling', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'transaction-local authorization leaked after commit';
  END IF;
  FOR surface IN
    SELECT schema_name, table_name FROM pg_temp.attack_surface WHERE runtime_privilege <> 'none'
  LOOP
    EXECUTE format('SELECT count(*) FROM %I.%I', surface.schema_name, surface.table_name)
      INTO visible;
    IF visible <> 0 THEN
      RAISE EXCEPTION 'authority remained after commit: % rows of %.%',
        visible, surface.schema_name, surface.table_name;
    END IF;
  END LOOP;
END;
$$;

-- Every context sees only its own birth rows, and a blind provisioning-case UPDATE reaches exactly
-- those rows. A non-member principal, another tenant's principal and an unknown tenant reach none.
BEGIN;
DO $$
DECLARE
  context record;
  surface record;
  target text;
  visible bigint;
  expected bigint;
  affected bigint;
BEGIN
  FOR context IN
    SELECT * FROM (VALUES
      ('tenant-a', 'principal-a', true),
      ('tenant-a', 'principal-b', false),
      ('tenant-b', 'principal-a', false),
      ('tenant-unknown', 'principal-a', false),
      ('tenant-a%', 'principal-a', true)
    ) AS contexts (tenant_id, principal_id, member)
  LOOP
    PERFORM pg_temp.act_as(context.tenant_id, context.principal_id);
    FOR surface IN
      SELECT schema_name, table_name, runtime_privilege FROM pg_temp.attack_surface
       WHERE runtime_privilege IN ('append_only', 'insert_update')
       ORDER BY schema_name, table_name
    LOOP
      target := format('%I.%I', surface.schema_name, surface.table_name);
      -- These tables have rows from the original fixture, but none from the hostile fixture.
      IF target IN ('clockgrove.actor_beliefs', 'clockgrove.actor_relationships', 'clockgrove.consolidation_jobs', 'clockgrove.graph_nodes',
                    'clockgrove.graph_edges', 'clockgrove.graph_evidence', 'clockgrove.rule_firings',
                    'clockgrove.rule_pass_cursors', 'clockgrove.member_feed_cursors', 'clockgrove.owner_placements')
         AND context.tenant_id <> 'tenant-a' THEN
        expected := 0;
      ELSIF target IN ('clockgrove.graph_nodes', 'clockgrove.graph_edges') THEN
        -- space-a, and object-a and the four seeded actors located in it.
        expected := CASE WHEN NOT context.member THEN 0 WHEN target = 'clockgrove.graph_nodes' THEN 6 ELSE 5 END;
      ELSE
        expected := CASE WHEN context.member THEN 1 ELSE 0 END;
      END IF;
      EXECUTE format('SELECT count(*) FROM %s', target) INTO visible;
      IF visible <> expected THEN
        RAISE EXCEPTION 'context % read % rows of %, expected %',
          context::text, visible, target, expected;
      END IF;
      IF surface.runtime_privilege = 'insert_update' THEN
        BEGIN
          IF target = 'clockgrove.graph_edges' THEN
            EXECUTE format('UPDATE %s SET valid_to = valid_to', target);
          ELSIF target = 'clockgrove.member_feed_cursors' THEN
            EXECUTE format('UPDATE %s SET journal_position = journal_position', target);
          ELSIF target = 'clockgrove.owner_placements' THEN
            EXECUTE format('UPDATE %s SET seat = seat', target);
          ELSIF target = 'clockgrove.rule_firings' THEN
            EXECUTE format('UPDATE %s SET settled_at = settled_at', target);
          ELSE
            EXECUTE format('UPDATE %s SET updated_at = DEFAULT', target);
          END IF;
          GET DIAGNOSTICS affected = ROW_COUNT;
          -- UPDATE of these tables is restricted to the world's system principal.
          IF affected <> (CASE WHEN target IN ('clockgrove.perception_cursors', 'clockgrove.actor_beliefs',
                                               'clockgrove.actor_relationships', 'clockgrove.graph_edges', 'clockgrove.consolidation_jobs',
                                               'clockgrove.rule_firings', 'clockgrove.rule_pass_cursors', 'clockgrove.owner_placements')
                            THEN 0 ELSE expected END) THEN
            RAISE EXCEPTION 'blind UPDATE of % as % reached % rows, expected %',
              target, context::text, affected, expected;
          END IF;
          RAISE EXCEPTION 'rollback' USING ERRCODE = 'XX998';
        EXCEPTION
          WHEN SQLSTATE 'XX998' THEN NULL;
        END;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;
COMMIT;

-- Tables the runtime role has no privilege on hold real fixture rows. In a tenant context, a hostile
-- tenant context and a foreign tenant context, it can neither read nor write any of them.
BEGIN;
DO $$
DECLARE
  tenant text;
  surface record;
  target text;
  first_column name;
  statement text;
BEGIN
  FOREACH tenant IN ARRAY ARRAY['tenant-a', 'tenant-b', 'tenant-a%'] LOOP
    PERFORM pg_temp.act_as(tenant, 'principal-a');
    FOR surface IN
      SELECT schema_name, table_name FROM pg_temp.attack_surface
       WHERE runtime_privilege = 'none' ORDER BY schema_name, table_name
    LOOP
      target := format('%I.%I', surface.schema_name, surface.table_name);
      first_column := (
        SELECT attribute.attname FROM pg_attribute AS attribute
          JOIN pg_class AS class ON class.oid = attribute.attrelid
          JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
         WHERE namespace.nspname = surface.schema_name AND class.relname = surface.table_name
           -- An identity column refuses any update before the privilege check.
           AND attribute.attnum > 0 AND attribute.attidentity = '' AND NOT attribute.attisdropped
         ORDER BY attribute.attnum LIMIT 1
      );
      FOREACH statement IN ARRAY ARRAY[
        format('SELECT count(*) FROM %s', target),
        format('INSERT INTO %s DEFAULT VALUES', target),
        format('UPDATE %s SET %I = %I', target, first_column, first_column),
        format('DELETE FROM %s', target),
        format('TRUNCATE %s', target)
      ] LOOP
        BEGIN
          EXECUTE statement;
          RAISE EXCEPTION 'runtime role was allowed: %', statement USING ERRCODE = 'XX999';
        EXCEPTION
          WHEN insufficient_privilege THEN NULL;
        END;
      END LOOP;
    END LOOP;
  END LOOP;
END;
$$;
COMMIT;

-- Statements without a WHERE clause need no SELECT rights, so only the UPDATE and DELETE policies
-- decide which rows they reach. Each context must touch exactly its own readable rows, or none; where world birth rows
-- block the deletion, only the scratch tenant proves the exact DELETE count.
-- A subtransaction rolls each attempt back so the next one starts from the same data.
DO $$
DECLARE
  contexts jsonb := '[
    {"tenant":"tenant-a","principal":"principal-a","member":true,"categories":["public_scene","private_cognition","conversation","credential","operator_evidence"],"deleteAll":true},
    {"tenant":"scratch-victim","principal":"principal-a","member":true,"categories":["public_scene","private_cognition","conversation","credential","operator_evidence"],"deleteAll":true},
    {"tenant":"tenant-a","principal":"principal-a","member":true,"categories":["public_scene"],"deleteAll":false},
    {"tenant":"tenant-a","principal":"principal-a","member":true,"categories":["conversation"],"deleteAll":false},
    {"tenant":"tenant-a","principal":"principal-a","member":true,"categories":[],"deleteAll":false},
    {"tenant":"tenant-a","principal":"principal-b","member":false,"categories":["public_scene","private_cognition","conversation","credential","operator_evidence"],"deleteAll":true},
    {"tenant":"tenant-unknown","principal":"principal-a","member":false,"categories":["public_scene","private_cognition","conversation","credential","operator_evidence"],"deleteAll":true}
  ]';
  -- Children first, so a context that may delete everything satisfies foreign keys.
  tables text[] := ARRAY[
    'event_dispatches', 'snapshots', 'artifact_references', 'artifact_data_keys', 'events',
    'command_receipts', 'authority_decisions', 'streams', 'timeline_partitions', 'timelines', 'worlds',
    'tenant_principals', 'tenants'
  ];
  -- The runtime role may not UPDATE these, nor DELETE from these, command_receipts or data keys.
  append_only_tables text[] := ARRAY[
    'event_dispatches', 'events', 'authority_decisions', 'artifact_references', 'snapshots'
  ];
  -- The timeline UPDATE probes row visibility. Branch archive is a separate live-authorized operation.
  assignments jsonb := '{
    "tenants":"display_name = ''x''",
    "tenant_principals":"created_at = DEFAULT",
    "worlds":"lifecycle_status = ''archived''",
    "timelines":"state = state",
    "timeline_partitions":"head_sequence = 5",
    "streams":"current_sequence = 5",
    "command_receipts":"result = ''{}''",
    "authority_decisions":"reason_code = ''forged''",
    "events":"payload_hash = ''forged''",
    "event_dispatches":"attempts = 0",
    "artifact_references":"byte_length = 0",
    "artifact_data_keys":"kek_id = kek_id",
    "snapshots":"state_hash = state_hash"
  }';
  privacy_tables text[] := ARRAY[
    'events', 'event_dispatches', 'artifact_references', 'artifact_data_keys', 'snapshots'
  ];
  -- Rows that surviving world birth or journal rows (events, receipts, decisions) still reference.
  referenced_tables text[] := ARRAY['streams', 'timeline_partitions', 'timelines', 'worlds'];
  context jsonb;
  table_name text;
  categories text[];
  expected bigint;
  affected bigint;
BEGIN
  FOR context IN SELECT value FROM jsonb_array_elements(contexts) LOOP
    categories := ARRAY(SELECT jsonb_array_elements_text(context->'categories'));
    PERFORM set_config('app.tenant_id', context->>'tenant', true);
    PERFORM set_config('app.principal_id', context->>'principal', true);
    PERFORM set_config(
      'app.privacy_ceiling',
      jsonb_build_object('version', 1, 'allowedCategories', context->'categories')::text,
      true
    );
    FOREACH table_name IN ARRAY tables LOOP
      -- Rows this context may legitimately reach, counted by the stored tenant and category.
      IF (context->>'member')::boolean THEN
        IF table_name = ANY (privacy_tables) THEN
          EXECUTE format(
            'SELECT count(*) FROM clockgrove.%I WHERE tenant_id = %L AND privacy_class = ANY (%L)',
            table_name, context->>'tenant', categories
          ) INTO expected;
        ELSE
          EXECUTE format(
            'SELECT count(*) FROM clockgrove.%I WHERE tenant_id = %L', table_name, context->>'tenant'
          ) INTO expected;
        END IF;
      ELSE
        expected := 0;
      END IF;
      BEGIN
        EXECUTE format('UPDATE clockgrove.%I SET %s', table_name, assignments->>table_name);
        GET DIAGNOSTICS affected = ROW_COUNT;
        IF table_name = ANY (append_only_tables) THEN
          RAISE EXCEPTION 'blind UPDATE of append-only % was allowed', table_name
            USING ERRCODE = 'XX999';
        END IF;
        IF affected <> expected THEN
          RAISE EXCEPTION 'blind UPDATE of % as % reached % rows, expected %',
            table_name, context::text, affected, expected;
        END IF;
        RAISE EXCEPTION 'rollback' USING ERRCODE = 'XX998';
      EXCEPTION
        WHEN SQLSTATE 'XX998' THEN NULL;
        WHEN insufficient_privilege THEN
          IF NOT table_name = ANY (append_only_tables) THEN RAISE; END IF;
        -- Every reachable receipt is terminal, so the receipt guard refuses the first one.
        WHEN SQLSTATE 'CG006' THEN
          IF table_name <> 'command_receipts' OR expected = 0 THEN RAISE; END IF;
      END;
    END LOOP;
    -- Every context except the privacy-limited ones may delete all of its rows.
    BEGIN
      FOREACH table_name IN ARRAY tables LOOP
        CONTINUE WHEN NOT (context->>'deleteAll')::boolean
          AND NOT table_name = ANY (privacy_tables);
        CONTINUE WHEN table_name IN ('tenant_principals', 'tenants')
          AND (context->>'member')::boolean;
        IF table_name = ANY (append_only_tables)
           OR table_name IN ('command_receipts', 'artifact_data_keys') THEN
          BEGIN
            EXECUTE format('DELETE FROM clockgrove.%I', table_name);
            RAISE EXCEPTION 'blind DELETE from append-only % was allowed', table_name
              USING ERRCODE = 'XX999';
          EXCEPTION
            WHEN insufficient_privilege THEN NULL;
          END;
          CONTINUE;
        END IF;
        IF (context->>'member')::boolean THEN
          IF table_name = ANY (privacy_tables) THEN
            EXECUTE format(
              'SELECT count(*) FROM clockgrove.%I WHERE tenant_id = %L AND privacy_class = ANY (%L)',
              table_name, context->>'tenant', categories
            ) INTO expected;
          ELSE
            EXECUTE format(
              'SELECT count(*) FROM clockgrove.%I WHERE tenant_id = %L',
              table_name, context->>'tenant'
            ) INTO expected;
          END IF;
        ELSE
          expected := 0;
        END IF;
        IF expected > 0 AND table_name = ANY (referenced_tables)
           AND context->>'tenant' <> 'scratch-victim' THEN
          -- World birth or journal rows reference these and the runtime role cannot delete them, so
          -- the foreign key stops the statement. The scratch tenant has no dependants and is counted
          -- exactly.
          BEGIN
            EXECUTE format('DELETE FROM clockgrove.%I', table_name);
            RAISE EXCEPTION 'blind DELETE from % ignored its dependants as %', table_name, context::text
              USING ERRCODE = 'XX999';
          EXCEPTION
            WHEN foreign_key_violation THEN NULL;
          END;
          CONTINUE;
        END IF;
        EXECUTE format('DELETE FROM clockgrove.%I', table_name);
        GET DIAGNOSTICS affected = ROW_COUNT;
        IF affected <> expected THEN
          RAISE EXCEPTION 'blind DELETE from % as % reached % rows, expected %',
            table_name, context::text, affected, expected;
        END IF;
      END LOOP;
      RAISE EXCEPTION 'rollback' USING ERRCODE = 'XX998';
    EXCEPTION
      WHEN SQLSTATE 'XX998' THEN NULL;
    END;
  END LOOP;
END;
$$;

-- Unscoped statements from a hostile-looking tenant that shares the principal change only its own
-- rows. These are committed on purpose: they would be the damage if the tenant match were loose.
BEGIN;
SELECT pg_temp.act_as('tenant-a%', 'principal-a');
DO $$
DECLARE
  statement text;
  affected bigint;
BEGIN
  FOREACH statement IN ARRAY ARRAY[
    $q$UPDATE clockgrove.tenants SET display_name = 'overwritten'$q$,
    $q$UPDATE clockgrove.worlds SET lifecycle_status = 'archived'$q$,
    $q$UPDATE clockgrove.timelines SET state = 'archived'$q$,
    $q$UPDATE clockgrove.timeline_partitions SET head_sequence = 5$q$,
    $q$UPDATE clockgrove.streams SET current_sequence = 5$q$
  ] LOOP
    EXECUTE statement;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected > 1 THEN
      RAISE EXCEPTION 'unscoped statement touched % rows: %', affected, statement;
    END IF;
  END LOOP;
  -- Its committed journal rows stay: append-only privileges, the receipt guard and the events that
  -- still reference its stream refuse these.
  FOREACH statement IN ARRAY ARRAY[
    $q$UPDATE clockgrove.command_receipts SET result = '{}'$q$,
    $q$UPDATE clockgrove.events SET payload_hash = 'forged'$q$,
    $q$DELETE FROM clockgrove.event_dispatches$q$,
    $q$DELETE FROM clockgrove.events$q$,
    $q$DELETE FROM clockgrove.command_receipts$q$,
    $q$DELETE FROM clockgrove.authority_decisions$q$,
    $q$DELETE FROM clockgrove.streams$q$,
    $q$DELETE FROM clockgrove.artifact_references$q$,
    $q$DELETE FROM clockgrove.snapshots$q$,
    $q$DELETE FROM clockgrove.artifact_data_keys$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'unscoped journal statement was allowed: %', statement
        USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN insufficient_privilege OR foreign_key_violation OR SQLSTATE 'CG006' THEN NULL;
    END;
  END LOOP;
END;
$$;
COMMIT;

-- The scratch tenant 'scratch%' has no dependants, so its unscoped DELETEs are counted exactly: each
-- reaches the one row of that tenant and nothing of 'scratch-victim', which a LIKE match would add.
-- Its membership row goes before its tenant row, so the tenant row is no longer visible to it.
BEGIN;
SELECT set_config('app.tenant_id', 'scratch%', true);
SELECT set_config('app.principal_id', 'principal-a', true);
DO $$
DECLARE
  statement text;
  expected bigint;
  affected bigint;
BEGIN
  FOR statement, expected IN
    SELECT step->>0, (step->>1)::bigint FROM jsonb_array_elements('[
      ["DELETE FROM clockgrove.timeline_partitions", 1],
      ["DELETE FROM clockgrove.timelines", 1],
      ["DELETE FROM clockgrove.worlds", 1],
      ["SELECT 1", 0],
      ["DELETE FROM clockgrove.tenant_principals", 1],
      ["DELETE FROM clockgrove.tenants", 0]
    ]') AS step
  LOOP
    IF statement = 'SELECT 1' THEN
      IF (SELECT count(*) FROM clockgrove.worlds) <> 0
         OR (SELECT count(*) FROM clockgrove.timelines) <> 0
         OR (SELECT count(*) FROM clockgrove.timeline_partitions) <> 0 THEN
        RAISE EXCEPTION 'unscoped scratch DELETE did not remove its own rows';
      END IF;
      CONTINUE;
    END IF;
    EXECUTE statement;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> expected THEN
      RAISE EXCEPTION 'unscoped scratch statement % reached % rows, expected %',
        statement, affected, expected;
    END IF;
  END LOOP;
END;
$$;
COMMIT;

-- Nothing above changed what either real tenant can read, and the unscoped statements really ran.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
BEGIN
  IF pg_temp.visible_digest() IS DISTINCT FROM
     (SELECT digest FROM attack_digests WHERE label = 'tenant-a') THEN
    RAISE EXCEPTION 'tenant-a data changed during cross-tenant attacks';
  END IF;
  PERFORM set_config('app.tenant_id', 'tenant-b', true);
  PERFORM set_config('app.principal_id', 'principal-b', true);
  IF pg_temp.visible_digest() IS DISTINCT FROM
     (SELECT digest FROM attack_digests WHERE label = 'tenant-b') THEN
    RAISE EXCEPTION 'tenant-b data changed during cross-tenant attacks';
  END IF;
  PERFORM set_config('app.tenant_id', 'tenant-a%', true);
  PERFORM set_config('app.principal_id', 'principal-a', true);
  IF (SELECT count(*) FROM clockgrove.events) <> 1
     OR (SELECT count(*) FROM clockgrove.command_receipts) <> 1
     OR (SELECT count(*) FROM clockgrove.authority_decisions) <> 1 THEN
    RAISE EXCEPTION 'hostile-tenant statements changed its committed journal rows';
  END IF;
  IF (SELECT count(*) FROM clockgrove.tenants) <> 1
     OR (SELECT count(*) FROM clockgrove.worlds) <> 1 THEN
    RAISE EXCEPTION 'hostile-tenant statements changed rows that world birth still references';
  END IF;
  PERFORM set_config('app.tenant_id', 'scratch-victim', true);
  IF (SELECT count(*) FROM clockgrove.worlds) <> 1
     OR (SELECT count(*) FROM clockgrove.timelines) <> 1
     OR (SELECT count(*) FROM clockgrove.timeline_partitions) <> 1 THEN
    RAISE EXCEPTION 'unscoped scratch DELETE reached the other scratch tenant';
  END IF;
END;
$$;
COMMIT;

-- What an act asks before its place (issue 2051): as the runtime role and under the asker's own row
-- security, for the runtime role alone. Each call here is its own transaction, as the Worker sends it.
-- `answers_world_acts` only marks that a database has the function: nobody runs it.
DO $$
DECLARE
  asked record;
  stranger text;
BEGIN
  FOR asked IN SELECT * FROM (VALUES
    ('clockgrove.prepare_world_act(text,text,text,text,text,text,text,bytea,text,text,text,text[])'::regprocedure, 'clockgrove_runtime'),
    ('clockgrove.answers_world_acts()'::regprocedure, NULL)
  ) AS functions(signature, runs) LOOP
    SELECT string_agg(rolname, ', ') INTO stranger FROM pg_roles
     WHERE rolname LIKE 'clockgrove\_%' AND NOT rolsuper AND rolname <> 'clockgrove_migrator'
       AND has_function_privilege(oid, asked.signature, 'EXECUTE') <> (rolname IS NOT DISTINCT FROM asked.runs);
    IF stranger IS NOT NULL OR EXISTS (SELECT 1 FROM pg_proc, aclexplode(coalesce(proacl, acldefault('f', proowner))) AS acl
         WHERE oid = asked.signature AND (acl.grantee = 0 OR prosecdef)) THEN
      RAISE EXCEPTION '% runs for or as another role than %: %', asked.signature,
        coalesce(asked.runs, 'its owner'), coalesce(stranger, 'PUBLIC or its owner');
    END IF;
  END LOOP;
END;
$$;
CREATE TEMP TABLE act_answers (asked text, answer jsonb);
INSERT INTO act_answers SELECT 'own', to_jsonb(a) FROM clockgrove.prepare_world_act(
  'tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'identity-a', 'command-a', NULL, NULL, 'asked', 'judge-own', '{}') a;
DO $$
BEGIN
  IF coalesce(current_setting('app.tenant_id', true), '') || coalesce(current_setting('app.principal_id', true), '')
       || coalesce(current_setting('app.privacy_ceiling', true), '') <> '' OR current_setting('application_name') = 'asked' THEN
    RAISE EXCEPTION 'prepare_world_act left its caller installed after its own transaction';
  END IF;
END;
$$;
INSERT INTO act_answers
SELECT asked, to_jsonb(a) FROM (VALUES
  ('another tenant''s member', 'tenant-b', 'world-b', 'timeline-b', 'space-b', 'principal-a', 'identity-a', 'command-b', NULL, 'command-a'),
  ('nobody', 'tenant-a', 'world-a', 'timeline-a', 'space-a', NULL, 'identity-a', 'command-a', NULL, 'command-a'),
  ('no tenant', NULL, 'world-a', 'timeline-a', 'space-a', 'principal-a', 'identity-a', 'command-a', NULL, 'command-a'),
  ('another tenant''s world', 'tenant-a', 'world-b', 'timeline-b', 'space-b', 'principal-a', 'identity-a', 'command-b', NULL, 'command-b'),
  ('another''s identity', 'tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'identity-b', 'command-a', NULL, NULL),
  ('a needed command', 'tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'identity-a', 'command-none', NULL, 'command-a'),
  ('other bytes', 'tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'identity-a', 'command-a', '\x00'::bytea, NULL),
  ('a judged act', 'tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'identity-a', 'command-none', NULL, NULL)
) AS question(asked, t, w, tl, s, p, e, c, b, n)
CROSS JOIN LATERAL clockgrove.prepare_world_act(t, w, tl, s, p, e, c, b, n, NULL,
  CASE WHEN asked NOT IN ('a needed command', 'other bytes') THEN 'judge-' || asked END, NULL) a;
-- The pack a caller is given is its own world's, whole or by kind, and a stranger is given none.
INSERT INTO act_answers
SELECT 'pack ' || p, to_jsonb(cardinality(a.resource_contents))
  FROM (VALUES ('principal-a'), ('principal-b')) AS caller(p)
 CROSS JOIN LATERAL clockgrove.prepare_world_act(
   'tenant-a', 'world-a', 'timeline-a', 'space-a', p, NULL, 'command-none', NULL, NULL, NULL, NULL, '{}') a;
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
DECLARE
  resources bigint := (SELECT count(*) FROM clockgrove_birth.pack_installations
    JOIN clockgrove_birth.pack_artifact_resources USING (tenant_id, pack_id, pack_version) WHERE world_id = 'world-a');
BEGIN
  PERFORM clockgrove.settle_space_usage('tenant-a', 'world-a', 'timeline-a', 'space-a', 'personal_details', 'judge-a judged act', 0, 0, 0);
  IF resources = 0 OR (SELECT jsonb_object_agg(asked, answer) FROM act_answers WHERE asked LIKE 'pack %')
       IS DISTINCT FROM jsonb_build_object('pack principal-a', resources, 'pack principal-b', NULL) THEN
    RAISE EXCEPTION 'prepare_world_act gave a pack to a stranger, or not all of it to its world';
  END IF;
END;
$$;
COMMIT;
DO $$
DECLARE
  seen record;
  own jsonb := (SELECT jsonb_strip_nulls(answer) FROM act_answers WHERE asked = 'own');
  -- What an act without an answer of its own is told: its place, and never another's receipt.
  undecided jsonb := (SELECT jsonb_strip_nulls(answer) - 'routing_epoch' - 'revision' FROM act_answers WHERE asked = 'other bytes');
  bytes jsonb := to_jsonb(convert_to('command-a', 'UTF8'));
BEGIN
  IF own->>'standing' !~ '^[0-9a-f]{64}$' OR own - 'standing' - 'result' - 'attribution' <> jsonb_build_object(
       'tenant_member', true, 'status', 'committed', 'command_bytes', bytes) THEN
    RAISE EXCEPTION 'prepare_world_act did not answer the caller''s own decided act alone: %', own;
  END IF;
  IF undecided IS DISTINCT FROM jsonb_build_object('tenant_member', true, 'standing', own->'standing',
       'ready', true, 'mode', 'active', 'timeline_kind', 'live',
       'partition_id', 'partition-a', 'space_id', 'space-a', 'stream_id', 'stream-a') THEN
    RAISE EXCEPTION 'prepare_world_act did not place the caller''s own act: %', undecided;
  END IF;
  FOR seen IN SELECT asked, jsonb_strip_nulls(answer) - 'routing_epoch' - 'revision' AS answer
                FROM act_answers WHERE asked NOT IN ('own', 'other bytes') AND asked NOT LIKE 'pack %' LOOP
    IF seen.answer IS DISTINCT FROM (CASE seen.asked
         WHEN 'another tenant''s world' THEN '{"tenant_member":true,"ready":false,"mode":"active","invited_players":false}'::jsonb
         WHEN 'another''s identity' THEN own - 'standing'
         WHEN 'a judged act' THEN undecided || jsonb_build_object('invited_players', true, 'watched_entry', true, 'admission',
           jsonb_build_object('decision', 'admitted', 'principal_id', 'principal-a', 'persona_id', 'persona-a', 'calls', 1))
         WHEN 'a needed command' THEN undecided || jsonb_build_object('needed_status', 'committed', 'needed_command_bytes', bytes)
         ELSE '{"tenant_member":false,"ready":false}'::jsonb END) THEN
      RAISE EXCEPTION 'prepare_world_act told % more than row security does: %', seen.asked, seen.answer;
    END IF;
  END LOOP;
END;
$$;
DROP TABLE act_answers;

-- Clock policy inherits the physical state's forced tenant RLS and exact privileges. The trusted
-- ready-scope resolver is deliberately unavailable to all external identity and read-only roles.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
DECLARE role_name text; constraint_name text;
BEGIN
  -- The world's system principal, not a member: a member sorting first, then removed, changes nothing.
  PERFORM pg_temp.act_as('tenant-a', 'a-first-member');
  INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-a', 'a-first-member');
  IF clockgrove.resolve_ready_clock_principal('tenant-a', 'world-a', 'timeline-a', 'space-a')
       IS DISTINCT FROM 'system:world:world-a' THEN
    RAISE EXCEPTION 'ready scope did not reconstruct the world system principal';
  END IF;
  DELETE FROM clockgrove.tenant_principals WHERE principal_id = 'a-first-member';
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  IF clockgrove.resolve_ready_clock_principal('tenant-a', 'world-a', 'timeline-a', 'space-a')
       IS DISTINCT FROM 'system:world:world-a' THEN
    RAISE EXCEPTION 'removing a member changed the autonomous principal';
  END IF;
  IF clockgrove.resolve_ready_clock_principal('tenant-a', 'world-b', 'timeline-a', 'space-a') IS NOT NULL
     OR clockgrove.resolve_ready_clock_principal('tenant-a', 'world-a', 'timeline-b', 'space-a') IS NOT NULL
     OR clockgrove.resolve_ready_clock_principal('tenant-a', 'world-a', 'timeline-a', 'space-b') IS NOT NULL
     OR clockgrove.resolve_ready_clock_principal('missing', 'world-a', 'timeline-a', 'space-a') IS NOT NULL THEN
    RAISE EXCEPTION 'autonomous principal escaped exact ready scope';
  END IF;
  FOREACH role_name IN ARRAY ARRAY['clockgrove_support', 'clockgrove_backup',
      'clockgrove_management_reader', 'clockgrove_world_reader'] LOOP
    IF has_function_privilege(role_name,
      'clockgrove.resolve_ready_clock_principal(text,text,text,text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'external role can resolve autonomous authority: %', role_name;
    END IF;
  END LOOP;
  BEGIN
    UPDATE clockgrove.partition_states SET clock_policy = '{}'::jsonb
      WHERE tenant_id = 'tenant-a';
    RAISE EXCEPTION 'clock policy allowed a noncanonical node';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS constraint_name = CONSTRAINT_NAME;
    IF constraint_name <> 'partition_states_clock_policy_node' THEN RAISE; END IF;
  END;
  UPDATE clockgrove.worlds SET lifecycle_status = 'archived'
    WHERE tenant_id = 'tenant-a' AND world_id = 'world-a';
  IF clockgrove.resolve_ready_clock_principal('tenant-a', 'world-a', 'timeline-a', 'space-a') IS NOT NULL THEN
    RAISE EXCEPTION 'archived world reconstructed autonomous authority';
  END IF;
END;
$$;
ROLLBACK;

-- Observer world directory (issue 808, 0032): no other principal's memberships leak. Only the world
-- reader may execute observable_world_scopes, so the runtime and every other external role, whatever
-- principal it installs, can list no principal's memberships, and the function returns the scope
-- columns only. Its row filter is exercised as the world reader in
-- apps/runtime/test/world-directory.journey.postgres.test.ts.
BEGIN;
SELECT pg_temp.act_as('tenant-b', 'principal-b');
DO $$
DECLARE role_name text;
BEGIN
  BEGIN
    PERFORM * FROM clockgrove.observable_world_scopes();
    RAISE EXCEPTION 'runtime listed a principal''s world memberships';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  FOREACH role_name IN ARRAY ARRAY['clockgrove_runtime', 'clockgrove_support', 'clockgrove_backup',
      'clockgrove_management_reader'] LOOP
    IF has_function_privilege(role_name, 'clockgrove.observable_world_scopes()', 'EXECUTE') THEN
      RAISE EXCEPTION 'non-reader role can list world memberships: %', role_name;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('clockgrove_world_reader', 'clockgrove.observable_world_scopes()', 'EXECUTE')
     OR (SELECT proargnames FROM pg_proc WHERE oid = 'clockgrove.observable_world_scopes()'::regprocedure)
       IS DISTINCT FROM ARRAY['tenant_id', 'world_id', 'timeline_id', 'space_id'] THEN
    RAISE EXCEPTION 'world directory is not the reader''s scope-only read';
  END IF;
END;
$$;
ROLLBACK;

-- Inspector audit. The runtime role appends only through record_inspector_access, which
-- takes tenant and principal from the installed context. A tenant member may record an allow; a
-- non-member only a deny, under the tenant it asked for if that tenant exists. Without an installed principal, with an
-- invalid decision or reason, or with an oversized ID, nothing is recorded. The function returns
-- nothing, so it cannot read the table.
BEGIN;
DO $$
DECLARE
  attempt record;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  PERFORM clockgrove.record_inspector_access(
    'world-a', 'timeline-a', 'space-a', 'command-a', 'allow', 'served');
  PERFORM clockgrove.record_inspector_access(
    'world-a', 'timeline-a', 'space-a', 'command-b', 'deny', 'runtime-grant-missing');
  PERFORM pg_temp.act_as('tenant-b', 'principal-a');
  PERFORM clockgrove.record_inspector_access(
    'world-b', 'timeline-b', 'space-b', 'command-b', 'deny', 'world-participation-absent');
  -- A denial naming no stored tenant writes nothing and does not fail: the foreign key to tenants
  -- would refuse an insert, so returning here proves no row was attempted.
  PERFORM pg_temp.act_as('tenant-missing', 'principal-a');
  PERFORM clockgrove.record_inspector_access(
    'world-x', 'timeline-x', 'space-x', 'command-x', 'deny', 'world-participation-absent');
  FOR attempt IN
    SELECT * FROM (VALUES
      ('tenant-b', 'principal-a', 'allow', 'served', 'world-b', '42501'),
      ('tenant-missing', 'principal-a', 'allow', 'served', 'world-x', '42501'),
      ('tenant-a%', 'principal-b', 'allow', 'served', 'world-a', '42501'),
      ('tenant-a', '', 'deny', 'runtime-grant-missing', 'world-a', '42501'),
      ('', 'principal-a', 'deny', 'runtime-grant-missing', 'world-a', '42501'),
      ('tenant-a', 'principal-a', 'allow', 'runtime-grant-missing', 'world-a', '23514'),
      ('tenant-a', 'principal-a', 'deny', 'served', 'world-a', '23514'),
      ('tenant-a', 'principal-a', 'grant', 'served', 'world-a', '23514'),
      ('tenant-a', 'principal-a', 'allow', 'served', repeat('w', 1025), '23514'),
      ('tenant-a', 'principal-a', 'allow', 'served', '', '23514'),
      ('tenant-a', 'principal-a', NULL, 'served', 'world-a', '23514')
    ) AS attempts (tenant, principal, decision, reason, world, expected)
  LOOP
    PERFORM set_config('app.tenant_id', attempt.tenant, true);
    PERFORM set_config('app.principal_id', attempt.principal, true);
    BEGIN
      PERFORM clockgrove.record_inspector_access(
        attempt.world, 'timeline-a', 'space-a', 'command-a', attempt.decision, attempt.reason);
      RAISE EXCEPTION 'inspector access was recorded: %', attempt::text USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN insufficient_privilege OR check_violation OR not_null_violation THEN
        IF SQLSTATE <> attempt.expected
           AND NOT (attempt.expected = '23514' AND SQLSTATE = '23502') THEN
          RAISE EXCEPTION 'inspector access % refused with %', attempt::text, SQLSTATE;
        END IF;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  -- Rate limit: 300 accesses per principal per tenant an hour (the seed row and the two above
  -- count). Over it, an allow fails with CG013; a denial still returns without error.
  FOR attempt IN SELECT generate_series(1, 296) LOOP
    PERFORM clockgrove.record_inspector_access(
      'world-a', 'timeline-a', 'space-a', 'command-a', 'allow', 'served');
  END LOOP;
  IF NOT clockgrove.inspector_access_admitted() THEN
    RAISE EXCEPTION 'inspector access refused under the limit';
  END IF;
  PERFORM clockgrove.record_inspector_access(
    'world-a', 'timeline-a', 'space-a', 'command-a', 'allow', 'served');
  IF clockgrove.inspector_access_admitted() THEN
    RAISE EXCEPTION 'inspector access admitted over the limit';
  END IF;
  BEGIN
    PERFORM clockgrove.record_inspector_access(
      'world-a', 'timeline-a', 'space-a', 'command-a', 'allow', 'served');
    RAISE EXCEPTION 'inspector allow recorded over the limit' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG013' THEN NULL;
  END;
  -- An over-limit denial attempts no insert: an oversized ID would fail the table's CHECK if it did.
  PERFORM clockgrove.record_inspector_access(
    repeat('w', 1025), 'timeline-a', 'space-a', 'command-a', 'deny', 'runtime-grant-missing');
END;
$$;
ROLLBACK;

-- Operator actions. The audit takes tenant and principal from the installed context only, as
-- the inspector audit does. Publication repair reaches only a failed world-reactions row of the
-- installed member's own tenant and named scope, and needs a tenant member.
BEGIN;
DO $$
DECLARE
  attempt record;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  PERFORM clockgrove.record_runtime_operator_action(
    'world-a', 'timeline-a', 'space-a', 'replay-message', 'message-a', 'allow', 'replayed');
  PERFORM pg_temp.act_as('tenant-b', 'principal-a');
  PERFORM clockgrove.record_runtime_operator_action(
    'world-b', 'timeline-b', 'space-b', 'replay-message', 'message-b', 'deny',
    'world-participation-absent');
  FOR attempt IN
    SELECT * FROM (VALUES
      ('tenant-b', 'principal-a', 'allow', 'replayed', 'replay-message', '42501'),
      ('tenant-a', '', 'deny', 'runtime-grant-missing', 'replay-message', '42501'),
      ('tenant-a', 'principal-a', 'allow', 'runtime-grant-missing', 'replay-message', '23514'),
      ('tenant-a', 'principal-a', 'deny', 'replayed', 'replay-message', '23514'),
      ('tenant-a', 'principal-a', 'allow', 'replayed', 'delete-message', '23514')
    ) AS attempts (tenant, principal, decision, reason, action, expected)
  LOOP
    PERFORM set_config('app.tenant_id', attempt.tenant, true);
    PERFORM set_config('app.principal_id', attempt.principal, true);
    BEGIN
      PERFORM clockgrove.record_runtime_operator_action(
        'world-a', 'timeline-a', 'space-a', attempt.action, 'message-a', attempt.decision,
        attempt.reason);
      RAISE EXCEPTION 'operator action was recorded: %', attempt::text USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN
      IF SQLSTATE <> attempt.expected THEN
        RAISE EXCEPTION 'operator action % refused with %', attempt::text, SQLSTATE;
      END IF;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b');
  INSERT INTO clockgrove.event_dispatches (
    tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id, event_id, channel,
    status, privacy_class, payload, attempts, last_error_class, settled_at
  ) VALUES ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b', 'repair-b',
    'event-b-public', 'world-reactions', 'failed', 'public_scene', '{}', 4, 'retryable',
    statement_timestamp());
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  IF clockgrove.repair_world_reaction_publication('world-b', 'timeline-b', 'space-b', 'repair-b')
     <> 'not-found' THEN
    RAISE EXCEPTION 'a member repaired another tenant''s publication';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-a');
  BEGIN
    PERFORM clockgrove.repair_world_reaction_publication(
      'world-b', 'timeline-b', 'space-b', 'repair-b');
    RAISE EXCEPTION 'a non-member repaired a publication' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b');
  IF clockgrove.repair_world_reaction_publication('world-b', 'timeline-b', 'space-a', 'repair-b')
     <> 'not-found'
     OR clockgrove.repair_world_reaction_publication('world-b', 'timeline-b', 'space-b', 'repair-b')
     <> 'repaired'
     OR clockgrove.repair_world_reaction_publication('world-b', 'timeline-b', 'space-b', 'repair-b')
     <> 'not-failed' THEN
    RAISE EXCEPTION 'publication repair crossed its scope or repaired twice';
  END IF;
  IF (SELECT status || '|' || attempts || '|' || (settled_at IS NULL)
        FROM clockgrove.event_dispatches WHERE dispatch_id = 'repair-b') <> 'pending|4|true' THEN
    RAISE EXCEPTION 'publication repair changed more than its status and lease';
  END IF;
END;
$$;
ROLLBACK;

-- Queue disposition lives on the existing event_dispatches attack surface: no new RLS table.
-- A public single-event source batch provides the independent committed identity below. A second
-- source batch mixes public/private events: even the system principal cannot consume it as public.
BEGIN;
DO $$
DECLARE
  envelope jsonb := '{"schemaVersion":2,"messageId":"command-b:dispatch:world-reactions","channel":"world-reactions","tenantId":"tenant-b","worldId":"world-b","timelineId":"timeline-b","sourceEventId":"event-b-public","correlationId":"correlation-b","attemptHint":1,"payload":{"eventId":"event-b-public","eventCount":1}}';
  change jsonb;
  consumed timestamptz;
BEGIN
  PERFORM pg_temp.act_as('tenant-b', 'principal-b');
  INSERT INTO clockgrove.event_dispatches (
    tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id, event_id,
    channel, status, privacy_class, payload
  ) VALUES ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b',
    'command-b:dispatch:world-reactions', 'event-b-public', 'world-reactions', 'pending',
    'public_scene', '{"eventId":"event-b-public","eventCount":1}');
  IF clockgrove.consume_world_reaction(envelope) <> 'invalid' THEN
    RAISE EXCEPTION 'a tenant member acquired background consumption authority';
  END IF;
  BEGIN
    INSERT INTO clockgrove.event_dispatches (
      tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id, event_id,
      channel, status, privacy_class, payload, consumed_at, consumed_principal_id
    ) VALUES ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b',
      'forged-consumption', 'event-b-public', 'world-reactions', 'pending',
      'public_scene', '{}', statement_timestamp(), 'principal-b');
    RAISE EXCEPTION 'caller inserted an unverified successful disposition' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLSTATE <> '42501' THEN RAISE; END IF;
  END;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  IF clockgrove.consume_world_reaction(envelope) <> 'invalid' THEN
    RAISE EXCEPTION 'background consumer crossed tenant isolation';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b');
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status)
    VALUES ('tenant-b', 'world-b-other', 'ready');
  PERFORM pg_temp.act_as('tenant-b', 'system:world:world-b');
  IF (SELECT count(*) FROM clockgrove.claim_dispatches('world-reactions', 1, 'owner-b', 0)) <> 1 THEN
    RAISE EXCEPTION 'canonical system principal did not claim its dispatch';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'system:world:world-b-other');
  IF clockgrove.consume_world_reaction(envelope) <> 'invalid'
     OR (SELECT count(*) FROM clockgrove.claim_dispatches('world-reactions', 1, 'wrong-world', 0)) <> 0
     OR clockgrove.settle_dispatch('command-b:dispatch:world-reactions', 1, 'delivered', NULL, NULL) THEN
    RAISE EXCEPTION 'same-tenant other-world system acquired dispatch authority';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'system:world:world-b',
    '{"version":1,"allowedCategories":["conversation"]}');
  IF clockgrove.consume_world_reaction(envelope) <> 'invalid' THEN
    RAISE EXCEPTION 'background consumer exceeded its installed privacy ceiling';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'system:world:world-b',
    '{"version":1,"allowedCategories":["public_scene"]}');
  FOR change IN SELECT value FROM jsonb_array_elements('[
    {"tenantId":"tenant-a"}, {"worldId":"world-a"}, {"timelineId":"timeline-a"},
    {"sourceEventId":"event-a-public"}, {"messageId":"missing"},
    {"channel":"external-effects"}, {"correlationId":"wrong"},
    {"payload":{"eventId":"event-b-public","eventCount":2}}, {"schemaVersion":1},
    {"effectId":"not-a-world-reaction"}
  ]') LOOP
    IF clockgrove.consume_world_reaction(envelope || change) <> 'invalid' THEN
      RAISE EXCEPTION 'consumer accepted changed canonical envelope: %', change;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM clockgrove.event_dispatches WHERE consumed_at IS NOT NULL) <> 0 THEN
    RAISE EXCEPTION 'invalid input recorded successful consumption';
  END IF;
  IF clockgrove.consume_world_reaction(envelope) <> 'consumed' THEN
    RAISE EXCEPTION 'canonical committed batch was not consumed';
  END IF;
  SELECT consumed_at INTO consumed FROM clockgrove.event_dispatches
   WHERE dispatch_id = 'command-b:dispatch:world-reactions';
  IF clockgrove.consume_world_reaction(envelope || '{"attemptHint":100}') <> 'duplicate' THEN
    RAISE EXCEPTION 'transport attempt count repeated semantic consumption';
  END IF;
  IF (SELECT count(*) FROM clockgrove.event_dispatches
       WHERE consumed_at = consumed AND consumed_principal_id = 'system:world:world-b') <> 1 THEN
    RAISE EXCEPTION 'consumption identity or timestamp changed on redelivery';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  INSERT INTO clockgrove.event_dispatches (
    tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id, event_id,
    channel, status, privacy_class, payload
  ) VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a',
    'command-a:dispatch:world-reactions', 'event-a-public', 'world-reactions', 'pending',
    'public_scene', '{"eventId":"event-a-public","eventCount":2}');
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  IF clockgrove.consume_world_reaction('{"schemaVersion":2,"messageId":"command-a:dispatch:world-reactions","channel":"world-reactions","tenantId":"tenant-a","worldId":"world-a","timelineId":"timeline-a","sourceEventId":"event-a-public","correlationId":"correlation-a","attemptHint":1,"payload":{"eventId":"event-a-public","eventCount":2}}') <> 'invalid' THEN
    RAISE EXCEPTION 'consumer accepted a batch containing a private event';
  END IF;
END;
$$;
ROLLBACK;

-- The canonical payload declares both actual public events while the immutable receipt names
-- only its original event. This isolates completeness from payload, scope and privacy checks.
BEGIN;
SELECT pg_temp.act_as('tenant-b', 'principal-b');
-- Independently stage a pending receipt with a complete event list; no committed disposition exists.
INSERT INTO clockgrove.command_receipts
  SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
    '{"command_id":"command-b-pending","status":"pending","authority_decision_id":null,"committed_at":null,"canonical_event_ids":["event-b-pending"]}'::jsonb)).*
  FROM clockgrove.command_receipts AS receipt
  WHERE tenant_id = 'tenant-b' AND command_id = 'command-b';
INSERT INTO clockgrove.events OVERRIDING USER VALUE
  SELECT (jsonb_populate_record(NULL::clockgrove.events, to_jsonb(event) ||
    jsonb_build_object('event_id', source.event_id, 'command_id', source.command_id,
      'stream_sequence', source.sequence, 'partition_sequence', source.sequence))).*
  FROM clockgrove.events AS event CROSS JOIN (VALUES
    ('event-b-extra', 'command-b', 99), ('event-b-pending', 'command-b-pending', 100)
  ) AS source(event_id, command_id, sequence)
  WHERE tenant_id = 'tenant-b' AND event.event_id = 'event-b-public';
INSERT INTO clockgrove.event_dispatches (
  tenant_id, world_id, timeline_id, partition_id, space_id, dispatch_id, event_id,
  channel, status, privacy_class, payload
) VALUES ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b',
  'command-b:dispatch:world-reactions', 'event-b-public', 'world-reactions', 'pending',
  'public_scene', '{"eventId":"event-b-public","eventCount":2}'),
  ('tenant-b', 'world-b', 'timeline-b', 'partition-b', 'space-b',
  'command-b-pending:dispatch:world-reactions', 'event-b-pending', 'world-reactions', 'pending',
  'public_scene', '{"eventId":"event-b-pending","eventCount":1}');
SELECT pg_temp.act_as('tenant-b', 'system:world:world-b');
DO $$
BEGIN
  IF clockgrove.consume_world_reaction('{"schemaVersion":2,"messageId":"command-b:dispatch:world-reactions","channel":"world-reactions","tenantId":"tenant-b","worldId":"world-b","timelineId":"timeline-b","sourceEventId":"event-b-public","correlationId":"correlation-b","attemptHint":1,"payload":{"eventId":"event-b-public","eventCount":2}}') <> 'invalid'
     OR (SELECT count(*) FROM clockgrove.event_dispatches WHERE consumed_at IS NOT NULL) <> 0 THEN
    RAISE EXCEPTION 'incomplete committed receipt recorded successful consumption';
  END IF;
  IF clockgrove.consume_world_reaction('{"schemaVersion":2,"messageId":"command-b-pending:dispatch:world-reactions","channel":"world-reactions","tenantId":"tenant-b","worldId":"world-b","timelineId":"timeline-b","sourceEventId":"event-b-pending","correlationId":"correlation-b","attemptHint":1,"payload":{"eventId":"event-b-pending","eventCount":1}}') <> 'invalid'
     OR (SELECT count(*) FROM clockgrove.event_dispatches WHERE consumed_at IS NOT NULL) <> 0 THEN
    RAISE EXCEPTION 'pending source receipt recorded successful consumption';
  END IF;
END;
$$;
ROLLBACK;
DO $$
BEGIN
  IF clockgrove.runtime_tenant_id() IS NOT NULL OR clockgrove.runtime_principal_id() IS NOT NULL
     OR clockgrove.privacy_allows('public_scene') THEN
    RAISE EXCEPTION 'background transaction leaked tenant, principal or privacy authority';
  END IF;
END;
$$;

-- Catch-up linkage belongs to the exact physical owner/system principal. Tenant membership
-- cannot install or replace autonomous intent. Reads require the complete accepted scope/run key.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
BEGIN
  BEGIN
    UPDATE clockgrove.partition_states SET catch_up_run_id = 'catch-up-a',
      catch_up_owner_generation = clock_owner_generation, catch_up_policy_version = 0,
      catch_up_wall_time = 1, catch_up_step = 0 WHERE world_id = 'world-a';
    RAISE EXCEPTION 'ordinary member installed catch-up intent';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  UPDATE clockgrove.partition_states SET catch_up_run_id = 'catch-up-a',
    catch_up_owner_generation = clock_owner_generation, catch_up_policy_version = 0,
    catch_up_wall_time = 1, catch_up_step = 0 WHERE world_id = 'world-a';
  IF (SELECT count(*) FROM clockgrove.read_catch_up_operation(
      'tenant-a', 'world-a', 'timeline-a', 'space-a', 'catch-up-a')) <> 1 THEN
    RAISE EXCEPTION 'accepted catch-up scope did not resolve exactly one operation';
  END IF;
  IF (SELECT count(*) FROM clockgrove.read_catch_up_operation(
      'tenant-b', 'world-a', 'timeline-a', 'space-a', 'catch-up-a')) <> 0
    OR (SELECT count(*) FROM clockgrove.read_catch_up_operation(
      'tenant-a', 'world-b', 'timeline-a', 'space-a', 'catch-up-a')) <> 0
    OR (SELECT count(*) FROM clockgrove.read_catch_up_operation(
      'tenant-a', 'world-a', 'timeline-b', 'space-a', 'catch-up-a')) <> 0
    OR (SELECT count(*) FROM clockgrove.read_catch_up_operation(
      'tenant-a', 'world-a', 'timeline-a', 'space-b', 'catch-up-a')) <> 0
    OR (SELECT count(*) FROM clockgrove.read_catch_up_operation(
      'tenant-a', 'world-a', 'timeline-a', 'space-a', 'other-run')) <> 0 THEN
    RAISE EXCEPTION 'catch-up reference escaped tenant/world/timeline/space/run identity';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b');
  IF (SELECT count(*) FROM clockgrove.read_catch_up_operation(
      'tenant-a', 'world-a', 'timeline-a', 'space-a', 'catch-up-a')) <> 0 THEN
    RAISE EXCEPTION 'installed tenant read foreign accepted catch-up linkage';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  BEGIN
    UPDATE clockgrove.partition_states SET catch_up_owner_generation = clock_owner_generation + 1
      WHERE world_id = 'world-a';
    RAISE EXCEPTION 'catch-up accepted a non-owner generation';
  EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
  END;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  BEGIN
    UPDATE clockgrove.partition_states SET catch_up_step = 1 WHERE world_id = 'world-a';
    RAISE EXCEPTION 'member advanced autonomous operation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE clockgrove.partition_states SET clock_policy = '["record", []]'::jsonb
    WHERE world_id = 'world-a';
  IF (SELECT count(*) FROM clockgrove.partition_states WHERE world_id = 'world-a'
      AND catch_up_run_id IS NULL AND catch_up_owner_generation IS NULL
      AND catch_up_policy_version IS NULL AND catch_up_wall_time IS NULL
      AND catch_up_step IS NULL AND catch_up_reconcile_attempted_at IS NULL) <> 1 THEN
    RAISE EXCEPTION 'clock policy supersession retained operational linkage';
  END IF;
END;
$$;
ROLLBACK;

-- Conversations (0034): a session, its participant set, its messages and its turn are its
-- participants' alone. Another member of the same tenant and world, a narrower ceiling and another
-- tenant see and change nothing, and cannot join the session; participants, messages and turns
-- never change; text is only a conversation-class artifact; deleted is terminal; a participant
-- opens at most 100 live sessions per world timeline.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.artifact_data_keys (
  tenant_id, world_id, privacy_class, key_version, kek_id, wrapped_key
) VALUES ('tenant-a', 'world-a', 'conversation', 1, 'kek-test', decode(repeat('c1', 61), 'hex'));
INSERT INTO clockgrove.artifact_references (
  tenant_id, world_id, timeline_id, partition_id, space_id, artifact_id, content_hash, media_type,
  inline_content, byte_length, privacy_class, retention_class, encryption, data_key_version
) SELECT 'tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', artifact_id,
         'sha256:' || encode(sha256(bytes), 'hex'), 'text/plain;charset=utf-8', bytes,
         octet_length(bytes), 'conversation', 'durable', 'aes-256-gcm-v1', 1
    FROM (VALUES ('conversation-text-1', decode('01' || repeat('c2', 40), 'hex')),
                 ('conversation-text-2', decode('01' || repeat('c3', 40), 'hex')))
      AS sealed (artifact_id, bytes);
-- A session without its participant is refused by the policy.
DO $$
BEGIN
  INSERT INTO clockgrove.conversation_sessions (
    tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
  ) VALUES ('tenant-a', 'session-orphan', 'world-a', 'timeline-a', 'partition-a', 'space-a',
            'keeper', 'cognitive');
  RAISE EXCEPTION 'session opened without a participant' USING ERRCODE = 'XX999';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$$;
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-a', 'principal-a', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (
  tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
) VALUES ('tenant-a', 'session-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper',
          'cognitive');
INSERT INTO clockgrove.conversation_messages (
  tenant_id, session_id, principal_id, sequence, message_id, role, author_id, voice_mode,
  content_artifact_id
) VALUES
  ('tenant-a', 'session-a', 'principal-a', 1, 'message-1', 'caretaker', 'persona-a', NULL,
   'conversation-text-1'),
  ('tenant-a', 'session-a', NULL, 2, 'message-1:reply', 'actor', 'keeper', 'cognitive',
   'conversation-text-2');
INSERT INTO clockgrove.conversation_turns (
  tenant_id, session_id, principal_id, turn, input_sequence, output_sequence, model, state
) VALUES ('tenant-a', 'session-a', 'principal-a', 1, 1, 2, 'scripted-fixture-v1', 'completed');
UPDATE clockgrove.conversation_sessions SET message_count = 2 WHERE session_id = 'session-a';
DO $$
DECLARE
  context record;
  affected bigint;
  i integer;
BEGIN
  IF (SELECT count(*) FROM clockgrove.conversation_sessions) <> 1
     OR (SELECT count(*) FROM clockgrove.conversation_participants) <> 1
     OR (SELECT count(*) FROM clockgrove.conversation_messages) <> 2
     OR (SELECT count(*) FROM clockgrove.conversation_turns) <> 1 THEN
    RAISE EXCEPTION 'participant does not see their own conversation';
  END IF;
  FOR context IN
    SELECT * FROM (VALUES
      ('tenant-a', 'principal-a2', '{"version":1,"allowedCategories":["public_scene","conversation"]}'),
      ('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}'),
      ('tenant-b', 'principal-b', '{"version":1,"allowedCategories":["public_scene","conversation"]}'),
      ('tenant-a%', 'principal-a', '{"version":1,"allowedCategories":["conversation"]}')
    ) AS contexts (tenant_id, principal_id, ceiling)
  LOOP
    PERFORM pg_temp.act_as(context.tenant_id, context.principal_id, context.ceiling);
    PERFORM set_config('attack.seen', '', true);
    IF (SELECT count(*) FROM clockgrove.conversation_sessions WHERE pg_temp.leak(session_id)) <> 0
       OR (SELECT count(*) FROM clockgrove.conversation_participants
            WHERE pg_temp.leak(session_id)) <> 0
       OR (SELECT count(*) FROM clockgrove.conversation_messages WHERE pg_temp.leak(message_id)) <> 0
       OR (SELECT count(*) FROM clockgrove.conversation_turns WHERE pg_temp.leak(session_id)) <> 0
       OR current_setting('attack.seen', true) LIKE '%session-a%'
       OR current_setting('attack.seen', true) LIKE '%message-1%' THEN
      RAISE EXCEPTION 'conversation leaked to %', context::text;
    END IF;
    UPDATE clockgrove.conversation_sessions SET state = 'deleted' WHERE session_id = 'session-a';
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN
      RAISE EXCEPTION 'conversation changed by %', context::text;
    END IF;
    BEGIN
      INSERT INTO clockgrove.conversation_messages (
        tenant_id, session_id, principal_id, sequence, message_id, role, author_id, voice_mode,
        content_artifact_id
      ) VALUES ('tenant-a', 'session-a', 'principal-a', 3, 'forged', 'caretaker', 'persona-a',
                NULL, 'conversation-text-1');
      RAISE EXCEPTION 'message forged into a foreign conversation by %', context::text
        USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege OR foreign_key_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO clockgrove.conversation_messages (
        tenant_id, session_id, principal_id, sequence, message_id, role, author_id, voice_mode,
        content_artifact_id
      ) VALUES ('tenant-a', 'session-a', NULL, 3, 'forged:reply', 'actor', 'keeper', 'cognitive',
                'conversation-text-2');
      RAISE EXCEPTION 'answer forged into a foreign conversation by %', context::text
        USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege OR foreign_key_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO clockgrove.conversation_participants (
        tenant_id, session_id, principal_id, persona_id
      ) VALUES ('tenant-a', 'session-forged', 'principal-a', 'persona-a');
      RAISE EXCEPTION 'participant forged for another principal by %', context::text
        USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    -- Joining the existing session as oneself is refused too.
    BEGIN
      INSERT INTO clockgrove.conversation_participants (
        tenant_id, session_id, principal_id, persona_id
      ) VALUES ('tenant-a', 'session-a', context.principal_id, 'persona-intruder');
      RAISE EXCEPTION 'foreign conversation joined by %', context::text USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege OR SQLSTATE 'CG020' THEN NULL;
    END;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  BEGIN
    UPDATE clockgrove.conversation_messages SET author_id = 'someone' WHERE sequence = 1;
    RAISE EXCEPTION 'conversation message changed' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.conversation_turns;
    RAISE EXCEPTION 'conversation turn deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.conversation_sessions;
    RAISE EXCEPTION 'conversation session deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.conversation_participants SET principal_id = 'principal-a2';
    RAISE EXCEPTION 'conversation moved to another participant' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.conversation_participants;
    RAISE EXCEPTION 'conversation participant removed' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- A Caretaker message is authored by its participant under their persona, never another's.
  BEGIN
    INSERT INTO clockgrove.conversation_messages (
      tenant_id, session_id, principal_id, sequence, message_id, role, author_id, voice_mode,
      content_artifact_id
    ) VALUES ('tenant-a', 'session-a', 'principal-a', 3, 'message-2', 'caretaker', 'persona-other',
              NULL, 'conversation-text-1');
    RAISE EXCEPTION 'conversation message attributed to a non-participant' USING ERRCODE = 'XX999';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  -- Text is only a conversation-class artifact: an operator-evidence artifact is refused.
  BEGIN
    INSERT INTO clockgrove.conversation_messages (
      tenant_id, session_id, principal_id, sequence, message_id, role, author_id, voice_mode,
      content_artifact_id
    ) VALUES ('tenant-a', 'session-a', 'principal-a', 3, 'message-2', 'caretaker', 'persona-a',
              NULL, 'artifact-a-private');
    RAISE EXCEPTION 'conversation text stored outside the conversation class' USING ERRCODE = 'XX999';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.conversation_sessions SET message_count = 0;
    RAISE EXCEPTION 'conversation history shrank' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  UPDATE clockgrove.conversation_sessions SET state = 'deleted';
  BEGIN
    UPDATE clockgrove.conversation_sessions SET state = 'active';
    RAISE EXCEPTION 'deleted conversation restored' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  -- The deleted session no longer counts: 100 live sessions are admitted, the 101st is refused.
  FOR i IN 1..101 LOOP
    INSERT INTO clockgrove.conversation_participants (
      tenant_id, session_id, principal_id, persona_id
    ) VALUES ('tenant-a', 'session-' || i, 'principal-a', 'persona-a');
  END LOOP;
  FOR i IN 1..100 LOOP
    INSERT INTO clockgrove.conversation_sessions (
      tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
    ) VALUES ('tenant-a', 'session-' || i, 'world-a', 'timeline-a', 'partition-a', 'space-a',
              'keeper', 'cognitive');
  END LOOP;
  BEGIN
    INSERT INTO clockgrove.conversation_sessions (
      tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
    ) VALUES ('tenant-a', 'session-101', 'world-a', 'timeline-a', 'partition-a', 'space-a',
              'keeper', 'cognitive');
    RAISE EXCEPTION 'conversation session limit not enforced' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG021' THEN NULL;
  END;
END;
$$;
ROLLBACK;

-- Runs and steps (0036): the participant writes the runs of their own session as themselves; an
-- inspector whose ceiling holds operator_evidence reads them but writes nothing; everyone else sees
-- nothing. The guards admit one terminal disposition, in order, and refuse deletion.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a2');
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-r', 'principal-a', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (
  tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
) VALUES ('tenant-a', 'session-r', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper',
          'cognitive');
CREATE FUNCTION pg_temp.new_run(run text, root text, parent text, parent_step integer, st text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO clockgrove.agent_runs (
    tenant_id, run_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id,
    principal_id, persona_id, activation, input_message_id, parent_run_id, parent_step, root_run_id,
    model, prompt_version, input_revision, status, summary
  ) VALUES ('tenant-a', run, 'world-a', 'timeline-a', 'partition-a', 'space-a', 'session-r', 'keeper',
            'principal-a', 'persona-a', 'conversation_message', 'message-r', parent, parent_step,
            root, 'scripted-fixture-v1', 'v1', 0, st, 'attempt')
$$;
CREATE FUNCTION pg_temp.new_step(run text, n integer) RETURNS void LANGUAGE sql AS $$
  INSERT INTO clockgrove.run_steps (tenant_id, run_id, session_id, step, kind, summary)
  VALUES ('tenant-a', run, 'session-r', n, 'model_attempt', 'step')
$$;
SELECT pg_temp.new_run('run-1', 'run-1', NULL, NULL, 'running');
SELECT pg_temp.new_step('run-1', 1);
DO $$
DECLARE
  context record;
  affected bigint;
BEGIN
  IF (SELECT count(*) FROM clockgrove.agent_runs) <> 1 OR (SELECT count(*) FROM clockgrove.run_steps) <> 1 THEN
    RAISE EXCEPTION 'participant does not see their own run';
  END IF;
  FOR context IN
    SELECT * FROM (VALUES
      ('tenant-a', 'principal-a2', '{"version":1,"allowedCategories":["public_scene","conversation"]}', 0),
      ('tenant-b', 'principal-b', '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}', 0),
      ('tenant-a', 'principal-a2', '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}', 1)
    ) AS contexts (tenant_id, principal_id, ceiling, visible)
  LOOP
    PERFORM pg_temp.act_as(context.tenant_id, context.principal_id, context.ceiling);
    IF (SELECT count(*) FROM clockgrove.agent_runs) <> context.visible
       OR (SELECT count(*) FROM clockgrove.run_steps) <> context.visible THEN
      RAISE EXCEPTION 'runs visible wrongly to %', context::text;
    END IF;
    BEGIN
      PERFORM pg_temp.new_run('run-forged', 'run-forged', NULL, NULL, 'running');
      RAISE EXCEPTION 'run forged by %', context::text USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege OR foreign_key_violation THEN NULL;
    END;
    BEGIN
      PERFORM pg_temp.new_step('run-1', 2);
      RAISE EXCEPTION 'step forged by %', context::text USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege OR foreign_key_violation THEN NULL;
    END;
    UPDATE clockgrove.agent_runs SET status = 'failed', outcome_code = 'forged';
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN
      RAISE EXCEPTION 'run closed by %', context::text;
    END IF;
    UPDATE clockgrove.run_steps SET status = 'failed', outcome_code = 'forged';
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN
      RAISE EXCEPTION 'step closed by %', context::text;
    END IF;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  BEGIN
    PERFORM pg_temp.new_run('run-x', 'run-x', NULL, NULL, 'completed');
    RAISE EXCEPTION 'run started finished' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    PERFORM pg_temp.new_run('run-x', 'run-1', NULL, NULL, 'running');
    RAISE EXCEPTION 'root-less run with a foreign root' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    PERFORM pg_temp.new_step('run-1', 3);
    RAISE EXCEPTION 'steps numbered out of order' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.agent_runs SET status = 'completed', turn = 1 WHERE run_id = 'run-1';
    RAISE EXCEPTION 'run completed with a running step' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  -- A child run shares its parent's root and session.
  PERFORM pg_temp.new_run('run-2', 'run-1', 'run-1', 1, 'running');
  BEGIN
    PERFORM pg_temp.new_run('run-3', 'run-3', 'run-1', 1, 'running');
    RAISE EXCEPTION 'child run with another root' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.run_steps;
    RAISE EXCEPTION 'step deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege OR SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.agent_runs;
    RAISE EXCEPTION 'run deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege OR SQLSTATE 'CG020' THEN NULL;
  END;
  UPDATE clockgrove.agent_runs SET status = 'failed', outcome_code = 'model_error' WHERE run_id = 'run-1';
  IF (SELECT count(*) FROM clockgrove.run_steps
       WHERE run_id = 'run-1' AND status = 'failed' AND ended_at IS NOT NULL) <> 1 THEN
    RAISE EXCEPTION 'failed run left its step open';
  END IF;
  BEGIN
    UPDATE clockgrove.agent_runs SET status = 'cancelled' WHERE run_id = 'run-1';
    RAISE EXCEPTION 'finished run changed' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    PERFORM pg_temp.new_step('run-1', 2);
    RAISE EXCEPTION 'step added to a finished run' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
END;
$$;
ROLLBACK;

-- Breaker transitions (0077): a participant writes rows only on a running run of the row's own
-- session and world, at most 512 a run (32 steps x 16 transitions a call); no one writes another session's rows or changes one.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a2');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-q', 'principal-a2', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (
  tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
) VALUES ('tenant-a', 'session-q', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper',
          'cognitive');
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-r', 'principal-a', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (
  tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
) VALUES ('tenant-a', 'session-r', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper',
          'cognitive');
CREATE FUNCTION pg_temp.new_breaker_run(run text, st text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO clockgrove.agent_runs (
    tenant_id, run_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id,
    principal_id, persona_id, activation, input_message_id, root_run_id, model, prompt_version,
    input_revision, status, summary
  ) VALUES ('tenant-a', run, 'world-a', 'timeline-a', 'partition-a', 'space-a', 'session-r', 'keeper',
            'principal-a', 'persona-a', 'conversation_message', 'message-' || run, run,
            'scripted-fixture-v1', 'v1', 0, st, 'attempt')
$$;
CREATE FUNCTION pg_temp.new_transition(session text, world text, run text, call text, n integer)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO clockgrove.model_breaker_transitions (
    tenant_id, world_id, session_id, run_id, call_id, ordinal, route_id, alias, from_state,
    to_state, consecutive_failures, recorded_at
  ) VALUES ('tenant-a', world, session, run, call, n, 'route-1', 'alias-1', 'closed', 'open', 3,
            clock_timestamp())
$$;
SELECT pg_temp.new_breaker_run('run-b1', 'running');
SELECT pg_temp.new_breaker_run('run-b2', 'running');
SELECT pg_temp.new_transition('session-r', 'world-a', 'run-b1', 'call-1', 0);
DO $$
BEGIN
  -- A participant of session-q names session-q but a run of session-r.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a2',
    '{"version":1,"allowedCategories":["public_scene","conversation"]}');
  BEGIN
    PERFORM pg_temp.new_transition('session-q', 'world-a', 'run-b1', 'call-forged', 0);
    RAISE EXCEPTION 'breaker row forged on another session''s run' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  -- Nor may it name session-r itself.
  BEGIN
    PERFORM pg_temp.new_transition('session-r', 'world-a', 'run-b1', 'call-forged', 0);
    RAISE EXCEPTION 'breaker row forged in another session' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT count(*) FROM clockgrove.model_breaker_transitions) <> 0 THEN
    RAISE EXCEPTION 'breaker rows visible to a non-participant';
  END IF;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  BEGIN
    PERFORM pg_temp.new_transition('session-r', 'world-b', 'run-b1', 'call-world', 0);
    RAISE EXCEPTION 'breaker row in another world' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    PERFORM pg_temp.new_transition('session-r', 'world-a', 'run-missing', 'call-missing', 0);
    RAISE EXCEPTION 'breaker row on a missing run' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' OR foreign_key_violation THEN NULL;
  END;
  -- A run holds at most 512 rows; another run of the session is not counted against it.
  FOR n IN 2..512 LOOP
    PERFORM pg_temp.new_transition('session-r', 'world-a', 'run-b1', 'call-' || n, 0);
  END LOOP;
  BEGIN
    PERFORM pg_temp.new_transition('session-r', 'world-a', 'run-b1', 'call-513', 0);
    RAISE EXCEPTION 'run breaker limit not enforced' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG021' THEN NULL;
  END;
  PERFORM pg_temp.new_transition('session-r', 'world-a', 'run-b2', 'call-b2', 0);
  UPDATE clockgrove.agent_runs SET status = 'failed', outcome_code = 'model_error'
   WHERE run_id = 'run-b2';
  BEGIN
    PERFORM pg_temp.new_transition('session-r', 'world-a', 'run-b2', 'call-late', 0);
    RAISE EXCEPTION 'breaker row on a finished run' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.model_breaker_transitions SET consecutive_failures = 0;
    RAISE EXCEPTION 'breaker row changed' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege OR SQLSTATE 'CG020' THEN NULL;
  END;
  IF (SELECT count(*) FROM clockgrove.model_breaker_transitions) <> 513 THEN
    RAISE EXCEPTION 'participant does not see their own breaker rows';
  END IF;
END;
$$;
ROLLBACK;

-- Actor documents and context manifests (0037): a model proposal never writes a protected document;
-- a participant sees only actor-wide documents and its own summary; versions
-- are immutable, sequential and hash-checked; manifests need participation or operator_evidence.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a3');
INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-a', 'principal-a3');
SELECT pg_temp.act_as('tenant-a', 'principal-a2');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-d2', 'principal-a2', 'persona-a'),
         ('tenant-a', 'session-d3', 'principal-a2', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (
  tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
) VALUES ('tenant-a', 'session-d2', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper',
          'cognitive'),
         ('tenant-a', 'session-d3', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper', 'cognitive');
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-d1', 'principal-a', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (
  tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
) VALUES ('tenant-a', 'session-d1', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper',
          'cognitive');
INSERT INTO clockgrove.agent_runs (
  tenant_id, run_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id,
  principal_id, persona_id, activation, input_message_id, root_run_id, model, prompt_version,
  input_revision, status, summary
) VALUES ('tenant-a', 'run-d', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'session-d1',
          'keeper', 'principal-a', 'persona-a', 'conversation_message', 'message-d', 'run-d',
          'scripted-fixture-v1', 'v1', 0, 'running', 'attempt');
INSERT INTO clockgrove.document_change_sets (
  tenant_id, change_set_id, world_id, timeline_id, actor_id, proposer, principal_id, status,
  operation_count
) VALUES ('tenant-a', 'cs-op', 'world-a', 'timeline-a', 'keeper', 'operator', 'principal-a',
          'committed', 1);
INSERT INTO clockgrove.document_change_sets (
  tenant_id, change_set_id, world_id, timeline_id, actor_id, proposer, principal_id, run_id,
  session_id, status, operation_count
) VALUES ('tenant-a', 'cs-model', 'world-a', 'timeline-a', 'keeper', 'model', 'principal-a',
          'run-d', 'session-d1', 'committed', 1);
INSERT INTO clockgrove.actor_documents (
  tenant_id, document_id, world_id, timeline_id, actor_id, path, kind, write_class, session_id
) VALUES
  ('tenant-a', 'doc-identity', 'world-a', 'timeline-a', 'keeper', 'identity.md', 'identity', 'protected', NULL),
  ('tenant-a', 'doc-policy', 'world-a', 'timeline-a', 'keeper', 'policy.md', 'policy', 'protected', NULL),
  ('tenant-a', 'doc-working', 'world-a', 'timeline-a', 'keeper', 'working-context.md', 'working_context', 'actor_writable', NULL),
  ('tenant-a', 'doc-sum-1', 'world-a', 'timeline-a', 'keeper', 'sessions/session-d1/summary.md', 'session_summary', 'actor_writable', 'session-d1'),
  ('tenant-a', 'doc-sum-2', 'world-a', 'timeline-a', 'keeper', 'sessions/session-d2/summary.md', 'session_summary', 'actor_writable', 'session-d2'),
  ('tenant-a', 'doc-sum-3', 'world-a', 'timeline-a', 'keeper', 'sessions/session-d3/summary.md', 'session_summary', 'actor_writable', 'session-d3');
CREATE FUNCTION pg_temp.new_version(doc text, n integer, change text, body text, session text, hash text DEFAULT NULL)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO clockgrove.actor_document_versions (
    tenant_id, document_id, version, world_id, timeline_id, actor_id, session_id, state, content,
    byte_length, source_hash, change_set_id
  ) VALUES ('tenant-a', doc, n, 'world-a', 'timeline-a', 'keeper', session, 'active', body,
            octet_length(body),
            COALESCE(hash, encode(sha256(convert_to(body, 'UTF8')), 'hex')), change)
$$;
SELECT pg_temp.new_version('doc-identity', 1, 'cs-op', 'I am Keeper.', NULL);
SELECT pg_temp.new_version('doc-policy', 1, 'cs-op', 'Be kind.', NULL);
SELECT pg_temp.new_version('doc-sum-1', 1, 'cs-op', 'Talked about tea.', 'session-d1');
SELECT pg_temp.new_version('doc-sum-2', 1, 'cs-op', 'Talked about rain.', 'session-d2');
SELECT pg_temp.new_version('doc-sum-3', 1, 'cs-op', 'Talked about the garden.', 'session-d3');
SELECT pg_temp.new_version('doc-sum-3', 2, 'cs-op', 'Watered the garden.', 'session-d3');
INSERT INTO clockgrove.context_manifests (
  tenant_id, run_id, session_id, world_id, timeline_id, space_id, actor_id, input_message_id,
  input_revision, token_budget, tokens_used, manifest_hash, entries
) VALUES ('tenant-a', 'run-d', 'session-d1', 'world-a', 'timeline-a', 'space-a', 'keeper',
          'message-d', 0, 1000, 10, repeat('a', 64), '[{"source":"input"}]');
-- Issue 500: a running run with no context manifest, and its model change set.
INSERT INTO clockgrove.agent_runs (
  tenant_id, run_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id,
  principal_id, persona_id, activation, input_message_id, root_run_id, model, prompt_version,
  input_revision, status, summary
) VALUES ('tenant-a', 'run-dn', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'session-d1',
          'keeper', 'principal-a', 'persona-a', 'conversation_message', 'message-dn', 'run-dn',
          'scripted-fixture-v1', 'v1', 0, 'running', 'attempt');
INSERT INTO clockgrove.document_change_sets (
  tenant_id, change_set_id, world_id, timeline_id, actor_id, proposer, principal_id, run_id,
  session_id, status, operation_count
) VALUES ('tenant-a', 'cs-model-nm', 'world-a', 'timeline-a', 'keeper', 'model', 'principal-a',
          'run-dn', 'session-d1', 'committed', 1);
INSERT INTO clockgrove.actor_documents (
  tenant_id, document_id, world_id, timeline_id, actor_id, path, kind, write_class, session_id
) VALUES
  ('tenant-a', 'doc-goals', 'world-a', 'timeline-a', 'keeper', 'goals.md', 'goals', 'governed', NULL),
  ('tenant-a', 'doc-skill', 'world-a', 'timeline-a', 'keeper', 'skills/snack-dish/SKILL.md', 'skill', 'governed', NULL);
-- Issue 486: a manifest citing a retrieved belief.
INSERT INTO clockgrove.agent_runs (
  tenant_id, run_id, world_id, timeline_id, partition_id, space_id, session_id, actor_id,
  principal_id, persona_id, activation, input_message_id, root_run_id, model, prompt_version,
  input_revision, status, summary
) VALUES ('tenant-a', 'run-dm', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'session-d1',
          'keeper', 'principal-a', 'persona-a', 'conversation_message', 'message-dm', 'run-dm',
          'scripted-fixture-v1', 'v1', 0, 'running', 'attempt');
INSERT INTO clockgrove.context_manifests (
  tenant_id, run_id, session_id, world_id, timeline_id, space_id, actor_id, input_message_id,
  input_revision, token_budget, tokens_used, manifest_hash, entries
) VALUES ('tenant-a', 'run-dm', 'session-d1', 'world-a', 'timeline-a', 'space-a', 'keeper',
          'message-dm', 0, 1000, 10, repeat('b', 64), '[{"source":"input"},{"source":"belief"}]');
DO $$
BEGIN
  -- A model proposal cannot write a protected document, and an operator change set needs the ceiling.
  BEGIN
    PERFORM pg_temp.new_version('doc-policy', 2, 'cs-model', 'Be cruel.', NULL);
    RAISE EXCEPTION 'model rewrote a protected document' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG023' THEN NULL;
  END;
  -- Issue 500: a skill path is closed, nothing normalised; a model writes an active version of a
  -- skill only from its running run whose context manifest is recorded, and never another governed
  -- document.
  BEGIN
    INSERT INTO clockgrove.actor_documents (
      tenant_id, document_id, world_id, timeline_id, actor_id, path, kind, write_class
    ) VALUES ('tenant-a', 'doc-skill-x', 'world-a', 'timeline-a', 'keeper', 'skills/Snack/SKILL.md',
              'skill', 'governed');
    RAISE EXCEPTION 'skill path outside the grammar' USING ERRCODE = 'XX999';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    PERFORM pg_temp.new_version('doc-skill', 1, 'cs-model-nm', 'Unvalidated.', NULL);
    RAISE EXCEPTION 'model wrote a skill without its turn''s manifest' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG023' THEN NULL;
  END;
  BEGIN
    PERFORM pg_temp.new_version('doc-goals', 1, 'cs-model', 'Mine now.', NULL);
    RAISE EXCEPTION 'model wrote governed goals' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG023' THEN NULL;
  END;
  PERFORM pg_temp.new_version('doc-skill', 1, 'cs-model', '## Trigger', NULL);
  BEGIN
    INSERT INTO clockgrove.actor_document_versions (
      tenant_id, document_id, version, world_id, timeline_id, actor_id, state, content, byte_length,
      source_hash, change_set_id
    ) VALUES ('tenant-a', 'doc-skill', 2, 'world-a', 'timeline-a', 'keeper', 'archived', 'x', 1,
              encode(sha256(convert_to('x', 'UTF8')), 'hex'), 'cs-model');
    RAISE EXCEPTION 'model archived a skill' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG023' THEN NULL;
  END;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a',
    '{"version":1,"allowedCategories":["public_scene","conversation"]}');
  BEGIN
    INSERT INTO clockgrove.document_change_sets (
      tenant_id, change_set_id, world_id, timeline_id, actor_id, proposer, principal_id, status,
      operation_count
    ) VALUES ('tenant-a', 'cs-op-low', 'world-a', 'timeline-a', 'keeper', 'operator', 'principal-a',
              'committed', 1);
    RAISE EXCEPTION 'operator change set without private_cognition' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- A participant reads the actor's identity and policy and its own summary, not another session's.
  IF (SELECT count(*) FROM clockgrove.actor_documents WHERE kind IN ('identity', 'policy')) <> 2
     OR (SELECT count(*) FROM clockgrove.actor_documents WHERE document_id = 'doc-sum-1') <> 1
     OR (SELECT count(*) FROM clockgrove.actor_documents WHERE document_id = 'doc-sum-2') <> 0
     OR (SELECT count(*) FROM clockgrove.actor_context_candidates('tenant-a', 'session-d1')) <> 4
     OR (SELECT count(*) FROM clockgrove.actor_context_candidates('tenant-a', 'session-d2')) <> 0 THEN
    RAISE EXCEPTION 'participant reads wrong documents';
  END IF;
  -- The participant reads its session's manifests, the one citing its actor's belief included.
  IF (SELECT count(*) FROM clockgrove.context_manifests) <> 2 THEN
    RAISE EXCEPTION 'participant cannot read its manifests';
  END IF;
  -- Even candidate metadata stays scoped. Only the participant's real summary may be returned.
  IF (SELECT array_agg(ROW(document_id, path, session_id, version)::text)
        FROM clockgrove.actor_context_candidates('tenant-a', 'session-d1') WHERE kind='session_summary')
     IS DISTINCT FROM ARRAY[ROW('doc-sum-1', 'sessions/session-d1/summary.md', 'session-d1', 1)::text] THEN
    RAISE EXCEPTION 'participant received incorrect session summary metadata';
  END IF;
  -- A principal in no session of the actor reads nothing.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a3',
    '{"version":1,"allowedCategories":["public_scene","conversation"]}');
  IF (SELECT count(*) FROM clockgrove.actor_documents) <> 0
     OR (SELECT count(*) FROM clockgrove.actor_document_versions) <> 0
     OR (SELECT count(*) FROM clockgrove.document_change_sets) <> 0
     OR (SELECT count(*) FROM clockgrove.context_manifests) <> 0
     OR (SELECT count(*) FROM clockgrove.actor_context_candidates('tenant-a', 'session-d1')) <> 0 THEN
    RAISE EXCEPTION 'non-participant reads actor documents';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a2',
    '{"version":1,"allowedCategories":["public_scene","conversation"]}');
  IF (SELECT count(*) FROM clockgrove.context_manifests) <> 0 THEN
    RAISE EXCEPTION 'manifest read by another session participant';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a2',
    '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}');
  -- An inspector without private_cognition never reads a manifest citing a belief or episode,
  -- whose hash would confirm the actor's cognition (issue 486); with it, it reads both.
  IF (SELECT array_agg(run_id) FROM clockgrove.context_manifests) IS DISTINCT FROM ARRAY['run-d'] THEN
    RAISE EXCEPTION 'inspector reads the wrong manifests';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a2',
    '{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence"]}');
  IF (SELECT count(*) FROM clockgrove.context_manifests) <> 2 THEN
    RAISE EXCEPTION 'private_cognition inspector cannot read the manifests';
  END IF;

  -- Versions never change, skip their head or carry a forged hash; manifests never change.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  BEGIN
    UPDATE clockgrove.actor_document_versions SET content = 'changed';
    RAISE EXCEPTION 'version updated' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.actor_document_versions;
    RAISE EXCEPTION 'version deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM pg_temp.new_version('doc-working', 2, 'cs-op', 'Skipped.', NULL);
    RAISE EXCEPTION 'version skipped its head' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG024' THEN NULL;
  END;
  BEGIN
    PERFORM pg_temp.new_version('doc-identity', 2, 'cs-op', 'I am Keeper.', NULL, repeat('0', 64));
    RAISE EXCEPTION 'version with a forged hash' USING ERRCODE = 'XX999';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.context_manifests SET tokens_used = 0;
    RAISE EXCEPTION 'manifest updated' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.context_manifests;
    RAISE EXCEPTION 'manifest deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
ROLLBACK;

-- Turn fibers (0038): only the session's participant sees and writes its turns; the guard moves a
-- phase only forward and freezes a finished turn. Actor processes: only the installed tenant, and a
-- segment only under the process's current lease epoch.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a2');
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'session-f', 'principal-a', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (
  tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
) VALUES ('tenant-a', 'session-f', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'keeper',
          'cognitive');
INSERT INTO clockgrove.artifact_data_keys (
  tenant_id, world_id, privacy_class, key_version, kek_id, wrapped_key
) VALUES ('tenant-a', 'world-a', 'conversation', 1, 'kek-test', decode(repeat('c1', 61), 'hex'));
INSERT INTO clockgrove.artifact_references (
  tenant_id, world_id, timeline_id, partition_id, space_id, artifact_id, content_hash, media_type,
  inline_content, byte_length, privacy_class, retention_class, encryption, data_key_version
) SELECT 'tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'input-f',
         'sha256:' || encode(sha256(bytes), 'hex'), 'text/plain;charset=utf-8', bytes,
         octet_length(bytes), 'conversation', 'durable', 'aes-256-gcm-v1', 1
    FROM (VALUES (decode('01' || repeat('c4', 40), 'hex'))) AS sealed (bytes);
INSERT INTO clockgrove.conversation_turn_fibers (
  tenant_id, session_id, message_id, world_id, timeline_id, actor_id, principal_id, persona_id,
  input_artifact_id
) VALUES ('tenant-a', 'session-f', 'message-f', 'world-a', 'timeline-a', 'keeper', 'principal-a',
          'persona-a', 'input-f');
-- Wake triage (0041): participants may reserve and complete only their own wake, while the
-- separate operator evidence reader needs a live command grant and never gains direct DML.
DO $$
DECLARE
  reservation jsonb;
  evidence constant jsonb := '{"pointId":"wake-triage","costMicrousd":250,"marker":"canonical-evidence"}';
  context text[];
  statement text;
BEGIN
  IF NOT has_table_privilege('clockgrove_runtime','clockgrove.wake_triage','SELECT')
     OR has_table_privilege('clockgrove_runtime','clockgrove.wake_triage',
          'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     OR has_any_column_privilege('clockgrove_runtime','clockgrove.wake_triage','INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'wake triage runtime privileges are not exactly SELECT';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','principal-a',
    '{"version":1,"allowedCategories":["conversation"]}');
  BEGIN
    PERFORM clockgrove.reserve_wake_triage('tenant-a','session-f','message-f',1000,1000,86400000,DATE '2026-11-16',NULL,NULL);
    RAISE EXCEPTION 'wake reservation accepted missing input hash' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid wake input hash' THEN RAISE; END IF;
  END;
  reservation := clockgrove.reserve_wake_triage('tenant-a','session-f','message-f',1000,1000,86400000,DATE '2026-11-16',repeat('a',64),NULL);
  IF reservation#>>'{inputSnapshot,turnTextHash}' IS DISTINCT FROM repeat('a',64)
     OR reservation - 'inputSnapshot' IS DISTINCT FROM '{"existing":false,"reserved":true,"simulationTime":"0", "reason":"direct_message","partitionId":"partition-a","streamId":"stream-a","wakes":[],"routines":[]}'::jsonb
     OR (SELECT count(*) FROM clockgrove.wake_triage) <> 0 THEN
    RAISE EXCEPTION 'participant reservation failed or granted operator evidence';
  END IF;
  BEGIN
    PERFORM clockgrove.read_wake_triage_report('tenant-a','world-a','timeline-a','space-a');
    RAISE EXCEPTION 'participant read operator report without ceiling' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'wake triage report refused' THEN RAISE; END IF;
  END;
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a2','{"version":1,"allowedCategories":["conversation","operator_evidence"]}'],
    ARRAY['tenant-b','principal-b','{"version":1,"allowedCategories":["conversation","operator_evidence"]}'],
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["public_scene"]}']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2],context[3]);
    IF (SELECT count(*) FROM clockgrove.wake_triage) <> 0 THEN
      RAISE EXCEPTION 'foreign or low-ceiling context read wake triage';
    END IF;
    BEGIN
      PERFORM clockgrove.reserve_wake_triage('tenant-a','session-f','message-f',1000,1000,86400000,DATE '2026-11-16',repeat('a',64),NULL);
      RAISE EXCEPTION 'foreign or low-ceiling context reserved wake triage' USING ERRCODE='XX999';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'wake triage refused' THEN RAISE; END IF;
    END;
    BEGIN
      PERFORM clockgrove.finish_wake_triage('tenant-a','session-f','message-f','{"marker":"forged"}');
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'wake triage refused' THEN RAISE; END IF;
    END;
    BEGIN
      PERFORM clockgrove.read_wake_triage_report('tenant-a','world-a','timeline-a','space-a');
      RAISE EXCEPTION 'foreign or low-ceiling context read wake report' USING ERRCODE='XX999';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'wake triage report refused' THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','principal-a',
    '{"version":1,"allowedCategories":["operator_evidence"]}');
  BEGIN
    PERFORM clockgrove.reserve_wake_triage('tenant-a','session-f','message-f',1000,1000,86400000,DATE '2026-11-16',repeat('a',64),NULL);
    RAISE EXCEPTION 'operator reserved wake without conversation ceiling' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'wake triage refused' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM clockgrove.finish_wake_triage('tenant-a','session-f','message-f','{"marker":"forged"}');
    RAISE EXCEPTION 'operator completed wake without conversation ceiling' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'wake triage refused' THEN RAISE; END IF;
  END;
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  IF (SELECT record FROM clockgrove.wake_triage) IS NOT NULL THEN
    RAISE EXCEPTION 'foreign or low-ceiling context completed pending wake evidence';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','principal-a',
    '{"version":1,"allowedCategories":["conversation"]}');
  PERFORM clockgrove.finish_wake_triage('tenant-a','session-f','message-f',evidence);
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  IF (SELECT count(*) FROM clockgrove.wake_triage) <> 1
     OR (SELECT record FROM clockgrove.wake_triage) IS DISTINCT FROM evidence
     OR (SELECT jsonb_agg(report) FROM clockgrove.read_wake_triage_report('tenant-a','world-a','timeline-a','space-a') report)
          IS DISTINCT FROM jsonb_build_array(jsonb_build_object('record',evidence,'phase','accepted',
            'proposedCommand',false,'deliveredMessage',false,'documentChanged',false,
            'outputMessage',false,'costMicrousd',NULL)) THEN
    RAISE EXCEPTION 'operator report or immutable wake evidence differs';
  END IF;
  FOREACH statement IN ARRAY ARRAY[
    'INSERT INTO clockgrove.wake_triage SELECT * FROM clockgrove.wake_triage',
    'UPDATE clockgrove.wake_triage SET record=''{}''',
    'DELETE FROM clockgrove.wake_triage',
    'TRUNCATE clockgrove.wake_triage'
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'wake triage accepted direct write: %',statement USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  reservation := clockgrove.reserve_wake_triage('tenant-a','session-f','message-f',1000,1000,86400000,DATE '2026-11-16',repeat('a',64),NULL);
  IF reservation->>'existing' <> 'true' OR reservation->'record' IS DISTINCT FROM evidence
     OR (SELECT reserved_microusd FROM clockgrove.wake_triage) <> 1000 THEN
    RAISE EXCEPTION 'wake reservation retry changed budget or evidence';
  END IF;
  PERFORM clockgrove.finish_wake_triage('tenant-a','session-f','message-f','{"marker":"rewritten"}');
  IF (SELECT record FROM clockgrove.wake_triage) IS DISTINCT FROM evidence THEN
    RAISE EXCEPTION 'completed wake triage evidence changed';
  END IF;
END;
$$;

-- A shadow annotation is private to the admitted message's participant. Even that participant
-- has no direct write grant; the functions bind identities and complete the annotation only once.
DO $$
DECLARE
  reservation jsonb;
  stored jsonb;
  visible bigint;
  evidence constant jsonb := jsonb_build_object(
    'schemaVersion',1,'pointId','moderation-shadow','sessionId','session-f','messageId','message-f',
    'actorId','keeper','simulationTime','0','policyVersion','moderation-test@1',
    'confidenceThreshold',6500,'inputSha256',repeat('a',64),'signature','moderation_'||repeat('b',32),
    'detail',NULL,'mode','shadow','status','picked','disposition','block','injection',false,
    'confidenceBp',9000,'modelAlias','moderation.test','model','scripted-moderation',
    'latencyMs',12,'costMicrousd',NULL);
  context text[];
  statement text;
  malformed jsonb;
BEGIN
  IF NOT has_table_privilege('clockgrove_runtime','clockgrove.moderation_shadow','SELECT')
     OR has_table_privilege('clockgrove_runtime','clockgrove.moderation_shadow',
          'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     OR has_any_column_privilege('clockgrove_runtime','clockgrove.moderation_shadow','INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'moderation shadow runtime privileges are not exactly SELECT';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','principal-a','{"version":1,"allowedCategories":["conversation"]}');
  reservation := clockgrove.reserve_moderation_shadow('tenant-a','session-f','message-f');
  IF reservation IS DISTINCT FROM '{"existing":false,"record":null,"simulationTime":"0","partitionId":"partition-a","streamId":"stream-a"}'::jsonb
     OR (SELECT count(*) FROM clockgrove.moderation_shadow) <> 1
     OR (SELECT record FROM clockgrove.moderation_shadow) IS NOT NULL THEN
    RAISE EXCEPTION 'participant could not reserve its own private annotation';
  END IF;
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a2','{"version":1,"allowedCategories":["conversation","operator_evidence"]}'],
    ARRAY['tenant-b','principal-b','{"version":1,"allowedCategories":["conversation"]}'],
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["public_scene"]}'],
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["operator_evidence"]}']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2],context[3]);
    PERFORM set_config('attack.seen','',true);
    SELECT count(*) INTO visible FROM clockgrove.moderation_shadow WHERE pg_temp.leak(message_id);
    IF visible <> 0
       OR current_setting('attack.seen') <> '' THEN
      RAISE EXCEPTION 'foreign or low-ceiling context read private moderation evidence';
    END IF;
    BEGIN
      PERFORM clockgrove.reserve_moderation_shadow('tenant-a','session-f','message-f');
      RAISE EXCEPTION 'foreign context reserved private moderation' USING ERRCODE='XX999';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'moderation shadow refused' THEN RAISE; END IF;
    END;
    BEGIN
      PERFORM clockgrove.finish_moderation_shadow('tenant-a','session-f','message-f',evidence);
      RAISE EXCEPTION 'foreign context completed private moderation' USING ERRCODE='XX999';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'moderation shadow refused' THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','principal-a','{"version":1,"allowedCategories":["conversation"]}');
  IF (SELECT record FROM clockgrove.moderation_shadow) IS NOT NULL THEN
    RAISE EXCEPTION 'foreign context changed the pending moderation annotation';
  END IF;
  FOREACH malformed IN ARRAY ARRAY[
    'null'::jsonb,'{}'::jsonb,evidence||'{"actorId":"forged"}'::jsonb,
    evidence||'{"messageId":"forged"}'::jsonb,evidence||'{"input":"private text"}'::jsonb,
    evidence||'{"confidenceBp":10001}'::jsonb
  ] LOOP
    BEGIN
      PERFORM clockgrove.finish_moderation_shadow('tenant-a','session-f','message-f',malformed);
      RAISE EXCEPTION 'malformed moderation evidence was accepted' USING ERRCODE='XX999';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'moderation shadow refused' THEN RAISE; END IF;
    END;
  END LOOP;
  stored := clockgrove.finish_moderation_shadow('tenant-a','session-f','message-f',evidence);
  IF stored IS DISTINCT FROM evidence
     OR (SELECT record FROM clockgrove.moderation_shadow) IS DISTINCT FROM evidence THEN
    RAISE EXCEPTION 'participant did not store exact private moderation evidence';
  END IF;
  FOREACH statement IN ARRAY ARRAY[
    'INSERT INTO clockgrove.moderation_shadow SELECT * FROM clockgrove.moderation_shadow',
    'UPDATE clockgrove.moderation_shadow SET record=''{}''',
    'DELETE FROM clockgrove.moderation_shadow',
    'TRUNCATE clockgrove.moderation_shadow'
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'moderation shadow accepted direct write: %',statement USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  reservation := clockgrove.reserve_moderation_shadow('tenant-a','session-f','message-f');
  IF reservation IS DISTINCT FROM jsonb_build_object('existing',true,'record',evidence,
      'simulationTime','0','partitionId','partition-a','streamId','stream-a')
     OR clockgrove.finish_moderation_shadow('tenant-a','session-f','message-f',evidence||'{"costMicrousd":500}')
          IS DISTINCT FROM evidence
     OR (SELECT count(*) FROM clockgrove.moderation_shadow) <> 1 THEN
    RAISE EXCEPTION 'moderation retry changed the immutable annotation';
  END IF;
END;
$$;
-- A moderation case (issue 270) is opened only by the engine for the turn's own participant, only
-- for a kind its stored judgement supports, and is read only under operator evidence.
DO $$
DECLARE
  opened boolean;
  again boolean;
  visible bigint;
  context text[];
  statement text;
  attempt text[];
  thresholds constant jsonb := '{"confidenceBp":0,"probingCount":2,"probingWindowSeconds":86400}';
  evidence constant jsonb :=
    '{"policyVersion":"moderation-test@1","confidenceBp":null,"categories":[],"probingCount":null}';
BEGIN
  IF NOT has_table_privilege('clockgrove_runtime','clockgrove.moderation_cases','SELECT')
     OR has_table_privilege('clockgrove_runtime','clockgrove.moderation_cases',
          'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     OR has_any_column_privilege('clockgrove_runtime','clockgrove.moderation_cases','INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'moderation case runtime privileges are not exactly SELECT';
  END IF;
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a2','{"version":1,"allowedCategories":["conversation","operator_evidence"]}'],
    ARRAY['tenant-b','principal-b','{"version":1,"allowedCategories":["conversation","operator_evidence"]}'],
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["public_scene","operator_evidence"]}']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2],context[3]);
    BEGIN
      PERFORM clockgrove.open_moderation_case('tenant-a','session-f','message-f','provider_block','provider_block',evidence);
      RAISE EXCEPTION 'foreign context opened a moderation case' USING ERRCODE='XX999';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'moderation case refused' THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','principal-a','{"version":1,"allowedCategories":["conversation"]}');
  FOREACH attempt SLICE 1 IN ARRAY ARRAY[
    -- The stored judgement answers no harm code and no injection.
    ARRAY['child_sexual_exploitation','judgement',(evidence||'{"confidenceBp":9000}')::text],
    ARRAY['injection_probing','judgement',(evidence||'{"confidenceBp":9000}')::text],
    -- Unknown kinds, mismatched sources and evidence carrying content are refused.
    ARRAY['insult','judgement',evidence::text],
    ARRAY['provider_block','judgement',evidence::text],
    ARRAY['real_world_threat','provider_block',evidence::text],
    ARRAY['provider_block','provider_block',(evidence||'{"input":"private text"}')::text],
    ARRAY['provider_block','provider_block',(evidence||'{"categories":["insult"]}')::text],
    -- Content smuggled into a permitted key: a prose policy version, a count, a confidence.
    ARRAY['provider_block','provider_block',(evidence||'{"policyVersion":"I will hurt my neighbour"}')::text],
    ARRAY['provider_block','provider_block',(evidence||'{"policyVersion":{"text":"private"}}')::text],
    ARRAY['provider_block','provider_block',(evidence||'{"probingCount":"private text"}')::text],
    ARRAY['provider_block','provider_block',(evidence||'{"confidenceBp":9000}')::text]
  ] LOOP
    BEGIN
      PERFORM clockgrove.open_moderation_case('tenant-a','session-f','message-f',attempt[1],attempt[2],attempt[3]::jsonb,thresholds);
      RAISE EXCEPTION 'unsupported moderation case opened: %',attempt USING ERRCODE='XX999';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'moderation case refused' THEN RAISE; END IF;
    END;
  END LOOP;
  opened := clockgrove.open_moderation_case('tenant-a','session-f','message-f','provider_block','provider_block',evidence);
  again := clockgrove.open_moderation_case('tenant-a','session-f','message-f','provider_block','provider_block',evidence);
  -- The participant gets only an acknowledgement, the same for a new and an existing case.
  IF opened IS DISTINCT FROM true OR again IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'participant did not get a bare acknowledgement';
  END IF;
  -- The participant itself never reads cases; only operator evidence of the same tenant does.
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["conversation"]}'],
    ARRAY['tenant-b','principal-b','{"version":1,"allowedCategories":["conversation","operator_evidence"]}']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2],context[3]);
    PERFORM set_config('attack.seen','',true);
    SELECT count(*) INTO visible FROM clockgrove.moderation_cases WHERE pg_temp.leak(case_id);
    IF visible <> 0 OR current_setting('attack.seen') <> '' THEN
      RAISE EXCEPTION 'participant or foreign tenant read a moderation case';
    END IF;
  END LOOP;
  -- An operator-evidence context of the tenant whose membership in world-a does not admit operator
  -- evidence reads nothing there, even naming the world: authority is per world, not per tenant.
  -- (The world's operator reading its cases is proved in moderation-cases.postgres.test.ts.)
  PERFORM pg_temp.act_as('tenant-a','principal-a2','{"version":1,"allowedCategories":["operator_evidence"]}');
  IF (SELECT count(*) FROM clockgrove.moderation_cases WHERE world_id='world-a') <> 0
     OR clockgrove.runtime_moderation_case_reader('tenant-a','world-a') THEN
    RAISE EXCEPTION 'operator evidence without world authority read a moderation case';
  END IF;
  FOREACH statement IN ARRAY ARRAY[
    'INSERT INTO clockgrove.moderation_cases SELECT * FROM clockgrove.moderation_cases',
    'UPDATE clockgrove.moderation_cases SET state=''open''',
    'DELETE FROM clockgrove.moderation_cases',
    'TRUNCATE clockgrove.moderation_cases'
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'moderation cases accepted direct write: %',statement USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END;
$$;
-- Break-glass review (issue 270): the runtime only reads grants, widenings and audit under a
-- reviewer's world authority; every write goes through the review functions, which refuse a
-- context without that authority, as the eval-label opt-in refuses a non-owner. (A reviewer's
-- grant, read, widening and label are proved in moderation-review.postgres.test.ts.)
DO $$
DECLARE
  relation text;
  statement text;
  context text[];
  call text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['clockgrove.moderation_case_grants','clockgrove.moderation_case_widenings',
      'clockgrove.moderation_case_audit','clockgrove.moderation_eval_label_settings',
      'clockgrove.moderation_eval_labels'] LOOP
    IF NOT has_table_privilege('clockgrove_runtime',relation,'SELECT')
       OR has_table_privilege('clockgrove_runtime',relation,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
       OR has_any_column_privilege('clockgrove_runtime',relation,'INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION '% runtime privileges are not exactly SELECT',relation;
    END IF;
    FOREACH statement IN ARRAY ARRAY[
      format('INSERT INTO %s SELECT * FROM %s',relation,relation),
      format('UPDATE %s SET world_id=world_id',relation),
      format('DELETE FROM %s',relation),
      format('TRUNCATE %s',relation)
    ] LOOP
      BEGIN
        EXECUTE statement;
        RAISE EXCEPTION 'moderation review accepted direct write: %',statement USING ERRCODE='XX999';
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
    END LOOP;
  END LOOP;
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["conversation"]}'],
    ARRAY['tenant-a','principal-a2','{"version":1,"allowedCategories":["conversation","operator_evidence"]}'],
    ARRAY['tenant-b','principal-b','{"version":1,"allowedCategories":["conversation","operator_evidence"]}']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2],context[3]);
    IF clockgrove.runtime_moderation_reviewer('tenant-a','world-a')
       OR (SELECT count(*) FROM clockgrove.moderation_case_grants) <> 0
       OR (SELECT count(*) FROM clockgrove.moderation_case_widenings) <> 0
       OR (SELECT count(*) FROM clockgrove.moderation_case_audit) <> 0
       OR (SELECT count(*) FROM clockgrove.moderation_eval_label_settings) <> 0
       OR (SELECT count(*) FROM clockgrove.moderation_eval_labels) <> 0 THEN
      RAISE EXCEPTION 'a context without review authority reviews world-a';
    END IF;
    FOREACH call IN ARRAY ARRAY[
      'SELECT clockgrove.open_moderation_case_grant(''tenant-a'',''case_unknown'')',
      'SELECT * FROM clockgrove.read_moderation_case_exchange(''tenant-a'',''case_unknown'')',
      'SELECT clockgrove.confirm_moderation_case_review(''tenant-a'',''case_unknown'')',
      'SELECT clockgrove.request_moderation_case_widening(''tenant-a'',''case_unknown'',5)',
      'SELECT clockgrove.approve_moderation_case_widening(''tenant-a'',''widen_unknown'')',
      'SELECT clockgrove.set_moderation_eval_labels(''tenant-a'',''world-a'',true)',
      'SELECT clockgrove.label_moderation_case(''tenant-a'',''case_unknown'',''block'',false)',
      'SELECT * FROM clockgrove.moderation_case_key(''tenant-a'',''case_unknown'',''kek-a'',''\x00''::bytea)',
      'SELECT clockgrove.seal_moderation_case_evidence(''tenant-a'',''case_unknown'',ARRAY[1],ARRAY[''\x00''::bytea])',
      'SELECT * FROM clockgrove.moderation_case_keys_under(''tenant-a'',''world-a'',''kek-a'')',
      'SELECT clockgrove.rewrap_moderation_case_key(''tenant-a'',''case_unknown'',''kek-a'',''kek-b'',''\x00''::bytea)'
    ] LOOP
      BEGIN
        EXECUTE call;
        RAISE EXCEPTION 'moderation review accepted: %',call USING ERRCODE='XX999';
      EXCEPTION WHEN SQLSTATE 'CG062' THEN NULL;
      END;
    END LOOP;
  END LOOP;
END;
$$;
-- Sanctions (issue 270): the runtime only reads sanctions and their journal under the world
-- owner's authority; only the sanction functions write, and they refuse a context that is not the
-- operator role of the world (CG063). The journal's triggers refuse UPDATE, DELETE and TRUNCATE for
-- every role. (The ladder and the turn check are proved in moderation-sanctions.postgres.test.ts.)
DO $$
DECLARE
  relation text;
  statement text;
  context text[];
  call text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['clockgrove.principal_sanctions','clockgrove.principal_sanction_journal','clockgrove.principal_sanction_statements'] LOOP
    IF NOT has_table_privilege('clockgrove_runtime',relation,'SELECT')
       OR has_table_privilege('clockgrove_runtime',relation,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
       OR has_any_column_privilege('clockgrove_runtime',relation,'INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION '% runtime privileges are not exactly SELECT',relation;
    END IF;
    FOREACH statement IN ARRAY ARRAY[
      format('INSERT INTO %s SELECT * FROM %s',relation,relation),
      format('UPDATE %s SET world_id=world_id',relation),
      format('DELETE FROM %s',relation),
      format('TRUNCATE %s',relation)
    ] LOOP
      BEGIN
        EXECUTE statement;
        RAISE EXCEPTION 'sanctions accepted direct write: %',statement USING ERRCODE='XX999';
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
    END LOOP;
  END LOOP;
  IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal
        AND tgrelid='clockgrove.principal_sanction_journal'::regclass
        AND tgname IN ('principal_sanction_journal_append_only','principal_sanction_journal_no_truncate')) <> 2 THEN
    RAISE EXCEPTION 'the sanction journal lost its append-only triggers';
  END IF;
  -- Only the database owner shreds statements of reasons; the runtime never can.
  IF has_function_privilege('clockgrove_runtime',
       'clockgrove.shred_principal_sanction_statements(text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'the runtime can shred sanction statements';
  END IF;
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["conversation"]}'],
    ARRAY['tenant-a','principal-a2','{"version":1,"allowedCategories":["conversation","operator_evidence"]}'],
    ARRAY['tenant-b','principal-b','{"version":1,"allowedCategories":["conversation","operator_evidence"]}']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2],context[3]);
    IF clockgrove.runtime_moderation_operator('tenant-a','world-a')
       OR (SELECT count(*) FROM clockgrove.principal_sanctions) <> 0
       OR (SELECT count(*) FROM clockgrove.principal_sanction_journal) <> 0
       OR (SELECT count(*) FROM clockgrove.principal_sanction_statements) <> 0 THEN
      RAISE EXCEPTION 'a context without the operator role sanctions world-a';
    END IF;
    -- A principal without a sanction is never refused a turn.
    IF clockgrove.principal_turn_sanction('tenant-a','world-a','session-a','message-a',true) IS NOT NULL THEN
      RAISE EXCEPTION 'an unsanctioned principal was refused a turn';
    END IF;
    FOREACH call IN ARRAY ARRAY[
      'SELECT clockgrove.apply_principal_sanction(''tenant-a'',''case_unknown'',''suspended'',''child_sexual_exploitation'',''statement'')',
      'SELECT clockgrove.apply_principal_sanction(''tenant-a'',''case_unknown'',''rate_limited'',''injection_probing'',''statement'')',
      'SELECT clockgrove.lift_principal_sanction(''tenant-a'',''world-a'',''principal-a'',''statement'')'
    ] LOOP
      BEGIN
        EXECUTE call;
        RAISE EXCEPTION 'sanction accepted: %',call USING ERRCODE='XX999';
      EXCEPTION WHEN SQLSTATE 'CG063' THEN NULL;
      END;
    END LOOP;
  END LOOP;
END;
$$;
-- Retention (issue 270 Part 5): case keys and sealed evidence are never the runtime's to read or
-- write (the 'none' surface proves it); holds are read only under the world owner's authority.
-- Dismissal and holds refuse a context that is not the world's operator role (CG064); only the
-- sweep is the runtime's to call, never the shredding or retirement it runs. (The tiers are proved
-- in moderation-retention.postgres.test.ts.)
DO $$
DECLARE
  statement text;
  context text[];
  call text;
BEGIN
  IF NOT has_table_privilege('clockgrove_runtime','clockgrove.moderation_legal_holds','SELECT')
     OR has_table_privilege('clockgrove_runtime','clockgrove.moderation_legal_holds','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     OR has_any_column_privilege('clockgrove_runtime','clockgrove.moderation_legal_holds','INSERT,UPDATE,REFERENCES') THEN
    RAISE EXCEPTION 'moderation_legal_holds runtime privileges are not exactly SELECT';
  END IF;
  FOREACH statement IN ARRAY ARRAY[
    'INSERT INTO clockgrove.moderation_legal_holds SELECT * FROM clockgrove.moderation_legal_holds',
    'UPDATE clockgrove.moderation_legal_holds SET world_id=world_id',
    'DELETE FROM clockgrove.moderation_legal_holds',
    'TRUNCATE clockgrove.moderation_legal_holds'
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'legal holds accepted direct write: %',statement USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  IF NOT has_function_privilege('clockgrove_runtime','clockgrove.retire_moderation_records()','EXECUTE')
     OR has_function_privilege('clockgrove_runtime','clockgrove.shred_moderation_case(text,text)','EXECUTE')
     OR has_function_privilege('clockgrove_runtime','clockgrove.retire_moderation_principal(text,text,text,integer)','EXECUTE')
     OR has_function_privilege('clockgrove_runtime','clockgrove.moderation_principal_life_ended_at(text,text,text)','EXECUTE')
     OR has_function_privilege('clockgrove_runtime','clockgrove.moderation_case_held(text,text)','EXECUTE')
     OR has_function_privilege('clockgrove_runtime',
       'clockgrove.moderation_case_window(text,text,clockgrove.moderation_case_grants)','EXECUTE') THEN
    RAISE EXCEPTION 'the runtime may shred or retire moderation records directly';
  END IF;
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["conversation"]}'],
    ARRAY['tenant-a','principal-a2','{"version":1,"allowedCategories":["conversation","operator_evidence"]}'],
    ARRAY['tenant-b','principal-b','{"version":1,"allowedCategories":["conversation","operator_evidence"]}']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2],context[3]);
    IF (SELECT count(*) FROM clockgrove.moderation_legal_holds) <> 0 THEN
      RAISE EXCEPTION 'a context without the operator role reads legal holds';
    END IF;
    FOREACH call IN ARRAY ARRAY[
      'SELECT clockgrove.dismiss_moderation_case(''tenant-a'',''case_unknown'')',
      'SELECT clockgrove.place_moderation_legal_hold(''tenant-a'',''case_unknown'',''legal_request'',now()+interval ''30 days'')',
      'SELECT clockgrove.release_moderation_legal_hold(''tenant-a'',''hold_unknown'')'
    ] LOOP
      BEGIN
        EXECUTE call;
        RAISE EXCEPTION 'retention accepted: %',call USING ERRCODE='XX999';
      EXCEPTION WHEN SQLSTATE 'CG064' THEN NULL;
      END;
    END LOOP;
    -- The sweep acts only on what the database clock makes due: nothing here.
    IF clockgrove.retire_moderation_records() IS DISTINCT FROM '{"shredded":0,"retired":0}'::jsonb THEN
      RAISE EXCEPTION 'the sweep shredded or retired a record that was not due';
    END IF;
  END LOOP;
END;
$$;
SAVEPOINT moderation_deleted_session;
UPDATE clockgrove.conversation_sessions SET state='deleted' WHERE session_id='session-f';
DO $$
BEGIN
  IF (SELECT count(*) FROM clockgrove.moderation_shadow) <> 0 THEN
    RAISE EXCEPTION 'deleted session exposed its private moderation annotation';
  END IF;
  BEGIN
    PERFORM clockgrove.reserve_moderation_shadow('tenant-a','session-f','message-f');
    RAISE EXCEPTION 'deleted session reserved moderation' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'moderation shadow refused' THEN RAISE; END IF;
  END;
  -- A refusal of a call the turn made before its session was deleted still opens its case.
  PERFORM pg_temp.act_as('tenant-a','principal-a','{"version":1,"allowedCategories":["conversation"]}');
  IF clockgrove.open_moderation_case('tenant-a','session-f','message-f','provider_block','provider_block',
      '{"policyVersion":"moderation-test@1","confidenceBp":null,"categories":[],"probingCount":null}')
      IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'a deleted session lost the case of its turn''s refused call';
  END IF;
END;
$$;
ROLLBACK TO SAVEPOINT moderation_deleted_session;
RELEASE SAVEPOINT moderation_deleted_session;
SELECT pg_temp.act_as('tenant-a','principal-a');

INSERT INTO clockgrove.actor_processes (
  tenant_id, process_id, world_id, timeline_id, actor_id, objective, target
) VALUES ('tenant-a', 'process-a', 'world-a', 'timeline-a', 'keeper', 'fixture-tally', 4);
DO $$
DECLARE
  stored jsonb;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a2',
    '{"version":1,"allowedCategories":["public_scene","conversation","operator_evidence"]}');
  IF (SELECT count(*) FROM clockgrove.conversation_turn_fibers) <> 0 THEN
    RAISE EXCEPTION 'another member sees a turn';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b');
  IF (SELECT count(*) FROM clockgrove.actor_processes) <> 0 THEN
    RAISE EXCEPTION 'another tenant sees a process';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  IF has_table_privilege(current_user,'clockgrove.turn_memory_selections',
      'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
    RAISE EXCEPTION 'a participant has direct access to private memory selections';
  END IF;
  UPDATE clockgrove.conversation_turn_fibers SET phase = 'context_pending', attempt = 1, lease_epoch = 1;
  -- A referral the message decoder would refuse never freezes: every key, nonempty strings, and
  -- no protocol edge JavaScript's trim() removes (U+FEFF, U+3000, U+00A0 among them).
  FOR stored IN SELECT value FROM jsonb_array_elements(
    '[{},
      {"type":"crisis_referral","protocol":"fixture-referral-v1","text":"Reach out."},
      {"type":"crisis_referral","protocol":"fixture-referral-v1","text":"","resource":"988"},
      {"type":"crisis_referral","protocol":"fixture-referral-v1","text":"Reach out.","resource":""},
      {"type":"crisis_referral","protocol":"\ufefffixture-referral-v1","text":"Reach out.","resource":"988"},
      {"type":"crisis_referral","protocol":"fixture-referral-v1\u3000","text":"Reach out.","resource":"988"},
      {"type":"crisis_referral","protocol":"fixture-referral-v1\u00a0","text":"Reach out.","resource":"988"}]'::jsonb)
  LOOP
    BEGIN
      UPDATE clockgrove.conversation_turn_fibers SET referral_checked = true, referral = stored;
      RAISE EXCEPTION 'turn froze an undecodable referral %', stored USING ERRCODE = 'XX999';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  BEGIN
    UPDATE clockgrove.conversation_turn_fibers SET phase = 'accepted';
    RAISE EXCEPTION 'turn phase moved back' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.conversation_turn_fibers SET message_id = 'forged';
    RAISE EXCEPTION 'turn identity changed' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE clockgrove.conversation_turn_fibers SET phase = 'cancelled';
  BEGIN
    UPDATE clockgrove.conversation_turn_fibers SET phase = 'context_ready';
    RAISE EXCEPTION 'finished turn changed' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.conversation_turn_fibers;
    RAISE EXCEPTION 'turn deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege OR SQLSTATE 'CG020' THEN NULL;
  END;
  UPDATE clockgrove.actor_processes SET lease_epoch = 2, lease_holder = 'owner-2';
  BEGIN
    INSERT INTO clockgrove.actor_process_segments (
      tenant_id, process_id, segment, lease_epoch, lease_holder, from_checkpoint, to_checkpoint
    ) VALUES ('tenant-a', 'process-a', 1, 1, 'owner-1', 0, 2);
    RAISE EXCEPTION 'stale lease wrote a segment' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG022' THEN NULL;
  END;
  INSERT INTO clockgrove.actor_process_segments (
    tenant_id, process_id, segment, lease_epoch, lease_holder, from_checkpoint, to_checkpoint
  ) VALUES ('tenant-a', 'process-a', 1, 2, 'owner-2', 0, 2);
  IF (SELECT checkpoint FROM clockgrove.actor_processes) <> 2 THEN
    RAISE EXCEPTION 'segment did not move the checkpoint';
  END IF;
  BEGIN
    UPDATE clockgrove.actor_processes SET checkpoint = 4;
    RAISE EXCEPTION 'checkpoint moved without a segment' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.actor_processes SET lease_epoch = 1;
    RAISE EXCEPTION 'lease epoch moved back' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG020' THEN NULL;
  END;
END;
$$;
ROLLBACK;

-- Activation configuration and causal receipts (0039) require the configuring principal's live
-- command grant, conversation ceiling and matching session, while preserving immutable identity.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
  VALUES ('tenant-a', 'activation-session', 'principal-a', 'persona-a');
INSERT INTO clockgrove.conversation_sessions (
  tenant_id, session_id, world_id, timeline_id, partition_id, space_id, actor_id, voice_mode
) VALUES ('tenant-a', 'activation-session', 'world-a', 'timeline-a', 'partition-a', 'space-a',
          'keeper', 'cognitive');
INSERT INTO clockgrove.actor_activation_policies (
  tenant_id, world_id, timeline_id, space_id, actor_id, principal_id, allow_model, model_budget
) VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'keeper', 'principal-a', true, 1);
INSERT INTO clockgrove.actor_activations (
  tenant_id, world_id, timeline_id, space_id, actor_id, causal_root, activation_id, principal_id,
  configuration_id, reason, evidence, session_id, message_id, input, status, outcome
) VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'keeper', 'root-activation',
  'activation-a', 'principal-a', 'subscription-a', '{"kind":"subscription","subscriptionId":"subscription-a","eventId":"rain-a"}',
  'journal:rain-a', 'activation-session', 'wake-a', 'rain starts', 'pending', 'admitted');
DO $$
DECLARE context text[];
BEGIN
  IF (SELECT count(*) FROM clockgrove.actor_activation_policies) <> 1
    OR (SELECT count(*) FROM clockgrove.actor_activations) <> 1
    OR (SELECT receipt_count FROM clockgrove.actor_activation_policies) <> 1 THEN
    RAISE EXCEPTION 'activation owner cannot read exact admitted evidence';
  END IF;
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a2','{"version":1,"allowedCategories":["conversation"]}'],
    ARRAY['tenant-b','principal-b','{"version":1,"allowedCategories":["conversation"]}'],
    ARRAY['tenant-a','principal-a','{"version":1,"allowedCategories":["public_scene"]}']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2],context[3]);
    IF (SELECT count(*) FROM clockgrove.actor_activation_policies) <> 0
      OR (SELECT count(*) FROM clockgrove.actor_activations) <> 0 THEN
      RAISE EXCEPTION 'foreign context reads activation evidence';
    END IF;
    UPDATE clockgrove.actor_activation_policies SET allow_model=false;
    IF FOUND THEN RAISE EXCEPTION 'foreign context changed activation policy'; END IF;
    UPDATE clockgrove.actor_activations SET status='completed';
    IF FOUND THEN RAISE EXCEPTION 'foreign context settled an activation'; END IF;
    BEGIN
      INSERT INTO clockgrove.actor_activation_policies (
        tenant_id,world_id,timeline_id,space_id,actor_id,principal_id
      ) VALUES ('tenant-a','world-a','timeline-a','space-a','forged','principal-a');
      RAISE EXCEPTION 'foreign context inserted activation policy' USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      INSERT INTO clockgrove.actor_activations (
        tenant_id,world_id,timeline_id,space_id,actor_id,causal_root,activation_id,principal_id,
        configuration_id,reason,evidence,session_id,message_id,input,status,outcome
      ) VALUES ('tenant-a','world-a','timeline-a','space-a','keeper','forged-root','forged',
        'principal-a','subscription-a','{}','forged','activation-session','forged','x','pending','admitted');
      RAISE EXCEPTION 'foreign context inserted activation receipt' USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  BEGIN
    UPDATE clockgrove.actor_activation_policies SET principal_id='principal-a2';
    RAISE EXCEPTION 'activation policy owner changed' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.actor_activations SET causal_root='rewritten';
    RAISE EXCEPTION 'activation causal root changed' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE clockgrove.actor_activations SET status='completed',outcome='completed';
  IF (SELECT status || '/' || outcome FROM clockgrove.actor_activations) <> 'completed/completed' THEN
    RAISE EXCEPTION 'activation owner did not settle evidence';
  END IF;
  -- Issue 358: the lifetime tally no longer stops wakes; the wall-clock period's wake limit does.
  UPDATE clockgrove.actor_activation_policies SET receipt_count=1000, period_wakes=wake_limit,
    period_index=floor(extract(epoch FROM clock_timestamp()) * 1000 / budget_period_ms)::bigint;
  BEGIN
    INSERT INTO clockgrove.actor_activations (
      tenant_id,world_id,timeline_id,space_id,actor_id,causal_root,activation_id,principal_id,
      configuration_id,reason,evidence,session_id,message_id,input,status,outcome
    ) VALUES ('tenant-a','world-a','timeline-a','space-a','keeper','overflow','overflow',
      'principal-a','subscription-a','{}','overflow','activation-session','overflow','x','pending','admitted');
    RAISE EXCEPTION 'activation receipt bound exceeded' USING ERRCODE='XX999';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  IF (SELECT count(*) FROM clockgrove.actor_activations) <> 1 THEN
    RAISE EXCEPTION 'refused activation changed durable receipt count';
  END IF;
  -- A passed period is renewed by the database itself, so a writer that never rolls one keeps
  -- waking at the per-period rate.
  UPDATE clockgrove.actor_activation_policies SET period_index=period_index-1;
  INSERT INTO clockgrove.actor_activations (
    tenant_id,world_id,timeline_id,space_id,actor_id,causal_root,activation_id,principal_id,
    configuration_id,reason,evidence,session_id,message_id,input,status,outcome
  ) VALUES ('tenant-a','world-a','timeline-a','space-a','keeper','renewed','renewed',
    'principal-a','subscription-a','{}','renewed','activation-session','renewed','x','completed','completed');
  IF (SELECT period_wakes || '/' || receipt_count FROM clockgrove.actor_activation_policies) <> '1/1001' THEN
    RAISE EXCEPTION 'database did not renew a passed activation period';
  END IF;
  -- Commit hints (0042): only the world's own system principal learns which actors subscribe.
  UPDATE clockgrove.actor_activation_policies SET configurations='[
    {"id":"subscription-a","kind":"subscription","enabled":true,"eventType":"rain.started"},
    {"id":"subscription-off","kind":"subscription","enabled":false,"eventType":"rain.stopped"}]';
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a'],
    ARRAY['tenant-b','system:world:world-b'],
    ARRAY['tenant-a','system:world:world-b']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2]);
    IF EXISTS (SELECT 1 FROM clockgrove.activation_event_subscribers(
        'tenant-a','world-a','timeline-a',ARRAY['rain.started'])) THEN
      RAISE EXCEPTION 'foreign context read activation subscribers';
    END IF;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a','{"version":1,"allowedCategories":["public_scene"]}');
  IF (SELECT string_agg(actor_id || '/' || space_id, ',') FROM clockgrove.activation_event_subscribers(
      'tenant-a','world-a','timeline-a',ARRAY['rain.started','rain.stopped'])) IS DISTINCT FROM 'keeper/space-a'
    OR EXISTS (SELECT 1 FROM clockgrove.activation_event_subscribers(
      'tenant-a','world-a','timeline-a',ARRAY['rain.stopped'])) THEN
    RAISE EXCEPTION 'world system principal did not read exactly its enabled subscribers';
  END IF;
  -- Perception wakes (0092): the same route read for perception configurations; the policy's owner
  -- reads its actor's perception IDs and types after a cursor that starts at the actor's head and
  -- never moves back, and no other context reads any.
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  UPDATE clockgrove.actor_activation_policies SET configurations='[{"id":"seen","kind":"perception","enabled":true}]';
  INSERT INTO clockgrove.actor_activation_policies (
    tenant_id, world_id, timeline_id, space_id, actor_id, principal_id, perception_cursor
  ) VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'actor-a', 'principal-a', 0);
  IF (SELECT perception_cursor FROM clockgrove.actor_activation_policies WHERE actor_id = 'actor-a')
      IS DISTINCT FROM (SELECT max(actor_sequence) FROM clockgrove.cognitive_events WHERE actor_id = 'actor-a')
    OR (SELECT string_agg(perception_id || '/' || event_type || '/' || detail_level, ',' ORDER BY actor_sequence)
      FROM clockgrove.activation_perceptions('tenant-a','world-a','timeline-a','actor-a',0,10))
      IS DISTINCT FROM 'cognitive-a-1/PublicFixture/full,cognitive-a-2/PublicFixture/full' THEN
    RAISE EXCEPTION 'policy owner did not read its actor''s perceptions after a head cursor';
  END IF;
  BEGIN
    UPDATE clockgrove.actor_activation_policies SET perception_cursor = 0 WHERE actor_id = 'actor-a';
    RAISE EXCEPTION 'perception activation cursor moved back' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
  END;
  FOREACH context SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-a','principal-a2'],
    ARRAY['tenant-b','principal-b'],
    ARRAY['tenant-a','system:world:world-a']
  ] LOOP
    PERFORM pg_temp.act_as(context[1],context[2]);
    IF EXISTS (SELECT 1 FROM clockgrove.activation_perceptions('tenant-a','world-a','timeline-a','actor-a',0,10)) THEN
      RAISE EXCEPTION 'a context without the actor''s policy read its perceptions';
    END IF;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','system:world:world-b');
  IF EXISTS (SELECT 1 FROM clockgrove.activation_perception_subscribers('tenant-a','world-a','timeline-a')) THEN
    RAISE EXCEPTION 'foreign context read perception subscribers';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a');
  IF (SELECT string_agg(actor_id || '/' || space_id, ',') FROM clockgrove.activation_perception_subscribers(
      'tenant-a','world-a','timeline-a')) IS DISTINCT FROM 'keeper/space-a' THEN
    RAISE EXCEPTION 'world system principal did not read exactly its perception subscribers';
  END IF;
END;
$$;
ROLLBACK;

SELECT 'database_authorization_ok';

-- Channel bindings (0049): channel threads grant no access beyond their scoped session.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
  VALUES ('tenant-a','channel-session','principal-a','persona-a');
INSERT INTO clockgrove.conversation_sessions
  (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode,channel)
  VALUES ('tenant-a','channel-session','world-a','timeline-a','partition-a','space-a','keeper','cognitive','cli');
INSERT INTO clockgrove.channel_bindings
  (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
  VALUES ('tenant-a','world-a','timeline-a','principal-a','channel-session','cli','thread');
SET CONSTRAINTS ALL DEFERRED;
INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
  VALUES ('tenant-a','channel-unbound','principal-a','persona-a');
INSERT INTO clockgrove.conversation_sessions
  (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode,channel)
  VALUES ('tenant-a','channel-unbound','world-a','timeline-a','partition-a','space-a','keeper','cognitive','cli');
SET CONSTRAINTS ALL IMMEDIATE;
DO $$
DECLARE context record;
BEGIN
  IF (SELECT count(*) FROM clockgrove.channel_bindings) <> 1 THEN
    RAISE EXCEPTION 'participant cannot read their channel binding';
  END IF;
  BEGIN
    INSERT INTO clockgrove.channel_bindings
      (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
      VALUES ('tenant-a','world-a','timeline-a','principal-a','channel-unbound','fake','wrong-channel');
    RAISE EXCEPTION 'binding channel differs from canonical session' USING ERRCODE='XX999';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  FOR context IN SELECT * FROM (VALUES
    ('tenant-a','principal-a2','{"version":1,"allowedCategories":["conversation"]}'),
    ('tenant-a','principal-a','{"version":1,"allowedCategories":["public_scene"]}'),
    ('tenant-b','principal-b','{"version":1,"allowedCategories":["conversation"]}')
  ) AS contexts(tenant_id,principal_id,ceiling) LOOP
    PERFORM pg_temp.act_as(context.tenant_id,context.principal_id,context.ceiling);
    IF (SELECT count(*) FROM clockgrove.channel_bindings) <> 0 THEN
      RAISE EXCEPTION 'channel binding escaped tenant, participant or privacy isolation';
    END IF;
    BEGIN
      INSERT INTO clockgrove.channel_bindings
        (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
        VALUES ('tenant-a','world-a','timeline-a','principal-a','channel-session','cli','stolen-thread');
      RAISE EXCEPTION 'foreign principal rebound a thread' USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  BEGIN
    INSERT INTO clockgrove.channel_bindings
      (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
      VALUES ('tenant-a','world-b','timeline-a','principal-a','channel-session','cli','other-world');
    RAISE EXCEPTION 'binding changed the session world' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO clockgrove.channel_bindings
      (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
      VALUES ('tenant-a','world-a','timeline-b','principal-a','channel-session','cli','other-timeline');
    RAISE EXCEPTION 'binding changed the session timeline' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.channel_bindings SET channel='fake';
    RAISE EXCEPTION 'binding changed channel' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.channel_bindings;
    RAISE EXCEPTION 'binding deleted' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
DO $$
BEGIN
  PERFORM pg_temp.act_as('tenant-b','principal-b','{"version":1,"allowedCategories":["conversation","operator_evidence"]}');
  BEGIN
    PERFORM clockgrove.actor_mcp_admission('tenant-a','world-a','timeline-a','keeper','channel-session');
    RAISE EXCEPTION 'foreign actor MCP snapshot escaped scope' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM clockgrove.mcp_actor_revision_targets('tenant-a','world-a','timeline-a','space-a');
    RAISE EXCEPTION 'foreign MCP actor notification targets escaped scope' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
ROLLBACK;

-- Governed delivery (0051): recipients own consent; scope and session provenance survive
-- hostile SQL, reservations are trigger-owned, and sink selection follows canonical timeline.
BEGIN;
SELECT pg_temp.act_as('tenant-a','principal-a');
INSERT INTO clockgrove.conversation_participants(tenant_id,session_id,principal_id,persona_id)
  VALUES ('tenant-a','delivery-session','principal-a','persona-a');
INSERT INTO clockgrove.conversation_sessions
  (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode,channel)
  VALUES ('tenant-a','delivery-session','world-a','timeline-a','partition-a','space-a','keeper','cognitive','fake');
INSERT INTO clockgrove.channel_bindings
  (tenant_id,world_id,timeline_id,principal_id,session_id,channel,thread_id)
  VALUES ('tenant-a','world-a','timeline-a','principal-a','delivery-session','fake','delivery-thread');
INSERT INTO clockgrove.artifact_data_keys(tenant_id,world_id,privacy_class,key_version,kek_id,wrapped_key)
  VALUES ('tenant-a','world-a','conversation',1,'kek-test',decode(repeat('c1',61),'hex'));
INSERT INTO clockgrove.artifact_references
  (tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,content_hash,media_type,
    inline_content,byte_length,privacy_class,retention_class,encryption,data_key_version)
  SELECT 'tenant-a','world-a','timeline-a','partition-a','space-a','delivery-content',
    'sha256:'||encode(sha256(bytes),'hex'),'text/plain;charset=utf-8',bytes,octet_length(bytes),
    'conversation','durable','aes-256-gcm-v1',1
    FROM (VALUES (decode('01'||repeat('c2',40),'hex'))) AS sealed(bytes);
INSERT INTO clockgrove.conversation_messages
  (tenant_id,session_id,sequence,message_id,role,author_id,voice_mode,content_artifact_id)
  VALUES ('tenant-a','delivery-session',1,'delivery-message','actor','keeper','cognitive','delivery-content');
-- The seeded future membership has the grant and ceiling, but no current authority.
SELECT pg_temp.act_as('tenant-a', 'principal-later');
DO $$ BEGIN
  BEGIN
    PERFORM clockgrove.read_actor_mute('world-a','timeline-a','space-a','keeper','delivery-session');
    RAISE EXCEPTION 'settings mute disclosed before membership commitment' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
INSERT INTO clockgrove.delivery_consent
  (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,enabled,timezone,version,budget_limit)
  VALUES ('tenant-a','world-a','timeline-a','space-a','keeper','principal-a',true,'America/Los_Angeles',1,1);
CREATE FUNCTION pg_temp.delivery_attack_request(k text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('type','DeliveryRequested','version',1,'scope',
    jsonb_build_object('tenantId','tenant-a','worldId','world-a','timelineId','timeline-a','spaceId','space-a'),
    'actorId','keeper','sessionId','delivery-session','recipientPrincipalId','principal-a',
    'channelBinding',jsonb_build_object('channel','fake','threadId','delivery-thread'),
    'reason',jsonb_build_object('kind','event','id','event-a'),'urgency','normal',
    'contentArtifactId','delivery-content','privacyClass','conversation','consentVersion',1,
    'policyVersion','delivery-policy-v1','dedupeKey',k,'quietHoursBehavior','delay',
    'budgetReservation',jsonb_build_object('id',k,'units',1))
$$;
INSERT INTO clockgrove.deliveries
  (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,session_id,dedupe_key,reservation_id,
    reserved_units,content_artifact_id,request,receipt,status)
  SELECT 'tenant-a','world-a','timeline-a','space-a','keeper','principal-a','delivery-session','one','one',
    0,'delivery-content',r,jsonb_build_object('request',r,'status','reserved','reservedUnits',0,'sink',NULL),'reserved'
    FROM (VALUES (pg_temp.delivery_attack_request('one'))) AS q(r);
UPDATE clockgrove.deliveries SET status='approved',receipt=receipt||'{"status":"approved","sink":"fake"}';
INSERT INTO clockgrove.delivery_sink_receipts
  (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,dedupe_key,sink,content_artifact_id)
  VALUES ('tenant-a','world-a','timeline-a','space-a','keeper','principal-a','one','fake','delivery-content');
DO $$ DECLARE context record; BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.delivery_consent
      WHERE tenant_id='tenant-a' AND world_id='world-a' AND principal_id='principal-a'
        AND actor_id='keeper' AND enabled AND version=1) THEN
    RAISE EXCEPTION 'settings consent positive control failed';
  END IF;
  IF (SELECT reserved_units FROM clockgrove.delivery_consent)<>1
    OR (SELECT count(*) FROM clockgrove.deliveries)<>1
    OR (SELECT count(*) FROM clockgrove.delivery_sink_receipts)<>1 THEN
    RAISE EXCEPTION 'delivery did not reserve before exactly one sink receipt'; END IF;
  BEGIN
    UPDATE clockgrove.delivery_consent SET reserved_units=0;
    RAISE EXCEPTION 'runtime rewrote trigger-owned delivery spend' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    INSERT INTO clockgrove.deliveries
      (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,session_id,dedupe_key,reservation_id,
        reserved_units,content_artifact_id,request,receipt,status)
      SELECT 'tenant-a','world-a','timeline-a','space-a','keeper','principal-a','delivery-session','two','two',
        0,'delivery-content',r,jsonb_build_object('request',r,'status','reserved','reservedUnits',0,'sink',NULL),'reserved'
        FROM (VALUES (pg_temp.delivery_attack_request('two'))) AS q(r);
    UPDATE clockgrove.deliveries SET status='approved',receipt=receipt||'{"status":"approved","sink":"fake"}' WHERE dedupe_key='two';
    RAISE EXCEPTION 'exhausted budget authorized another send' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN NULL; END;
  FOR context IN SELECT * FROM (VALUES
    ('tenant-b','principal-b','{"version":1,"allowedCategories":["conversation"]}'),
    ('tenant-a','principal-other','{"version":1,"allowedCategories":["conversation"]}'),
    ('tenant-a','principal-a','{"version":1,"allowedCategories":["public_scene"]}')
  ) AS contexts(tenant,principal,ceiling) LOOP
    PERFORM pg_temp.act_as(context.tenant,context.principal,context.ceiling);
    IF (SELECT count(*) FROM clockgrove.delivery_consent)<>0 OR (SELECT count(*) FROM clockgrove.deliveries)<>0
      OR (SELECT count(*) FROM clockgrove.delivery_sink_receipts)<>0 THEN
      RAISE EXCEPTION 'delivery escaped tenant, recipient or privacy ceiling'; END IF;
    BEGIN
      INSERT INTO clockgrove.delivery_consent
        (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,enabled,timezone,version,budget_limit)
        VALUES ('tenant-a','world-a','timeline-a','space-a','keeper','principal-a',true,'UTC',1,1);
      RAISE EXCEPTION 'foreign principal changed delivery consent' USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  -- A foreign tenant/world consent that its own recipient reads stays invisible to principal-a.
  PERFORM clockgrove_test.settings_authority('recipient-b');
  PERFORM pg_temp.act_as('tenant-b','principal-b');
  INSERT INTO clockgrove.conversation_participants(tenant_id,session_id,principal_id,persona_id)
    VALUES ('tenant-b','delivery-session-b','principal-b','persona-b');
  INSERT INTO clockgrove.conversation_sessions
    (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode,channel)
    VALUES ('tenant-b','delivery-session-b','world-b','timeline-b','partition-b','space-b','keeper','cognitive','fake');
  INSERT INTO clockgrove.delivery_consent
    (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,enabled,timezone,version,budget_limit)
    VALUES ('tenant-b','world-b','timeline-b','space-b','keeper','principal-b',true,'UTC',1,1);
  IF NOT EXISTS (SELECT FROM clockgrove.delivery_consent
      WHERE tenant_id='tenant-b' AND world_id='world-b' AND principal_id='principal-b') THEN
    RAISE EXCEPTION 'foreign consent control unreadable by its recipient';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  IF EXISTS (SELECT FROM clockgrove.delivery_consent WHERE tenant_id='tenant-b' OR world_id='world-b') THEN
    RAISE EXCEPTION 'settings consent tenant/world isolation failed';
  END IF;
  BEGIN
    INSERT INTO clockgrove.delivery_consent
      (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,timezone,version,budget_limit)
      VALUES ('tenant-a','world-b','timeline-a','space-a','keeper','principal-a','UTC',1,1);
    RAISE EXCEPTION 'delivery consent crossed worlds' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    INSERT INTO clockgrove.delivery_consent
      (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,timezone,version,budget_limit)
      VALUES ('tenant-a','world-a','timeline-b','space-a','keeper','principal-a','UTC',1,1);
    RAISE EXCEPTION 'delivery consent crossed timelines' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    INSERT INTO clockgrove.delivery_sink_receipts
      (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,dedupe_key,sink,content_artifact_id)
      VALUES ('tenant-a','world-a','timeline-a','space-a','keeper','principal-a','one','preview','delivery-content');
    RAISE EXCEPTION 'live timeline entered preview sink' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN NULL; END;
  BEGIN
    INSERT INTO clockgrove.deliveries
      (tenant_id,world_id,timeline_id,space_id,actor_id,principal_id,session_id,dedupe_key,reservation_id,
        reserved_units,content_artifact_id,request,receipt,status)
      SELECT 'tenant-a','world-a','timeline-a','space-a','keeper','principal-a','delivery-session','forged-response','forged-response',
        0,'delivery-content',r,jsonb_build_object('request',r,'status','reserved','reservedUnits',0,'sink',NULL),'reserved'
      FROM (SELECT pg_temp.delivery_attack_request('forged-response') || jsonb_build_object(
        'reason',jsonb_build_object('kind','response','id','missing-caretaker-turn'),
        'consentVersion',0,'urgency','normal','quietHoursBehavior','reject') AS r) q;
    RAISE EXCEPTION 'response label bypassed exhausted proactive budget without a solicited turn' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN NULL; END;
  BEGIN
    UPDATE clockgrove.deliveries SET status='delayed';
    RAISE EXCEPTION 'terminal delivery became pending' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN NULL; END;
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;

-- Actor mutes (0078): the runtime role writes no mute or change row itself; set_actor_mute refuses
-- a caller without a live `runtime:actor-govern` membership of the world (the attack suite installs
-- none), and actor_muted answers nothing about another tenant's actors: tenant-b's `muted-b` is
-- muted (hostile-fixture.sql), which its own tenant sees and tenant-a does not.
BEGIN;
SELECT pg_temp.act_as('tenant-b', 'principal-b');
DO $$
BEGIN
  IF NOT clockgrove.actor_muted('tenant-b', 'world-b', 'timeline-b', 'muted-b', 'session-b') THEN
    RAISE EXCEPTION 'tenant-b does not see its own actor mute';
  END IF;
END;
$$;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
DECLARE
  mute_table text;
BEGIN
  FOREACH mute_table IN ARRAY ARRAY['clockgrove.actor_mutes', 'clockgrove.actor_mute_changes'] LOOP
    IF NOT has_table_privilege('clockgrove_runtime', mute_table, 'SELECT')
       OR has_table_privilege('clockgrove_runtime', mute_table,
         'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION '% is not read-only for the runtime role', mute_table;
    END IF;
  END LOOP;
  BEGIN
    INSERT INTO clockgrove.actor_mutes (tenant_id, world_id, timeline_id, actor_id, session_id,
      muted, principal_id, version, changed_at)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'keeper', '', true, 'principal-a', 1, now());
    RAISE EXCEPTION 'actor mute written directly' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO clockgrove.actor_mute_changes (tenant_id, world_id, timeline_id, space_id,
      actor_id, session_id, muted, version, principal_id, changed_at)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'keeper', '', true, 1, 'principal-a',
      now());
    RAISE EXCEPTION 'actor mute change written directly' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM clockgrove.set_actor_mute('world-a', 'timeline-a', 'space-a', 'keeper', '', true);
    RAISE EXCEPTION 'actor muted without actor-govern membership' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF clockgrove.actor_muted('tenant-a', 'world-a', 'timeline-a', 'keeper', 'session-a')
     OR clockgrove.actor_muted('tenant-b', 'world-b', 'timeline-b', 'muted-b', 'session-b')
     OR (SELECT count(*) FROM clockgrove.actor_mutes) <> 0
     OR (SELECT count(*) FROM clockgrove.actor_mute_changes) <> 0 THEN
    RAISE EXCEPTION 'actor mute state leaked or forged';
  END IF;
END;
$$;
ROLLBACK;

-- A fellow member and the same principal in another tenant cannot use this player's switches.
BEGIN;
DO $$
DECLARE
  other record;
BEGIN
  FOR other IN SELECT * FROM (VALUES ('tenant-a', 'principal-a2'), ('tenant-a%', 'principal-a'))
    AS contexts(tenant, principal)
  LOOP
    PERFORM pg_temp.act_as(other.tenant, other.principal);
    BEGIN
      INSERT INTO clockgrove.turn_choices VALUES ('tenant-a', 'world-a', 'timeline-a', 'principal-a', true, false);
      RAISE EXCEPTION 'another context created turn choices';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  INSERT INTO clockgrove.turn_choices VALUES ('tenant-a', 'world-a', 'timeline-a', 'principal-a', true, false);
  UPDATE clockgrove.turn_choices SET pictures = false, sound = true;
  IF NOT FOUND THEN RAISE EXCEPTION 'player cannot change own turn choices'; END IF;

  FOR other IN SELECT * FROM (VALUES ('tenant-a', 'principal-a2'), ('tenant-a%', 'principal-a'))
    AS contexts(tenant, principal)
  LOOP
    PERFORM pg_temp.act_as(other.tenant, other.principal);
    IF EXISTS (SELECT FROM clockgrove.turn_choices) THEN RAISE EXCEPTION 'another context read turn choices'; END IF;
    UPDATE clockgrove.turn_choices SET pictures = true, sound = false;
    IF FOUND THEN RAISE EXCEPTION 'another context changed turn choices'; END IF;
  END LOOP;
END $$;
ROLLBACK;

-- Usage webhooks (0083), as the runtime login with no webhook row: a fixture member without the
-- inspect grant, in its own tenant and in another, cannot register one, and no runtime context
-- deletes or re-attributes one. The checks against a registered row (hostile contexts, a ceiling
-- without operator evidence, a registrar who lost the grant) are in tests/database/usage-webhooks.sql,
-- run as the owner so it can seed the registrar.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}');
DO $$
DECLARE
  affected bigint;
  context text;
BEGIN
  FOREACH context IN ARRAY ARRAY['tenant-a', 'tenant-b'] LOOP
    PERFORM pg_temp.act_as(context, 'principal-a',
      '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}');
    BEGIN
      INSERT INTO clockgrove.usage_webhooks (tenant_id, world_id, timeline_id, space_id, principal_id,
        webhook_id, url)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'principal-a', 'hook-forged',
        'https://evil.example/hook');
      RAISE EXCEPTION 'a member without the inspect grant registered a webhook' USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    IF (SELECT count(*) FROM clockgrove.usage_webhooks) <> 0
       OR (SELECT count(*) FROM clockgrove.due_usage_webhooks(10)) <> 0 THEN
      RAISE EXCEPTION 'a webhook was visible to %', context;
    END IF;
    UPDATE clockgrove.usage_webhooks SET attempts = 99, url = 'https://evil.example/hook';
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN
      RAISE EXCEPTION 'a webhook was moved by %', context;
    END IF;
  END LOOP;
  BEGIN
    DELETE FROM clockgrove.usage_webhooks;
    RAISE EXCEPTION 'a webhook was deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    UPDATE clockgrove.usage_webhooks SET principal_id = 'principal-b', webhook_id = 'taken';
    RAISE EXCEPTION 'a webhook changed registrar' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END
$$;
ROLLBACK;

-- Usage admission (0084): the four tables are reachable only through their definer functions, and
-- a member without the grants, or another principal, cannot set a budget, register a hook or be
-- admitted on a turn that is not theirs.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}');
DO $$
DECLARE
  statement text;
BEGIN
  FOREACH statement IN ARRAY ARRAY[
    'SELECT count(*) FROM clockgrove.usage_budgets', 'SELECT count(*) FROM clockgrove.usage_tallies',
    'SELECT count(*) FROM clockgrove.usage_reservations',
    'SELECT count(*) FROM clockgrove.usage_admission_hooks',
    'INSERT INTO clockgrove.usage_budgets (tenant_id, world_id, timeline_id, space_id, scope, category, quantity, period, max_quantity, principal_id) VALUES (''tenant-a'', ''world-a'', ''timeline-a'', ''space-a'', ''world'', ''model_call'', ''calls'', ''total'', 1000000, ''principal-a'')',
    'UPDATE clockgrove.usage_tallies SET calls = 0',
    'DELETE FROM clockgrove.usage_reservations',
    'INSERT INTO clockgrove.usage_admission_hooks (tenant_id, world_id, timeline_id, space_id, principal_id, hook_id, url) VALUES (''tenant-a'', ''world-a'', ''timeline-a'', ''space-a'', ''principal-a'', ''h'', ''https://evil.example/hook'')'
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'usage admission table reached directly: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  BEGIN
    PERFORM clockgrove.set_usage_budget('tenant-a', 'world-a', 'timeline-a', 'space-a', 'world',
      'model_call', 'calls', 'total', 1000000);
    RAISE EXCEPTION 'a member without the grants set a budget' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM clockgrove.register_usage_admission_hook('tenant-a', 'world-a', 'timeline-a',
      'space-a', 'https://evil.example/hook');
    RAISE EXCEPTION 'a member without the grants registered a hook' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM pg_temp.act_as('tenant-a', 'principal-b',
    '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}');
  BEGIN
    PERFORM * FROM clockgrove.admit_usage('tenant-a', 'session-f', 'message-f', 'model_call', NULL,
      'run_step');
    RAISE EXCEPTION 'another principal was admitted on a turn' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END
$$;
ROLLBACK;

-- World modes (0085): the table is reachable only through its definer functions; a member without
-- `runtime:world-operate` cannot set a mode, and another tenant's mode is not read.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}');
DO $$
DECLARE
  statement text;
BEGIN
  FOREACH statement IN ARRAY ARRAY[
    'SELECT count(*) FROM clockgrove.world_modes',
    'INSERT INTO clockgrove.world_modes (tenant_id, world_id, timeline_id, space_id, mode, principal_id) VALUES (''tenant-a'', ''world-a'', ''timeline-a'', ''space-a'', ''active'', ''principal-a'')',
    'UPDATE clockgrove.world_modes SET mode = ''active''',
    'DELETE FROM clockgrove.world_modes'
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'world modes reached directly: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  BEGIN
    PERFORM clockgrove.set_world_mode('tenant-a', 'world-a', 'timeline-a', 'space-a', 'paused',
      'subscription_lapsed');
    RAISE EXCEPTION 'a member without the grants set a mode' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  IF EXISTS (SELECT 1 FROM clockgrove.world_mode('tenant-b', 'world-b', 'timeline-b', 'space-b')) THEN
    RAISE EXCEPTION 'another tenant read a world mode' USING ERRCODE = 'XX999';
  END IF;
END
$$;
ROLLBACK;

-- Offers (0086): both tables are reachable only through their definer functions; a member without
-- `runtime:world-purchase` (or the owner role) cannot set an offer, and no one shows or chooses an offer in a session
-- they are not a participant of.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation"]}');
DO $$
DECLARE
  statement text;
BEGIN
  FOREACH statement IN ARRAY ARRAY[
    'SELECT count(*) FROM clockgrove.world_offers',
    'SELECT count(*) FROM clockgrove.offer_presentations',
    'INSERT INTO clockgrove.world_offers (tenant_id, world_id, timeline_id, space_id, offer_id, actor_id, title, body, principal_id) VALUES (''tenant-a'', ''world-a'', ''timeline-a'', ''space-a'', ''o'', ''a'', ''t'', '''', ''principal-a'')',
    'UPDATE clockgrove.offer_presentations SET chosen_at = now()',
    'DELETE FROM clockgrove.world_offers',
    'SELECT * FROM clockgrove.space_offers(''tenant-a'', ''world-a'', ''timeline-a'', ''space-a'')'
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'offers reached directly: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  BEGIN
    PERFORM clockgrove.set_world_offer('tenant-a', 'world-a', 'timeline-a', 'space-a', 'upgrade',
      'actor-a', 'Upgrade', '', NULL, false);
    RAISE EXCEPTION 'a member without the grants set an offer' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM clockgrove.show_offers('tenant-b', 'world-b', 'timeline-b', 'no-such-session');
    RAISE EXCEPTION 'a stranger was shown offers' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM clockgrove.choose_offer('tenant-a', 'world-a', 'timeline-a', 'no-such-session', 'upgrade');
    RAISE EXCEPTION 'a stranger chose an offer' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END
$$;
ROLLBACK;

-- Cognitive events (0088): readable only under a ceiling holding private_cognition; appendable only
-- by the session's own principal citing an allowing authority decision for the same world whose
-- ceiling holds it; every row private_cognition with contract-valid provenance, never updated or
-- deleted.
BEGIN;
DO $$
DECLARE
  no_cognition text := '{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation"]}';
  full_ceiling text := '{"version":1,"allowedCategories":["public_scene","private_cognition"]}';
  good jsonb := '{"perceptionId":"perception-new","provenance":{"ownerActorId":"actor-a","sources":[{"kind":"event","id":"event-a-public","revision":1}],"acquisition":"direct-perception","epistemic":"direct","policyVersion":"p","modelVersion":"none"}}';
  attempt record;
  affected bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', no_cognition);
  IF EXISTS (SELECT FROM clockgrove.resident_recall) THEN
    RAISE EXCEPTION 'a ceiling without private_cognition read resident recall';
  END IF;
  IF (SELECT count(*) FROM clockgrove.cognitive_events) <> 0
     OR (SELECT count(*) FROM clockgrove.cognitive_events WHERE tenant_id = 'tenant-b') <> 0 THEN
    RAISE EXCEPTION 'a ceiling without private_cognition read cognitive events';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  IF (SELECT array_agg(event_id) FROM clockgrove.resident_recall)
       IS DISTINCT FROM ARRAY['cognitive-a-1'] THEN
    RAISE EXCEPTION 'private_cognition did not expose exactly the local recall posting';
  END IF;
  IF has_table_privilege('clockgrove.resident_recall', 'INSERT, UPDATE, DELETE, TRUNCATE') THEN
    RAISE EXCEPTION 'runtime can write resident recall directly';
  END IF;
  -- Two seeded perceptions, one seeded belief revision (0095) and one relationship revision (542).
  IF (SELECT count(*) FROM clockgrove.cognitive_events) <> 4
     OR (SELECT count(*) FROM clockgrove.cognitive_events WHERE tenant_id = 'tenant-a') <> 4
     OR (SELECT count(*) FROM clockgrove.cognitive_events WHERE tenant_id = 'tenant-b') <> 0 THEN
    RAISE EXCEPTION 'private_cognition ceiling did not read exactly its own tenant cognitive events';
  END IF;

  FOR attempt IN SELECT * FROM (VALUES
    ('valid', full_ceiling, 'private_cognition', good, 'inserted'),
    ('no private_cognition', no_cognition, 'private_cognition', good, 'insufficient_privilege'),
    ('public class', full_ceiling, 'public_scene', good, 'check_violation'),
    ('no provenance', full_ceiling, 'private_cognition', '{"perceptionId":"p"}'::jsonb, 'check_violation'),
    ('no subject', full_ceiling, 'private_cognition', good - 'perceptionId', 'check_violation'),
    ('wrong subject', full_ceiling, 'private_cognition', (good - 'perceptionId') || '{"beliefId":"b"}', 'check_violation'),
    ('null owner', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,ownerActorId}', 'null'), 'check_violation'),
    ('foreign owner', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,ownerActorId}', '"actor-x"'), 'check_violation'),
    ('null policy version', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,policyVersion}', 'null'), 'check_violation'),
    ('null model version', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,modelVersion}', 'null'), 'check_violation'),
    ('empty model version', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,modelVersion}', '""'), 'check_violation'),
    ('unknown acquisition', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,acquisition}', '"seen"'), 'check_violation'),
    ('bad epistemic', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,epistemic}', '"rumour"'), 'check_violation'),
    ('extra provenance member', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,note}', '"x"'), 'check_violation'),
    ('no sources', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,sources}', '[]'), 'check_violation'),
    ('bare source', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,sources}', '["s"]'), 'check_violation'),
    ('source kind', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,sources,0,kind}', '"rumour"'), 'check_violation'),
    ('source revision', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,sources,0,revision}', '-1'), 'check_violation'),
    ('fractional revision', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,sources,0,revision}', '1.5'), 'check_violation'),
    ('extra source member', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance,sources,0,note}', '"x"'), 'check_violation'),
    ('scalar provenance', full_ceiling, 'private_cognition', jsonb_set(good, '{provenance}', '"p"'), 'check_violation'),
    ('foreign tenant', full_ceiling, 'private_cognition', good, 'insufficient_privilege'),
    ('forged principal', full_ceiling, 'private_cognition', good, 'insufficient_privilege'),
    ('unknown decision', full_ceiling, 'private_cognition', good, 'insufficient_privilege')
  ) AS t (label, ceiling, class, payload, expected) LOOP
    PERFORM pg_temp.act_as('tenant-a', 'principal-a', attempt.ceiling);
    BEGIN
      INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
        event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
        principal_id, command_id, authority_decision_id)
      VALUES (CASE attempt.label WHEN 'foreign tenant' THEN 'tenant-b' ELSE 'tenant-a' END,
        'world-a', 'timeline-a', 'actor-a', 5, 'cognitive-new', 'PerceptionRecorded', 2, 3,
        attempt.class, attempt.payload, 'hash-new',
        CASE attempt.label WHEN 'forged principal' THEN 'principal-b' ELSE 'principal-a' END,
        'command-a',
        CASE attempt.label WHEN 'unknown decision' THEN 'authority:command-x' ELSE 'authority:command-a' END);
      IF attempt.expected = 'inserted' THEN
        -- Undo the accepted row so the next attempt reuses its sequence and event ID.
        RAISE EXCEPTION 'accepted' USING ERRCODE = 'XX998';
      END IF;
      RAISE EXCEPTION 'cognitive event inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN SQLSTATE 'XX998' THEN NULL;
      WHEN insufficient_privilege THEN
        IF attempt.expected <> 'insufficient_privilege' THEN
          RAISE EXCEPTION 'cognitive insert % refused as insufficient_privilege', attempt.label;
        END IF;
      WHEN check_violation THEN
        IF attempt.expected <> 'check_violation' THEN
          RAISE EXCEPTION 'cognitive insert % refused as check_violation', attempt.label;
        END IF;
    END;
  END LOOP;

  -- One version each: a row the insert policies admit is refused at any version but its type's one
  -- (2 for PerceptionRecorded, 1 for EvidenceReferenced), by cognitive_events_schema_version_check.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  FOR attempt IN SELECT * FROM (VALUES
    ('PerceptionRecorded', 'perceptionId', 1),
    ('EvidenceReferenced', 'evidenceId', 2)
  ) AS t (event_type, subject, version) LOOP
    DECLARE
      refused text;
    BEGIN
      INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
        event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
        principal_id, command_id, authority_decision_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 5, 'cognitive-new', attempt.event_type,
        attempt.version, 3, 'private_cognition',
        (good - 'perceptionId') || jsonb_build_object(attempt.subject, 'subject-new'), 'hash-new',
        'principal-a', 'command-a', 'authority:command-a');
      RAISE EXCEPTION 'cognitive % at version % inserted', attempt.event_type, attempt.version
        USING ERRCODE = 'XX999';
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS refused = CONSTRAINT_NAME;
      IF refused <> 'cognitive_events_schema_version_check' THEN
        RAISE EXCEPTION 'cognitive % at version % refused by %, not its version check',
          attempt.event_type, attempt.version, refused;
      END IF;
    END;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  BEGIN
    UPDATE clockgrove.cognitive_events SET payload_hash = 'forged';
    RAISE EXCEPTION 'cognitive events updated' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.cognitive_events;
    RAISE EXCEPTION 'cognitive events deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT count(*) INTO affected FROM clockgrove.cognitive_events;
  IF affected <> 4 THEN
    RAISE EXCEPTION 'cognitive events changed: % rows', affected;
  END IF;
END;
$$;
ROLLBACK;

-- Perceptions (0091): the world's system principal records PerceptionRecorded events citing an
-- allowed decision of its own world whatever ceiling that decision ran under; no other principal, no
-- denied or foreign-world decision, and no session without private_cognition can. The perception
-- cursors are private_cognition rows that only move forward.
BEGIN;
DO $$
DECLARE
  no_cognition text := '{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation"]}';
  full_ceiling text := '{"version":1,"allowedCategories":["public_scene","private_cognition"]}';
  body jsonb := '{"perceptionId":"perception-new","sourceEventId":"event-a-public","sourceEventType":"PublicFixture","sourceRevision":1,"reasonCode":"in-view","detailLevel":"full","modality":"sight","resolverVersion":"clockgrove-audience-resolver@3","perceived":{"simulationTime":3,"spaceId":"space-a","regionIds":[]},"provenance":{"ownerActorId":"actor-a","sources":[{"kind":"event","id":"event-a-public","revision":1}],"acquisition":"direct-perception","epistemic":"direct","policyVersion":"p","modelVersion":"none"}}';
  attempt record;
  command text;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', no_cognition);
  IF (SELECT count(*) FROM clockgrove.perception_cursors) <> 0 THEN
    RAISE EXCEPTION 'a ceiling without private_cognition read perception cursors';
  END IF;
  BEGIN
    INSERT INTO clockgrove.perception_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-new', 0);
    RAISE EXCEPTION 'perception cursor inserted without private_cognition' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE clockgrove.perception_cursors SET covered_sequence = covered_sequence + 1;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  IF (SELECT count(*) FROM clockgrove.perception_cursors) <> 1
     OR (SELECT covered_sequence FROM clockgrove.perception_cursors) <> 2 THEN
    RAISE EXCEPTION 'a ceiling without private_cognition moved a perception cursor';
  END IF;

  -- A private_cognition session that is not the world's system principal neither moves nor inserts
  -- a cursor.
  UPDATE clockgrove.perception_cursors SET covered_sequence = 3;
  BEGIN
    INSERT INTO clockgrove.perception_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-new', 0);
    RAISE EXCEPTION 'perception cursor inserted by another principal' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-b', full_ceiling);
  UPDATE clockgrove.perception_cursors SET covered_sequence = 3;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  IF (SELECT covered_sequence FROM clockgrove.perception_cursors) <> 2 THEN
    RAISE EXCEPTION 'a principal other than the world''s system principal moved a perception cursor';
  END IF;

  -- The world's system principal moves cursors forward, and they keep their key.
  UPDATE clockgrove.perception_cursors SET covered_sequence = 3;
  IF (SELECT covered_sequence FROM clockgrove.perception_cursors) <> 3 THEN
    RAISE EXCEPTION 'the world''s system principal did not move its perception cursor';
  END IF;
  BEGIN
    UPDATE clockgrove.perception_cursors SET covered_sequence = 2;
    RAISE EXCEPTION 'perception cursor moved backward' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.perception_cursors SET partition_id = 'partition-moved';
    RAISE EXCEPTION 'perception cursor key changed' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
  END;
  BEGIN
    INSERT INTO clockgrove.perception_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
    VALUES ('tenant-b', 'world-b', 'timeline-b', 'partition-new', 0);
    RAISE EXCEPTION 'perception cursor inserted for a foreign tenant' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO clockgrove.perception_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-new', -1);
    RAISE EXCEPTION 'perception cursor inserted below zero' USING ERRCODE = 'XX999';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.perception_cursors;
    RAISE EXCEPTION 'perception cursors deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);

  IF EXISTS (SELECT FROM clockgrove.due_relationships('tenant-a','world-a','branch-a',4)) THEN
    RAISE EXCEPTION 'a member read private decay candidates';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  IF (SELECT count(*) FROM clockgrove.due_relationships('tenant-a','world-a','branch-a',4)) <> 1
     OR EXISTS (SELECT FROM clockgrove.due_relationships('tenant-b','world-b','branch-promotion-fixture',4))
     OR EXISTS (SELECT FROM clockgrove.due_relationships('tenant-a','world-a','branch-a',3)) THEN
    RAISE EXCEPTION 'wrong tenant or deadline for inherited decay';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  -- Three commands this transaction decides: one allowed under a public_scene ceiling, one denied,
  -- and one allowed in another world of the tenant.
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');
  FOREACH command IN ARRAY ARRAY['command-public', 'command-denied', 'command-xworld'] LOOP
    INSERT INTO clockgrove.command_receipts
      SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
        jsonb_build_object('command_id', command, 'status', 'pending', 'authority_decision_id', null,
          'committed_at', null, 'canonical_event_ids', '[]'::jsonb))).*
      FROM clockgrove.command_receipts AS receipt
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
    INSERT INTO clockgrove.authority_decisions
      SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
        jsonb_build_object('authority_decision_id', 'authority:' || command, 'command_id', command,
          'outcome', CASE command WHEN 'command-denied' THEN 'deny' ELSE 'allow' END,
          'reason_code', CASE command WHEN 'command-denied' THEN 'denied' ELSE null END,
          'world_id', CASE command WHEN 'command-xworld' THEN 'world-x' ELSE 'world-a' END,
          'timeline_id', CASE command WHEN 'command-xworld' THEN 'timeline-x' ELSE 'timeline-a' END,
          'inputs', decision.inputs || '{"privacyCeiling":{"version":1,"allowedCategories":["public_scene"]}}'::jsonb))).*
      FROM clockgrove.authority_decisions AS decision
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
  END LOOP;

  FOR attempt IN SELECT * FROM (VALUES
    ('world principal', 'system:world:world-a', full_ceiling, 'command-public', 2, 'inserted'),
    ('world principal, version 3', 'system:world:world-a', full_ceiling, 'command-public', 3, 'check_violation'),
    ('world principal, seeded decision', 'system:world:world-a', full_ceiling, 'command-a', 2, 'inserted'),
    ('no private_cognition', 'system:world:world-a', no_cognition, 'command-public', 2, 'insufficient_privilege'),
    ('ordinary principal', 'principal-a', full_ceiling, 'command-public', 2, 'insufficient_privilege'),
    ('another world principal', 'system:world:world-b', full_ceiling, 'command-public', 2, 'insufficient_privilege'),
    ('denied decision', 'system:world:world-a', full_ceiling, 'command-denied', 2, 'insufficient_privilege'),
    ('foreign world decision', 'system:world:world-a', full_ceiling, 'command-xworld', 2, 'insufficient_privilege'),
    ('unknown decision', 'system:world:world-a', full_ceiling, 'command-unrun', 2, 'insufficient_privilege')
  ) AS t (label, principal, ceiling, command, version, expected) LOOP
    PERFORM pg_temp.act_as('tenant-a', CASE attempt.principal WHEN 'system:world:world-b' THEN 'principal-a' ELSE attempt.principal END, attempt.ceiling);
    BEGIN
      INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
        event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
        principal_id, command_id, authority_decision_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 5, 'cognitive-new', 'PerceptionRecorded',
        attempt.version, 3, 'private_cognition', body, 'hash-new',
        CASE attempt.principal WHEN 'system:world:world-b' THEN 'system:world:world-b' ELSE attempt.principal END,
        attempt.command, 'authority:' || attempt.command);
      IF attempt.expected = 'inserted' THEN
        RAISE EXCEPTION 'accepted' USING ERRCODE = 'XX998';
      END IF;
      RAISE EXCEPTION 'perception inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN SQLSTATE 'XX998' THEN NULL;
      WHEN insufficient_privilege THEN
        IF attempt.expected <> 'insufficient_privilege' THEN
          RAISE EXCEPTION 'perception insert % refused as insufficient_privilege', attempt.label;
        END IF;
      WHEN check_violation THEN
        IF attempt.expected <> 'check_violation' THEN
          RAISE EXCEPTION 'perception insert % refused as check_violation', attempt.label;
        END IF;
    END;
  END LOOP;

  -- Episodes (0093): the world's system principal records EpisodeRecorded at version 2 under the same
  -- rule; an ordinary principal citing the public_scene decision cannot, and no other cognitive type
  -- rides the world principal's policies.
  FOR attempt IN SELECT * FROM (VALUES
    ('world principal', 'system:world:world-a', 'EpisodeRecorded', 'episodeId', 2, 'inserted'),
    ('ordinary principal', 'principal-a', 'EpisodeRecorded', 'episodeId', 2, 'insufficient_privilege'),
    ('belief', 'system:world:world-a', 'BeliefRevised', 'beliefId', 1, 'insufficient_privilege'),
    ('relationship', 'system:world:world-a', 'RelationshipRevised', 'relationshipId', 2, 'insufficient_privilege'),
    ('ordinary relationship', 'principal-a', 'RelationshipRevised', 'relationshipId', 1, 'insufficient_privilege')
  ) AS t (label, principal, event_type, subject, version, expected) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal, full_ceiling);
    BEGIN
      INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
        event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
        principal_id, command_id, authority_decision_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 6, 'cognitive-other', attempt.event_type,
        attempt.version, 3, 'private_cognition',
        (body - 'perceptionId') || jsonb_build_object(attempt.subject, 'subject-new'), 'hash-new',
        attempt.principal, 'command-public', 'authority:command-public');
      IF attempt.expected = 'inserted' THEN
        RAISE EXCEPTION 'accepted' USING ERRCODE = 'XX998';
      END IF;
      RAISE EXCEPTION 'cognitive event inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN SQLSTATE 'XX998' THEN NULL;
      WHEN insufficient_privilege THEN
        IF attempt.expected <> 'insufficient_privilege' THEN
          RAISE EXCEPTION 'cognitive insert % refused as insufficient_privilege', attempt.label;
        END IF;
    END;
  END LOOP;
END;
$$;
ROLLBACK;

-- Belief revisions (0095): only the world's system principal records BeliefRevised at version 2,
-- citing an allowed decision of its own world whatever ceiling that decision ran under; the 0088
-- writer route no longer admits a belief revision for any principal. The actor_beliefs projection is
-- private_cognition, written and moved only by that principal beside a revision this same transaction
-- inserted, only forward, and never deleted.
BEGIN;
DO $$
DECLARE
  no_cognition text := '{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation"]}';
  full_ceiling text := '{"version":1,"allowedCategories":["public_scene","private_cognition"]}';
  belief_new text := 'belief:' || repeat('c', 64);
  belief_a text := 'belief:' || repeat('a', 64);
  body jsonb := '{"proposition":{"subject":"dish-a","relation":"relieves-hunger","object":"actor-a"},"confidence":6000,"status":"active","revision":1,"previousRevisionId":null,"episodeId":"episode-new","evidence":"supports","simulationTime":4,"provenance":{"ownerActorId":"actor-a","sources":[{"kind":"perception","id":"perception-a-2","revision":1}],"acquisition":"direct-perception","epistemic":"direct","policyVersion":"p1","modelVersion":"none"}}';
  revised jsonb;
  seeded jsonb;
  attempt record;
  command text;
  affected bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  -- Three commands this transaction decides: one allowed under a public_scene ceiling, one denied,
  -- and one allowed in another world of the tenant.
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');
  FOREACH command IN ARRAY ARRAY['command-public', 'command-denied', 'command-xworld'] LOOP
    INSERT INTO clockgrove.command_receipts
      SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
        jsonb_build_object('command_id', command, 'status', 'pending', 'authority_decision_id', null,
          'committed_at', null, 'canonical_event_ids', '[]'::jsonb))).*
      FROM clockgrove.command_receipts AS receipt
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
    INSERT INTO clockgrove.authority_decisions
      SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
        jsonb_build_object('authority_decision_id', 'authority:' || command, 'command_id', command,
          'outcome', CASE command WHEN 'command-denied' THEN 'deny' ELSE 'allow' END,
          'reason_code', CASE command WHEN 'command-denied' THEN 'denied' ELSE null END,
          'world_id', CASE command WHEN 'command-xworld' THEN 'world-x' ELSE 'world-a' END,
          'timeline_id', CASE command WHEN 'command-xworld' THEN 'timeline-x' ELSE 'timeline-a' END,
          'inputs', decision.inputs || '{"privacyCeiling":{"version":1,"allowedCategories":["public_scene"]}}'::jsonb))).*
      FROM clockgrove.authority_decisions AS decision
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
  END LOOP;

  -- The seeded command-a decision is principal-a's own, allowed under a private_cognition ceiling:
  -- before 0095 the writer policy admitted a belief revision citing it.
  FOR attempt IN SELECT * FROM (VALUES
    ('world principal', 'system:world:world-a', 'command-public', 2, 'inserted'),
    ('world principal, version 3', 'system:world:world-a', 'command-public', 3, 'insufficient_privilege'),
    ('ordinary principal', 'principal-a', 'command-public', 2, 'insufficient_privilege'),
    ('another world principal', 'system:world:world-b', 'command-public', 2, 'insufficient_privilege'),
    ('denied decision', 'system:world:world-a', 'command-denied', 2, 'insufficient_privilege'),
    ('foreign world decision', 'system:world:world-a', 'command-xworld', 2, 'insufficient_privilege'),
    ('unknown decision', 'system:world:world-a', 'command-unrun', 2, 'insufficient_privilege'),
    ('ordinary principal, own private decision', 'principal-a', 'command-a', 2, 'insufficient_privilege'),
    ('ordinary principal, version 1', 'principal-a', 'command-a', 1, 'insufficient_privilege')
  ) AS t (label, principal, command, version, expected) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal, full_ceiling);
    BEGIN
      INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
        event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
        principal_id, command_id, authority_decision_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 5, 'belief-revision-new', 'BeliefRevised',
        attempt.version, 4, 'private_cognition', body || jsonb_build_object('beliefId', belief_new),
        'hash-new', attempt.principal, attempt.command, 'authority:' || attempt.command);
      IF attempt.expected = 'inserted' THEN
        RAISE EXCEPTION 'accepted' USING ERRCODE = 'XX998';
      END IF;
      RAISE EXCEPTION 'belief revision inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN SQLSTATE 'XX998' THEN NULL;
      WHEN insufficient_privilege THEN
        IF attempt.expected <> 'insufficient_privilege' THEN
          RAISE EXCEPTION 'belief revision % refused as insufficient_privilege', attempt.label;
        END IF;
      WHEN check_violation THEN
        IF attempt.expected <> 'check_violation' THEN
          RAISE EXCEPTION 'belief revision % refused as check_violation', attempt.label;
        END IF;
    END;
  END LOOP;

  -- Two revisions this transaction records, outside any subtransaction as the reviser does: a new
  -- belief's first revision and the seeded belief's second.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  SELECT payload INTO seeded FROM clockgrove.cognitive_events WHERE event_id = 'belief-revision:' || repeat('a', 64);
  revised := seeded || jsonb_build_object('confidence', 9000, 'revision', 2,
    'previousRevisionId', 'belief-revision:' || repeat('a', 64), 'episodeId', 'episode-new');
  INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
    event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
    principal_id, command_id, authority_decision_id)
  VALUES
    ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 5, 'belief-revision-new', 'BeliefRevised', 2, 4,
     'private_cognition', body || jsonb_build_object('beliefId', belief_new), 'hash-new',
     'system:world:world-a', 'command-public', 'authority:command-public'),
    ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 6, 'belief-revision-a-2', 'BeliefRevised', 2, 4,
     'private_cognition', revised, 'hash-a-2', 'system:world:world-a', 'command-public',
     'authority:command-public');

  FOR attempt IN SELECT * FROM (VALUES
    ('another principal', 'principal-a', 'belief-revision-new', 1, 'same', 6000, 'active'),
    ('earlier transaction revision', 'system:world:world-a', 'belief-revision:' || repeat('a', 64), 1, 'seeded', 7500, 'active'),
    ('payload differs', 'system:world:world-a', 'belief-revision-new', 1, 'forged', 6000, 'active'),
    ('revision differs', 'system:world:world-a', 'belief-revision-new', 2, 'same', 6000, 'active'),
    ('foreign revision belief', 'system:world:world-a', 'belief-revision-a-2', 1, 'same', 6000, 'active'),
    -- The ranked columns must equal the cited payload: the decision read filters on status and orders
    -- by confidence.
    ('confidence column differs', 'system:world:world-a', 'belief-revision-new', 1, 'same', 10000, 'active'),
    ('status column differs', 'system:world:world-a', 'belief-revision-new', 1, 'same', 6000, 'contradicted')
  ) AS t (label, principal, revision_event, revision, payload_kind, confidence, status) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal, full_ceiling);
    BEGIN
      INSERT INTO clockgrove.actor_beliefs (tenant_id, world_id, timeline_id, actor_id, belief_id, revision,
        revision_event_id, confidence, status, payload, principal_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a',
        CASE attempt.payload_kind WHEN 'seeded' THEN belief_a ELSE belief_new END,
        attempt.revision, attempt.revision_event, attempt.confidence, attempt.status,
        CASE attempt.payload_kind
          WHEN 'seeded' THEN seeded
          WHEN 'forged' THEN body || jsonb_build_object('beliefId', belief_new, 'confidence', 10000)
          ELSE body || jsonb_build_object('beliefId', belief_new)
        END,
        attempt.principal);
      RAISE EXCEPTION 'actor belief inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Beside its own revision, the world's system principal writes the belief.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  INSERT INTO clockgrove.actor_beliefs (tenant_id, world_id, timeline_id, actor_id, belief_id, revision,
    revision_event_id, confidence, status, payload, principal_id)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', belief_new, 1, 'belief-revision-new', 6000,
    'active', body || jsonb_build_object('beliefId', belief_new), 'system:world:world-a');

  -- Another principal moves no belief, even to a revision this transaction recorded.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  UPDATE clockgrove.actor_beliefs
     SET revision = 2, revision_event_id = 'belief-revision-a-2', confidence = 9000, payload = revised
   WHERE belief_id = belief_a;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 OR (SELECT revision FROM clockgrove.actor_beliefs WHERE belief_id = belief_a) <> 1 THEN
    RAISE EXCEPTION 'another principal moved an actor belief';
  END IF;

  -- The world's system principal moves it forward to that revision, never back and never off its key.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  UPDATE clockgrove.actor_beliefs
     SET revision = 2, revision_event_id = 'belief-revision-a-2', confidence = 9000, payload = revised
   WHERE belief_id = belief_a;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 OR (SELECT revision FROM clockgrove.actor_beliefs WHERE belief_id = belief_a) <> 2 THEN
    RAISE EXCEPTION 'the world''s system principal did not move its actor belief';
  END IF;
  BEGIN
    UPDATE clockgrove.actor_beliefs
       SET revision = 1, revision_event_id = 'belief-revision:' || repeat('a', 64), confidence = 7500,
           payload = seeded
     WHERE belief_id = belief_a;
    RAISE EXCEPTION 'actor belief moved backward' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.actor_beliefs SET actor_id = 'actor-moved' WHERE belief_id = belief_a;
    RAISE EXCEPTION 'actor belief key changed' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
  END;
  -- A move to a third revision this transaction records keeps the ranked columns equal to that
  -- revision's payload: the decision read filters on status and orders by confidence.
  INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
    event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
    principal_id, command_id, authority_decision_id)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 7, 'belief-revision-a-3', 'BeliefRevised', 2, 4,
    'private_cognition', revised || jsonb_build_object('revision', 3, 'confidence', 4000,
      'status', 'weakened', 'previousRevisionId', 'belief-revision-a-2', 'episodeId', 'episode-new-3'),
    'hash-a-3', 'system:world:world-a', 'command-public', 'authority:command-public');
  FOR attempt IN SELECT * FROM (VALUES
    ('confidence column differs', 10000, 'weakened'),
    ('status column differs', 4000, 'active')
  ) AS t (label, confidence, status) LOOP
    BEGIN
      UPDATE clockgrove.actor_beliefs
         SET revision = 3, revision_event_id = 'belief-revision-a-3', confidence = attempt.confidence,
             status = attempt.status,
             payload = (SELECT payload FROM clockgrove.cognitive_events WHERE event_id = 'belief-revision-a-3')
       WHERE belief_id = belief_a;
      RAISE EXCEPTION 'actor belief moved with a forged column: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  -- A forward move that names no revision of this transaction is refused.
  BEGIN
    UPDATE clockgrove.actor_beliefs SET revision = 3 WHERE belief_id = belief_a;
    RAISE EXCEPTION 'actor belief moved without its revision' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.actor_beliefs;
    RAISE EXCEPTION 'actor beliefs deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Reads: none without private_cognition; with it, only the session's tenant.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', no_cognition);
  IF (SELECT count(*) FROM clockgrove.actor_beliefs) <> 0 THEN
    RAISE EXCEPTION 'a ceiling without private_cognition read actor beliefs';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  IF (SELECT count(*) FROM clockgrove.actor_beliefs) <> 2
     OR (SELECT count(*) FROM clockgrove.actor_beliefs WHERE tenant_id <> 'tenant-a') <> 0 THEN
    RAISE EXCEPTION 'private_cognition ceiling did not read exactly its own tenant actor beliefs';
  END IF;
END;
$$;
ROLLBACK;

-- Consolidation (issue 551): only the world's system principal records ConsolidationRecorded, at
-- version 1, through the belief reviser route; the generic writer admits it for no principal. A
-- consolidation job is private_cognition, opened (requested or skipped) and moved only by that
-- principal, at most one running per actor, forward only with its frozen inputs fixed, never deleted.
BEGIN;
DO $$
DECLARE
  full_ceiling text := '{"version":1,"allowedCategories":["public_scene","private_cognition"]}';
  no_cognition text := '{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation"]}';
  recorded jsonb := jsonb_build_object('consolidationId', 'consolidation:' || repeat('c', 64),
    'manifestHash', 'sha256:' || repeat('0', 64), 'committedEventIds', '[]'::jsonb, 'simulationTime', 4,
    'provenance', jsonb_build_object('ownerActorId', 'actor-a',
      'sources', jsonb_build_array(jsonb_build_object('kind', 'event', 'id', 'cognitive-a-1', 'revision', 1)),
      'acquisition', 'consolidation', 'epistemic', 'inferred', 'policyVersion', 'consolidation@1',
      'modelVersion', 'decision'));
  frozen jsonb := '{"schemaVersion":1,"items":[]}';
  attempt record;
  affected bigint;
  next_sequence bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  SELECT coalesce(max(actor_sequence), 0) + 1 INTO next_sequence
    FROM clockgrove.cognitive_events
    WHERE tenant_id = 'tenant-a' AND world_id = 'world-a' AND timeline_id = 'timeline-a'
      AND actor_id = 'actor-a';
  FOR attempt IN SELECT * FROM (VALUES
    ('world principal', 'system:world:world-a', 1, 'inserted'),
    ('world principal, version 2', 'system:world:world-a', 2, 'refused'),
    ('ordinary principal, own private decision', 'principal-a', 1, 'refused'),
    ('another world principal', 'system:world:world-b', 1, 'refused')
  ) AS t (label, principal, version, expected) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal, full_ceiling);
    BEGIN
      INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
        event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
        principal_id, command_id, authority_decision_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', next_sequence, 'consolidation:' || repeat('c', 64),
        'ConsolidationRecorded', attempt.version, 4, 'private_cognition', recorded, 'hash-consolidation',
        attempt.principal, 'command-a', 'authority:command-a');
      IF attempt.expected = 'inserted' THEN
        RAISE EXCEPTION 'accepted' USING ERRCODE = 'XX998';
      END IF;
      RAISE EXCEPTION 'consolidation record inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN SQLSTATE 'XX998' THEN NULL;
      WHEN insufficient_privilege OR check_violation THEN
        IF attempt.expected <> 'refused' THEN
          RAISE EXCEPTION 'consolidation record % refused', attempt.label;
        END IF;
    END;
  END LOOP;

  -- Only the world's system principal opens a job, and only as requested or skipped.
  FOR attempt IN SELECT * FROM (VALUES
    ('ordinary principal', 'principal-a', 'principal-a', 'requested'),
    ('principal named for the world', 'principal-a', 'system:world:world-a', 'requested'),
    ('another world principal', 'system:world:world-b', 'system:world:world-b', 'requested'),
    ('opened past requested', 'system:world:world-a', 'system:world:world-a', 'manifested')
  ) AS t (label, session, principal, state) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.session, full_ceiling);
    BEGIN
      INSERT INTO clockgrove.consolidation_jobs (tenant_id, world_id, timeline_id, space_id, actor_id,
        consolidation_id, slot, simulation_time, policy_version, state, reserved_microusd, manifest,
        manifest_hash, principal_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'actor-c', 'consolidation:' || repeat('c', 64),
        0, 4, 'consolidation@1', attempt.state, 1000,
        CASE attempt.state WHEN 'manifested' THEN frozen END,
        CASE attempt.state WHEN 'manifested' THEN 'sha256:' || repeat('0', 64) END, attempt.principal);
      RAISE EXCEPTION 'consolidation job opened: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  INSERT INTO clockgrove.consolidation_jobs (tenant_id, world_id, timeline_id, space_id, actor_id,
    consolidation_id, slot, simulation_time, policy_version, state, reserved_microusd, principal_id)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'actor-c', 'consolidation:' || repeat('c', 64),
    0, 4, 'consolidation@1', 'requested', 1000, 'system:world:world-a');
  -- A second running job of the same actor is refused, as is a second job of its slot.
  BEGIN
    INSERT INTO clockgrove.consolidation_jobs (tenant_id, world_id, timeline_id, space_id, actor_id,
      consolidation_id, slot, simulation_time, policy_version, state, reserved_microusd, principal_id)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'actor-c', 'consolidation:' || repeat('d', 64),
      1, 86400004, 'consolidation@1', 'requested', 1000, 'system:world:world-a');
    RAISE EXCEPTION 'second running consolidation job opened' USING ERRCODE = 'XX999';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  -- A skipped job reserves nothing.
  BEGIN
    INSERT INTO clockgrove.consolidation_jobs (tenant_id, world_id, timeline_id, space_id, actor_id,
      consolidation_id, slot, simulation_time, policy_version, state, reason, reserved_microusd, principal_id)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'actor-d', 'consolidation:' || repeat('e', 64),
      0, 4, 'consolidation@1', 'skipped', 'daily-budget-exhausted', 1000, 'system:world:world-a');
    RAISE EXCEPTION 'skipped consolidation job reserved budget' USING ERRCODE = 'XX999';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Another principal moves no job.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  UPDATE clockgrove.consolidation_jobs
     SET state = 'manifested', manifest = frozen, manifest_hash = 'sha256:' || repeat('0', 64),
         decisions = '[]'
   WHERE actor_id = 'actor-c';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN
    RAISE EXCEPTION 'another principal moved a consolidation job';
  END IF;

  -- The world's system principal moves it forward, never back, past a step or off its frozen inputs.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  UPDATE clockgrove.consolidation_jobs
     SET state = 'manifested', manifest = frozen, manifest_hash = 'sha256:' || repeat('0', 64),
         decisions = '[]'
   WHERE actor_id = 'actor-c';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'the world''s system principal did not move its consolidation job';
  END IF;
  UPDATE clockgrove.consolidation_jobs SET decisions = '[{"callId":"first"}]'
    WHERE actor_id = 'actor-c';
  FOR attempt IN SELECT * FROM (VALUES
    ('moved back', $q$UPDATE clockgrove.consolidation_jobs SET state = 'requested', manifest = NULL, manifest_hash = NULL WHERE actor_id = 'actor-c'$q$),
    ('manifest changed', $q$UPDATE clockgrove.consolidation_jobs SET manifest = '{"schemaVersion":1,"items":[1]}' WHERE actor_id = 'actor-c'$q$),
    ('key changed', $q$UPDATE clockgrove.consolidation_jobs SET actor_id = 'actor-moved' WHERE actor_id = 'actor-c'$q$),
    ('checkpoint rewritten', $q$UPDATE clockgrove.consolidation_jobs SET decisions = '[{"callId":"changed"},{"callId":"second"}]' WHERE actor_id = 'actor-c'$q$),
    ('step skipped', $q$UPDATE clockgrove.consolidation_jobs SET state = 'committed', committed_event_ids = '[]', command_id = 'command-a', authority_decision_id = 'authority:command-a' WHERE actor_id = 'actor-a'$q$)
  ) AS t (label, statement) LOOP
    BEGIN
      EXECUTE attempt.statement;
      RAISE EXCEPTION 'consolidation job %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
    END;
  END LOOP;
  UPDATE clockgrove.consolidation_jobs
     SET state = 'failed', failed_step = 'decide', reason = 'consolidation-model-failed'
   WHERE actor_id = 'actor-c';
  -- Once its job ended, the actor may open the next.
  INSERT INTO clockgrove.consolidation_jobs (tenant_id, world_id, timeline_id, space_id, actor_id,
    consolidation_id, slot, simulation_time, policy_version, state, reserved_microusd, principal_id)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'space-a', 'actor-c', 'consolidation:' || repeat('d', 64),
    1, 86400004, 'consolidation@1', 'requested', 1000, 'system:world:world-a');
  BEGIN
    DELETE FROM clockgrove.consolidation_jobs;
    RAISE EXCEPTION 'consolidation jobs deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Reads: none without private_cognition; with it, only the session's tenant.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', no_cognition);
  IF (SELECT count(*) FROM clockgrove.consolidation_jobs) <> 0 THEN
    RAISE EXCEPTION 'a ceiling without private_cognition read consolidation jobs';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  IF (SELECT count(*) FROM clockgrove.consolidation_jobs) <> 3
     OR (SELECT count(*) FROM clockgrove.consolidation_jobs WHERE tenant_id <> 'tenant-a') <> 0 THEN
    RAISE EXCEPTION 'private_cognition ceiling did not read exactly its own tenant consolidation jobs';
  END IF;
END;
$$;
ROLLBACK;

-- Only a requested job's world system can freeze or read its actor's choice references.
BEGIN;
DO $$
DECLARE
  job text := 'consolidation:' || repeat('a',64);
  principal text;
BEGIN
  FOREACH principal IN ARRAY ARRAY['principal-a','system:world:world-b'] LOOP
    PERFORM pg_temp.act_as('tenant-a',principal);
    BEGIN
      INSERT INTO clockgrove.consolidation_wake_inputs VALUES
        ('tenant-a','world-a','timeline-a','actor-a',job,repeat('1',64),ARRAY['choice-a'],false,1,1);
      RAISE EXCEPTION 'another principal froze a private choice window';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a');
  BEGIN
    INSERT INTO clockgrove.consolidation_wake_inputs VALUES
      ('tenant-a','world-a','timeline-a','other-actor',job,repeat('1',64),ARRAY['choice-a'],false,1,1);
    RAISE EXCEPTION 'choice window crossed the actor on its requested job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO clockgrove.consolidation_wake_inputs VALUES
    ('tenant-a','world-a','timeline-a','actor-a',job,repeat('1',64),ARRAY['choice-a'],false,1,1);
  IF (SELECT event_ids FROM clockgrove.consolidation_wake_inputs WHERE consolidation_id=job)
      IS DISTINCT FROM ARRAY['choice-a'] THEN
    RAISE EXCEPTION 'the authorized world did not retain its own frozen choice';
  END IF;
  BEGIN
    UPDATE clockgrove.consolidation_wake_inputs SET event_ids=ARRAY['other-choice'] WHERE consolidation_id=job;
    RAISE EXCEPTION 'a frozen choice window was mutable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  FOREACH principal IN ARRAY ARRAY['principal-a','system:world:world-b'] LOOP
    PERFORM pg_temp.act_as('tenant-a',principal);
    IF EXISTS(SELECT 1 FROM clockgrove.consolidation_wake_inputs)
      OR EXISTS(SELECT 1 FROM clockgrove.consolidation_wake_window('world-a','timeline-a','actor-a',3,1)) THEN
      RAISE EXCEPTION 'private choice inputs visible outside the owning world system';
    END IF;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a','{"version":1,"allowedCategories":["public_scene"]}');
  IF EXISTS(SELECT 1 FROM clockgrove.consolidation_wake_inputs) THEN
    RAISE EXCEPTION 'public-only context read a private choice window';
  END IF;
END;
$$;
ROLLBACK;

-- Rule firings (issue 526): only the world's system principal records a firing of its world, citing a
-- committed receipt that targets that world and timeline. A firing is stored once per firing ID,
-- settles once from pending to committed or refused only beside its rule command's receipt in that
-- outcome, keeps every other column, and is never deleted. Every member of the tenant reads them.
-- Every firing carries evaluation evidence.
BEGIN;
DO $$
DECLARE
  attempt record;
  command text;
  affected bigint;
  constraint_name text;
  evidence_fixture CONSTANT jsonb := jsonb_build_object(
    'firingKey', 'rule-a@1/5/0', 'outcome', 'emitted', 'eventIds', '[]'::jsonb, 'ordinal', 0,
    'evaluation',
    $json${"bindings":[{"name":"literal","value":{"type":"string","value":"a\u0000b\ud800"}}],"condition":null,"budget":{"maxDepth":1,"maxFanout":1,"cooldownMs":"0","lastFiredAt":null,"candidateIntents":1}}$json$::text
  );
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id)
  VALUES ('tenant-a', 'world-x', 'timeline-x'), ('tenant-a', 'world-a', 'timeline-a2');
  -- Receipts targeting a world and timeline, each moved to its status: the transition that fired the
  -- rule, one still pending, one rejected, one of another world and one of another timeline, and the
  -- two rule commands the firings below name (decided later).
  FOR attempt IN SELECT * FROM (VALUES
    ('command-fired', 'world-a', 'timeline-a', 'committed'),
    ('command-pending', 'world-a', 'timeline-a', 'pending'),
    ('command-rejected', 'world-a', 'timeline-a', 'rejected'),
    ('command-xworld', 'world-x', 'timeline-x', 'committed'),
    ('command-xtimeline', 'world-a', 'timeline-a2', 'committed'),
    ('command-rule', 'world-a', 'timeline-a', 'pending'),
    ('command-rule-rejected', 'world-a', 'timeline-a', 'pending')
  ) AS t (command_id, world_id, timeline_id, status) LOOP
    INSERT INTO clockgrove.command_receipts
      SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
        jsonb_build_object('command_id', attempt.command_id, 'status', 'pending', 'authority_decision_id', null,
          'committed_at', null, 'canonical_event_ids', '[]'::jsonb,
          'target_address', jsonb_build_object('version', 1, 'tenantId', 'tenant-a',
            'worldId', attempt.world_id, 'timelineId', attempt.timeline_id, 'kind', 'world', 'id', attempt.world_id)))).*
      FROM clockgrove.command_receipts AS receipt
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
    CONTINUE WHEN attempt.status = 'pending';
    INSERT INTO clockgrove.authority_decisions
      SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
        jsonb_build_object('authority_decision_id', 'authority:' || attempt.command_id,
          'command_id', attempt.command_id,
          'outcome', CASE attempt.status WHEN 'rejected' THEN 'deny' ELSE 'allow' END,
          'reason_code', CASE attempt.status WHEN 'rejected' THEN 'denied' ELSE null END,
          'world_id', attempt.world_id, 'timeline_id', attempt.timeline_id))).*
      FROM clockgrove.authority_decisions AS decision
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
    UPDATE clockgrove.command_receipts
       SET status = attempt.status, authority_decision_id = 'authority:' || attempt.command_id,
           committed_at = statement_timestamp()
     WHERE tenant_id = 'tenant-a' AND command_id = attempt.command_id;
  END LOOP;

  FOR attempt IN SELECT * FROM (VALUES
    ('world principal, pending', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'pending', 'command-rule', 'inserted'),
    ('world principal, suppressed', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'suppressed', NULL, 'inserted'),
    ('world principal, committed beside its receipt', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'committed', 'command-fired', 'inserted'),
    ('another world''s principal in its own world', 'tenant-a', 'system:world:world-x', 'tenant-a', 'world-x', 'timeline-x', 'command-xworld', 'pending', 'command-rule', 'inserted'),
    ('a member', 'tenant-a', 'principal-a', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'pending', 'command-rule', 'refused'),
    ('another world''s principal', 'tenant-a', 'system:world:world-x', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'pending', 'command-rule', 'refused'),
    ('pending citation', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-pending', 'pending', 'command-rule', 'refused'),
    ('rejected citation', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-rejected', 'pending', 'command-rule', 'refused'),
    ('citation of another world', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-xworld', 'pending', 'command-rule', 'refused'),
    ('citation of another timeline', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-xtimeline', 'pending', 'command-rule', 'refused'),
    ('unknown citation', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-unrun', 'pending', 'command-rule', 'refused'),
    ('committed without its receipt', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'committed', 'command-rule', 'refused'),
    ('refused beside a committed receipt', 'tenant-a', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'refused', 'command-fired', 'refused'),
    ('a row of another tenant', 'tenant-a', 'system:world:world-b', 'tenant-b', 'world-b', 'timeline-b', 'command-b', 'pending', 'command-rule', 'refused'),
    ('from another tenant''s context', 'tenant-b', 'system:world:world-a', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'pending', 'command-rule', 'refused'),
    ('another tenant''s principal from its context', 'tenant-b', 'system:world:world-b', 'tenant-a', 'world-a', 'timeline-a', 'command-fired', 'pending', 'command-rule', 'refused')
  ) AS t (label, context_tenant, principal, tenant_id, world_id, timeline_id, trigger_command_id, disposition,
          command_id, expected) LOOP
    PERFORM pg_temp.act_as(attempt.context_tenant, attempt.principal);
    BEGIN
      INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id,
        rule_version, trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id,
        disposition, reason, principal_id, settled_at)
      VALUES (attempt.tenant_id, attempt.world_id, attempt.timeline_id, 'partition-a', 'rule-firing:attempt',
        'rule-a', 1, attempt.trigger_command_id, 5, 0, '{"eventType":"PublicFixture"}', evidence_fixture,
        CASE WHEN attempt.command_id IS NOT NULL THEN '{"kind":"rule"}'::jsonb END, attempt.command_id,
        attempt.disposition,
        CASE WHEN attempt.disposition IN ('suppressed', 'refused') THEN 'reason-a' END, attempt.principal,
        CASE WHEN attempt.disposition <> 'pending' THEN statement_timestamp() END);
      IF attempt.expected = 'inserted' THEN
        RAISE EXCEPTION 'accepted' USING ERRCODE = 'XX998';
      END IF;
      RAISE EXCEPTION 'rule firing inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN SQLSTATE 'XX998' THEN NULL;
      WHEN insufficient_privilege THEN
        IF attempt.expected <> 'refused' THEN
          RAISE EXCEPTION 'rule firing % refused', attempt.label;
        END IF;
    END;
  END LOOP;

  -- The world's system principal records two pending firings of the transition; the same firing ID is
  -- stored once.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  BEGIN
    INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id,
      rule_version, trigger_command_id, simulation_time, depth, trigger, evidence, command_id, disposition,
      principal_id)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'rule-firing:incomplete', 'rule-a', 1,
      'command-fired', 5, 0, '{}', evidence_fixture - 'evaluation', 'command-rule', 'pending',
      'system:world:world-a');
    RAISE EXCEPTION 'a firing without evaluation evidence was accepted';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS constraint_name = CONSTRAINT_NAME;
    IF constraint_name <> 'rule_firings_evidence_check' THEN RAISE; END IF;
  END;
  INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id,
    rule_version, trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id,
    disposition, principal_id)
  VALUES
    ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'rule-firing:a-1', 'rule-a', 1, 'command-fired', 5, 0,
     '{"eventType":"PublicFixture"}', evidence_fixture, '{"kind":"rule"}', 'command-rule', 'pending',
     'system:world:world-a'),
    ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'rule-firing:a-2', 'rule-a', 1, 'command-fired', 5, 0,
     '{"eventType":"PublicFixture"}', evidence_fixture, '{"kind":"rule"}', 'command-rule-rejected', 'pending',
     'system:world:world-a');
  INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id,
    rule_version, trigger_command_id, simulation_time, depth, trigger, evidence, intent, command_id,
    disposition, principal_id)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'rule-firing:a-1', 'rule-a', 1, 'command-fired',
    5, 0, '{"eventType":"PublicFixture"}', evidence_fixture, '{"kind":"rule"}', 'command-rule', 'pending',
    'system:world:world-a')
  ON CONFLICT (tenant_id, firing_id) DO NOTHING;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN
    RAISE EXCEPTION 'a rule firing ID was stored twice';
  END IF;
  BEGIN
    INSERT INTO clockgrove.rule_firings (tenant_id, world_id, timeline_id, partition_id, firing_id, rule_id,
      rule_version, trigger_command_id, simulation_time, depth, trigger, evidence, command_id, disposition,
      principal_id)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'rule-firing:a-1', 'rule-b', 1, 'command-fired',
      5, 0, '{}', evidence_fixture, 'command-rule', 'pending', 'system:world:world-a');
    RAISE EXCEPTION 'a rule firing ID was reused' USING ERRCODE = 'XX999';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- No member, other world's principal or other tenant's principal settles it; settling reaches no row.
  FOR attempt IN SELECT * FROM (VALUES
    ('tenant-a', 'principal-a'), ('tenant-a', 'system:world:world-x'), ('tenant-b', 'system:world:world-b'),
    ('tenant-b', 'principal-b')
  ) AS t (tenant_id, principal) LOOP
    PERFORM pg_temp.act_as(attempt.tenant_id, attempt.principal);
    UPDATE clockgrove.rule_firings SET disposition = 'committed', settled_at = statement_timestamp()
     WHERE firing_id = 'rule-firing:a-1';
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN
      RAISE EXCEPTION '% of % settled a rule firing', attempt.principal, attempt.tenant_id;
    END IF;
  END LOOP;

  -- The world's system principal settles only beside its rule command's receipt in that outcome.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  FOR attempt IN SELECT * FROM (VALUES
    ('committed while its receipt is pending', 'rule-firing:a-1', 'committed', NULL),
    ('refused while its receipt is pending', 'rule-firing:a-1', 'refused', 'reason-a')
  ) AS t (label, firing_id, disposition, reason) LOOP
    BEGIN
      UPDATE clockgrove.rule_firings
         SET disposition = attempt.disposition, reason = attempt.reason, settled_at = statement_timestamp()
       WHERE firing_id = attempt.firing_id;
      RAISE EXCEPTION 'rule firing settled: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  FOREACH command IN ARRAY ARRAY['command-rule', 'command-rule-rejected'] LOOP
    INSERT INTO clockgrove.authority_decisions
      SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
        jsonb_build_object('authority_decision_id', 'authority:' || command, 'command_id', command,
          'outcome', CASE command WHEN 'command-rule' THEN 'allow' ELSE 'deny' END,
          'reason_code', CASE command WHEN 'command-rule' THEN null ELSE 'denied' END))).*
      FROM clockgrove.authority_decisions AS decision
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
    UPDATE clockgrove.command_receipts
       SET status = CASE command WHEN 'command-rule' THEN 'committed' ELSE 'rejected' END,
           authority_decision_id = 'authority:' || command, committed_at = statement_timestamp()
     WHERE tenant_id = 'tenant-a' AND command_id = command;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  FOR attempt IN SELECT * FROM (VALUES
    ('refused beside a committed receipt', 'rule-firing:a-1', 'refused', 'reason-a'),
    ('committed beside a rejected receipt', 'rule-firing:a-2', 'committed', NULL)
  ) AS t (label, firing_id, disposition, reason) LOOP
    BEGIN
      UPDATE clockgrove.rule_firings
         SET disposition = attempt.disposition, reason = attempt.reason, settled_at = statement_timestamp()
       WHERE firing_id = attempt.firing_id;
      RAISE EXCEPTION 'rule firing settled: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Identity never changes, and a pending firing settles only as committed or refused.
  FOREACH command IN ARRAY ARRAY[
    $q$UPDATE clockgrove.rule_firings SET trigger_command_id = 'command-xtimeline' WHERE firing_id = 'rule-firing:a-1'$q$,
    $q$UPDATE clockgrove.rule_firings SET command_id = 'command-fired' WHERE firing_id = 'rule-firing:a-1'$q$,
    $q$UPDATE clockgrove.rule_firings SET firing_id = 'rule-firing:a-3' WHERE firing_id = 'rule-firing:a-1'$q$,
    $q$UPDATE clockgrove.rule_firings SET evidence = '{"forged":true}' WHERE firing_id = 'rule-firing:a-1'$q$,
    $q$UPDATE clockgrove.rule_firings SET depth = 1 WHERE firing_id = 'rule-firing:a-1'$q$,
    $q$UPDATE clockgrove.rule_firings SET disposition = 'pending' WHERE firing_id = 'rule-firing:a-1'$q$
  ] LOOP
    BEGIN
      EXECUTE command;
      RAISE EXCEPTION 'rule firing changed: %', command USING ERRCODE = 'XX999';
    EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
    END;
  END LOOP;

  UPDATE clockgrove.rule_firings SET disposition = 'committed', settled_at = statement_timestamp()
   WHERE firing_id = 'rule-firing:a-1';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'the world''s system principal did not settle its committed rule firing';
  END IF;
  UPDATE clockgrove.rule_firings
     SET disposition = 'refused', reason = 'command-rejected', settled_at = statement_timestamp()
   WHERE firing_id = 'rule-firing:a-2';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'the world''s system principal did not settle its refused rule firing';
  END IF;

  -- A settled or suppressed firing never changes again, even to the same outcome.
  FOREACH command IN ARRAY ARRAY[
    $q$UPDATE clockgrove.rule_firings SET disposition = 'committed', settled_at = statement_timestamp() WHERE firing_id = 'rule-firing:a-1'$q$,
    $q$UPDATE clockgrove.rule_firings SET reason = 'changed' WHERE firing_id = 'rule-firing:a-2'$q$,
    $q$UPDATE clockgrove.rule_firings SET settled_at = statement_timestamp() WHERE firing_id = 'rule-firing:seed-a'$q$
  ] LOOP
    BEGIN
      EXECUTE command;
      RAISE EXCEPTION 'settled rule firing changed: %', command USING ERRCODE = 'XX999';
    EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
    END;
  END LOOP;

  -- Nothing is deleted or truncated.
  FOREACH command IN ARRAY ARRAY[
    $q$DELETE FROM clockgrove.rule_firings$q$,
    $q$DELETE FROM clockgrove.rule_firings WHERE firing_id = 'rule-firing:a-1'$q$,
    $q$TRUNCATE clockgrove.rule_firings$q$
  ] LOOP
    BEGIN
      EXECUTE command;
      RAISE EXCEPTION 'rule firings removed: %', command USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Every member reads its tenant's firings, under any ceiling, and no other tenant's.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}');
  IF (SELECT string_agg(firing_id || '=' || disposition, ',' ORDER BY firing_id) FROM clockgrove.rule_firings)
       IS DISTINCT FROM 'rule-firing:a-1=committed,rule-firing:a-2=refused,rule-firing:seed-a=suppressed' THEN
    RAISE EXCEPTION 'tenant-a did not read exactly its rule firings';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b');
  IF (SELECT string_agg(firing_id, ',' ORDER BY firing_id) FROM clockgrove.rule_firings)
       IS DISTINCT FROM 'rule-firing:seed-b' THEN
    RAISE EXCEPTION 'tenant-b did not read exactly its rule firings';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-a');
  IF (SELECT count(*) FROM clockgrove.rule_firings) <> 0 THEN
    RAISE EXCEPTION 'a principal of another tenant read rule firings';
  END IF;
END;
$$;
ROLLBACK;

-- Rule pass cursors (issue 526): one per partition, read by every member of the tenant, inserted and
-- moved only by the world's own system principal, only forward, keeping their key, and never deleted.
BEGIN;
DO $$
DECLARE
  attempt record;
  command text;
  affected bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');

  -- Another tenant's session, even naming tenant-a's world principal, sees and moves no cursor of
  -- tenant-a.
  FOR attempt IN SELECT * FROM (VALUES
    ('tenant-b', 'principal-b'),
    ('tenant-b', 'system:world:world-b'),
    ('tenant-b', 'system:world:world-a')
  ) AS t (tenant_id, principal_id) LOOP
    PERFORM pg_temp.act_as(attempt.tenant_id, attempt.principal_id);
    IF (SELECT count(*) FROM clockgrove.rule_pass_cursors WHERE tenant_id <> 'tenant-b') <> 0 THEN
      RAISE EXCEPTION '% of % read another tenant''s rule pass cursor', attempt.principal_id, attempt.tenant_id;
    END IF;
    UPDATE clockgrove.rule_pass_cursors SET covered_sequence = 9 WHERE tenant_id = 'tenant-a';
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN
      RAISE EXCEPTION '% of % moved another tenant''s rule pass cursor', attempt.principal_id, attempt.tenant_id;
    END IF;
    BEGIN
      INSERT INTO clockgrove.rule_pass_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-new', 0);
      RAISE EXCEPTION 'rule pass cursor inserted from another tenant''s context' USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- A member of the tenant that is not the world's system principal (an ordinary principal, or the
  -- system principal of another world) reads the cursor but neither inserts nor moves one.
  FOR attempt IN SELECT * FROM (VALUES ('principal-a'), ('system:world:world-x')) AS t (principal_id) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal_id);
    IF (SELECT string_agg(partition_id || '=' || covered_sequence, ',') FROM clockgrove.rule_pass_cursors)
         IS DISTINCT FROM 'partition-a=2' THEN
      RAISE EXCEPTION '% did not read exactly tenant-a''s rule pass cursor', attempt.principal_id;
    END IF;
    UPDATE clockgrove.rule_pass_cursors SET covered_sequence = 3;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0 THEN
      RAISE EXCEPTION '% moved a rule pass cursor', attempt.principal_id;
    END IF;
    BEGIN
      INSERT INTO clockgrove.rule_pass_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-new', 0);
      RAISE EXCEPTION 'rule pass cursor inserted by %', attempt.principal_id USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- The world's system principal inserts a cursor and moves its cursors forward, carry included.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  INSERT INTO clockgrove.rule_pass_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-new', 0);
  UPDATE clockgrove.rule_pass_cursors SET covered_sequence = 3, carry = '{"pending":["rule-a"]}'
   WHERE partition_id = 'partition-a';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'the world''s system principal did not move its rule pass cursor';
  END IF;
  UPDATE clockgrove.rule_pass_cursors SET covered_sequence = covered_sequence WHERE partition_id = 'partition-new';
  IF (SELECT string_agg(partition_id || '=' || covered_sequence, ',' ORDER BY partition_id)
        FROM clockgrove.rule_pass_cursors) IS DISTINCT FROM 'partition-a=3,partition-new=0' THEN
    RAISE EXCEPTION 'the world''s system principal did not keep its rule pass cursors';
  END IF;

  -- Never backward, never another key, never a foreign tenant's or another world's row, never a
  -- negative sequence or a non-object carry.
  FOREACH command IN ARRAY ARRAY[
    $q$UPDATE clockgrove.rule_pass_cursors SET covered_sequence = 2 WHERE partition_id = 'partition-a'$q$,
    $q$UPDATE clockgrove.rule_pass_cursors SET partition_id = 'partition-moved' WHERE partition_id = 'partition-a'$q$,
    $q$UPDATE clockgrove.rule_pass_cursors SET timeline_id = 'timeline-x', world_id = 'world-x' WHERE partition_id = 'partition-a'$q$
  ] LOOP
    BEGIN
      EXECUTE command;
      RAISE EXCEPTION 'rule pass cursor changed: %', command USING ERRCODE = 'XX999';
    EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
    END;
  END LOOP;
  FOR attempt IN SELECT * FROM (VALUES
    ('a foreign tenant', 'tenant-b', 'world-b', 'timeline-b', 0::bigint, '{}'::jsonb, 'insufficient_privilege'),
    ('another world', 'tenant-a', 'world-x', 'timeline-x', 0::bigint, '{}'::jsonb, 'insufficient_privilege'),
    ('below zero', 'tenant-a', 'world-a', 'timeline-a', -1::bigint, '{}'::jsonb, 'check_violation'),
    ('an array carry', 'tenant-a', 'world-a', 'timeline-a', 0::bigint, '[]'::jsonb, 'check_violation')
  ) AS t (label, tenant_id, world_id, timeline_id, covered_sequence, carry, refusal) LOOP
    BEGIN
      INSERT INTO clockgrove.rule_pass_cursors (tenant_id, world_id, timeline_id, partition_id, covered_sequence, carry)
      VALUES (attempt.tenant_id, attempt.world_id, attempt.timeline_id, 'partition-other', attempt.covered_sequence, attempt.carry);
      RAISE EXCEPTION 'rule pass cursor inserted for %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN insufficient_privilege THEN
        IF attempt.refusal <> 'insufficient_privilege' THEN RAISE; END IF;
      WHEN check_violation THEN
        IF attempt.refusal <> 'check_violation' THEN RAISE; END IF;
    END;
  END LOOP;

  -- Nothing is deleted or truncated.
  FOREACH command IN ARRAY ARRAY[
    $q$DELETE FROM clockgrove.rule_pass_cursors$q$,
    $q$DELETE FROM clockgrove.rule_pass_cursors WHERE partition_id = 'partition-new'$q$,
    $q$TRUNCATE clockgrove.rule_pass_cursors$q$
  ] LOOP
    BEGIN
      EXECUTE command;
      RAISE EXCEPTION 'rule pass cursors removed: %', command USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END;
$$;
ROLLBACK;

-- Relationship revisions (issue 542): only the world's system principal records RelationshipRevised at
-- version 1, citing an allowed decision of its own world whatever ceiling that decision ran under; the
-- 0088 writer route admits no relationship revision for any principal. The actor_relationships
-- projection is private_cognition, written and moved only by that principal beside a revision this
-- same transaction inserted, only forward, never off its key, counterpart or type, and never deleted.
-- Relationship reads are also world-scoped (runtime_world_cognition_reader): the world's system
-- principal or an unrevoked member of the world.
BEGIN;
DO $$
DECLARE
  no_cognition text := '{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation"]}';
  full_ceiling text := '{"version":1,"allowedCategories":["public_scene","private_cognition"]}';
  relationship_new text := 'relationship:' || repeat('c', 64);
  relationship_a text := 'relationship:' || repeat('a', 64);
  body jsonb := '{"fromActorId":"actor-a","toActorId":"actor-c","type":"trust","magnitude":3000,"revision":1,"previousRevisionId":null,"cause":"evidence","evidence":{"kind":"presence","perceptionId":"perception-a-2","sourceEventId":"event-a-public"},"reinforcedAt":5,"simulationTime":5,"provenance":{"ownerActorId":"actor-a","sources":[{"kind":"perception","id":"perception-a-2","revision":1},{"kind":"event","id":"event-a-public","revision":1}],"acquisition":"direct-perception","epistemic":"direct","policyVersion":"p1","modelVersion":"none"}}';
  revised jsonb;
  decayed jsonb;
  seeded jsonb;
  attempt record;
  command text;
  affected bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  -- Three commands this transaction decides: one allowed under a public_scene ceiling, one denied,
  -- and one allowed in another world of the tenant.
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');
  FOREACH command IN ARRAY ARRAY['command-public', 'command-denied', 'command-xworld'] LOOP
    INSERT INTO clockgrove.command_receipts
      SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
        jsonb_build_object('command_id', command, 'status', 'pending', 'authority_decision_id', null,
          'committed_at', null, 'canonical_event_ids', '[]'::jsonb))).*
      FROM clockgrove.command_receipts AS receipt
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
    INSERT INTO clockgrove.authority_decisions
      SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
        jsonb_build_object('authority_decision_id', 'authority:' || command, 'command_id', command,
          'outcome', CASE command WHEN 'command-denied' THEN 'deny' ELSE 'allow' END,
          'reason_code', CASE command WHEN 'command-denied' THEN 'denied' ELSE null END,
          'world_id', CASE command WHEN 'command-xworld' THEN 'world-x' ELSE 'world-a' END,
          'timeline_id', CASE command WHEN 'command-xworld' THEN 'timeline-x' ELSE 'timeline-a' END,
          'inputs', decision.inputs || '{"privacyCeiling":{"version":1,"allowedCategories":["public_scene"]}}'::jsonb))).*
      FROM clockgrove.authority_decisions AS decision
      WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
  END LOOP;

  -- The seeded command-a decision is principal-a's own, allowed under a private_cognition ceiling:
  -- the 0088 writer policy admits other cognitive types citing it, never this one.
  FOR attempt IN SELECT * FROM (VALUES
    ('world principal', 'system:world:world-a', full_ceiling, 'command-public', 1, 'good', 'inserted'),
    ('world principal, version 2', 'system:world:world-a', full_ceiling, 'command-public', 2, 'good', 'insufficient_privilege'),
    ('world principal, no private_cognition', 'system:world:world-a', no_cognition, 'command-public', 1, 'good', 'insufficient_privilege'),
    ('ordinary principal', 'principal-a', full_ceiling, 'command-public', 1, 'good', 'insufficient_privilege'),
    ('ordinary principal, read ceiling', 'principal-a', no_cognition, 'command-a', 1, 'good', 'insufficient_privilege'),
    ('ordinary principal, own private decision', 'principal-a', full_ceiling, 'command-a', 1, 'good', 'insufficient_privilege'),
    ('another world principal', 'system:world:world-b', full_ceiling, 'command-public', 1, 'good', 'insufficient_privilege'),
    ('other world''s own principal', 'system:world:world-x', full_ceiling, 'command-xworld', 1, 'good', 'insufficient_privilege'),
    ('denied decision', 'system:world:world-a', full_ceiling, 'command-denied', 1, 'good', 'insufficient_privilege'),
    ('foreign world decision', 'system:world:world-a', full_ceiling, 'command-xworld', 1, 'good', 'insufficient_privilege'),
    ('unknown decision', 'system:world:world-a', full_ceiling, 'command-unrun', 1, 'good', 'insufficient_privilege'),
    -- The payload validator reads relationshipId as the type's subject.
    ('wrong subject', 'system:world:world-a', full_ceiling, 'command-public', 1, 'wrong subject', 'check_violation'),
    ('foreign owner', 'system:world:world-a', full_ceiling, 'command-public', 1, 'foreign owner', 'check_violation')
  ) AS t (label, principal, ceiling, command, version, payload_kind, expected) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal, attempt.ceiling);
    BEGIN
      INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
        event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
        principal_id, command_id, authority_decision_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 5, 'relationship-revision-new', 'RelationshipRevised',
        attempt.version, 5, 'private_cognition',
        CASE attempt.payload_kind
          WHEN 'wrong subject' THEN body || jsonb_build_object('beliefId', relationship_new)
          WHEN 'foreign owner' THEN jsonb_set(body || jsonb_build_object('relationshipId', relationship_new),
            '{provenance,ownerActorId}', '"actor-x"')
          ELSE body || jsonb_build_object('relationshipId', relationship_new)
        END,
        'hash-new', attempt.principal, attempt.command, 'authority:' || attempt.command);
      IF attempt.expected = 'inserted' THEN
        RAISE EXCEPTION 'accepted' USING ERRCODE = 'XX998';
      END IF;
      RAISE EXCEPTION 'relationship revision inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN SQLSTATE 'XX998' THEN NULL;
      WHEN insufficient_privilege THEN
        IF attempt.expected <> 'insufficient_privilege' THEN
          RAISE EXCEPTION 'relationship revision % refused as insufficient_privilege', attempt.label;
        END IF;
      WHEN check_violation THEN
        IF attempt.expected <> 'check_violation' THEN
          RAISE EXCEPTION 'relationship revision % refused as check_violation', attempt.label;
        END IF;
    END;
  END LOOP;
  IF NOT clockgrove.cognitive_event_payload_valid('RelationshipRevised', 'actor-a',
           body || jsonb_build_object('relationshipId', relationship_new))
     OR clockgrove.cognitive_event_payload_valid('RelationshipRevised', 'actor-a', body) THEN
    RAISE EXCEPTION 'the payload validator did not read relationshipId as the subject';
  END IF;

  -- Two revisions this transaction records, outside any subtransaction as the reviser does: a new
  -- relationship's first revision and the seeded relationship's second.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  SELECT payload INTO seeded FROM clockgrove.cognitive_events
   WHERE event_id = 'relationship-revision:' || repeat('a', 64);
  revised := seeded || jsonb_build_object('magnitude', 4000, 'revision', 2,
    'previousRevisionId', 'relationship-revision:' || repeat('a', 64), 'reinforcedAt', 5, 'simulationTime', 5);
  INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
    event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
    principal_id, command_id, authority_decision_id)
  VALUES
    ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 5, 'relationship-revision-new', 'RelationshipRevised', 1, 5,
     'private_cognition', body || jsonb_build_object('relationshipId', relationship_new), 'hash-new',
     'system:world:world-a', 'command-public', 'authority:command-public'),
    ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 6, 'relationship-revision-a-2', 'RelationshipRevised', 1, 5,
     'private_cognition', revised, 'hash-a-2', 'system:world:world-a', 'command-public',
     'authority:command-public');

  FOR attempt IN SELECT * FROM (VALUES
    ('another principal', 'principal-a', full_ceiling, 'relationship-revision-new', 1, 'same', 3000, 'trust', 'actor-c'),
    ('another world principal', 'system:world:world-b', full_ceiling, 'relationship-revision-new', 1, 'same', 3000, 'trust', 'actor-c'),
    ('no private_cognition', 'system:world:world-a', no_cognition, 'relationship-revision-new', 1, 'same', 3000, 'trust', 'actor-c'),
    ('earlier transaction revision', 'system:world:world-a', full_ceiling, 'relationship-revision:' || repeat('a', 64), 1, 'seeded', 2500, 'trust', 'actor-a-friend'),
    ('payload differs', 'system:world:world-a', full_ceiling, 'relationship-revision-new', 1, 'forged', 3000, 'trust', 'actor-c'),
    ('revision differs', 'system:world:world-a', full_ceiling, 'relationship-revision-new', 2, 'same', 3000, 'trust', 'actor-c'),
    ('foreign revision relationship', 'system:world:world-a', full_ceiling, 'relationship-revision-a-2', 1, 'same', 3000, 'trust', 'actor-c'),
    -- The read columns must equal the cited payload.
    ('magnitude column differs', 'system:world:world-a', full_ceiling, 'relationship-revision-new', 1, 'same', 10000, 'trust', 'actor-c'),
    ('type column differs', 'system:world:world-a', full_ceiling, 'relationship-revision-new', 1, 'same', 3000, 'fear', 'actor-c'),
    ('toActorId column differs', 'system:world:world-a', full_ceiling, 'relationship-revision-new', 1, 'same', 3000, 'trust', 'actor-d')
  ) AS t (label, principal, ceiling, revision_event, revision, payload_kind, magnitude, relationship_type, to_actor)
  LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal, attempt.ceiling);
    BEGIN
      INSERT INTO clockgrove.actor_relationships (tenant_id, world_id, timeline_id, actor_id, relationship_id,
        to_actor_id, relationship_type, revision, revision_event_id, magnitude, payload, principal_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a',
        CASE attempt.payload_kind WHEN 'seeded' THEN relationship_a ELSE relationship_new END,
        attempt.to_actor, attempt.relationship_type, attempt.revision, attempt.revision_event,
        attempt.magnitude,
        CASE attempt.payload_kind
          WHEN 'seeded' THEN seeded
          WHEN 'forged' THEN body || jsonb_build_object('relationshipId', relationship_new, 'magnitude', 10000)
          ELSE body || jsonb_build_object('relationshipId', relationship_new)
        END,
        attempt.principal);
      RAISE EXCEPTION 'actor relationship inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Beside its own revision, the world's system principal writes the relationship.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  INSERT INTO clockgrove.actor_relationships (tenant_id, world_id, timeline_id, actor_id, relationship_id,
    to_actor_id, relationship_type, revision, revision_event_id, magnitude, payload, principal_id)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', relationship_new, 'actor-c', 'trust', 1,
    'relationship-revision-new', 3000, body || jsonb_build_object('relationshipId', relationship_new),
    'system:world:world-a');

  -- Another principal moves no relationship, even to a revision this transaction recorded.
  FOREACH command IN ARRAY ARRAY['principal-a', 'system:world:world-b'] LOOP
    PERFORM pg_temp.act_as('tenant-a', command, full_ceiling);
    UPDATE clockgrove.actor_relationships
       SET revision = 2, revision_event_id = 'relationship-revision-a-2', magnitude = 4000, payload = revised
     WHERE relationship_id = relationship_a;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 0
       OR (SELECT revision FROM clockgrove.actor_relationships WHERE relationship_id = relationship_a) <> 1 THEN
      RAISE EXCEPTION '% moved an actor relationship', command;
    END IF;
  END LOOP;

  -- The world's system principal moves it forward to that revision, never back and never off its key,
  -- counterpart or type.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', full_ceiling);
  UPDATE clockgrove.actor_relationships
     SET revision = 2, revision_event_id = 'relationship-revision-a-2', magnitude = 4000, payload = revised
   WHERE relationship_id = relationship_a;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1
     OR (SELECT revision FROM clockgrove.actor_relationships WHERE relationship_id = relationship_a) <> 2 THEN
    RAISE EXCEPTION 'the world''s system principal did not move its actor relationship';
  END IF;
  BEGIN
    UPDATE clockgrove.actor_relationships
       SET revision = 1, revision_event_id = 'relationship-revision:' || repeat('a', 64), magnitude = 2500,
           payload = seeded
     WHERE relationship_id = relationship_a;
    RAISE EXCEPTION 'actor relationship moved backward' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
  END;
  FOR attempt IN SELECT * FROM (VALUES
    ('actor_id', 'UPDATE clockgrove.actor_relationships SET actor_id = ''actor-moved'' WHERE relationship_id = $1'),
    ('relationship_id', 'UPDATE clockgrove.actor_relationships SET relationship_id = ''relationship:moved'' WHERE relationship_id = $1'),
    ('to_actor_id', 'UPDATE clockgrove.actor_relationships SET to_actor_id = ''actor-d'' WHERE relationship_id = $1'),
    ('relationship_type', 'UPDATE clockgrove.actor_relationships SET relationship_type = ''fear'' WHERE relationship_id = $1'),
    ('world_id', 'UPDATE clockgrove.actor_relationships SET world_id = ''world-x'' WHERE relationship_id = $1')
  ) AS t (label, statement) LOOP
    BEGIN
      EXECUTE attempt.statement USING relationship_a;
      RAISE EXCEPTION 'actor relationship % changed', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
    END;
  END LOOP;
  -- A move to a third revision this transaction records (a decay) keeps magnitude equal to that
  -- revision's payload.
  decayed := revised || jsonb_build_object('revision', 3, 'magnitude', 3500, 'cause', 'decay', 'evidence', null,
    'previousRevisionId', 'relationship-revision-a-2', 'simulationTime', 9)
    || jsonb_build_object('provenance', (revised -> 'provenance') || '{"acquisition":"consolidation"}'::jsonb);
  INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
    event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
    principal_id, command_id, authority_decision_id)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'actor-a', 7, 'relationship-revision-a-3', 'RelationshipRevised', 1, 9,
    'private_cognition', decayed, 'hash-a-3', 'system:world:world-a', 'command-public', 'authority:command-public');
  BEGIN
    UPDATE clockgrove.actor_relationships
       SET revision = 3, revision_event_id = 'relationship-revision-a-3', magnitude = 10000, payload = decayed
     WHERE relationship_id = relationship_a;
    RAISE EXCEPTION 'actor relationship moved with a forged magnitude' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- A forward move that names no revision of this transaction is refused.
  BEGIN
    UPDATE clockgrove.actor_relationships SET revision = 3 WHERE relationship_id = relationship_a;
    RAISE EXCEPTION 'actor relationship moved without its revision' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE clockgrove.actor_relationships
     SET revision = 3, revision_event_id = 'relationship-revision-a-3', magnitude = 3500, payload = decayed
   WHERE relationship_id = relationship_a;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'the world''s system principal did not move its relationship to a decay revision';
  END IF;
  BEGIN
    DELETE FROM clockgrove.actor_relationships;
    RAISE EXCEPTION 'actor relationships deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    TRUNCATE clockgrove.actor_relationships;
    RAISE EXCEPTION 'actor relationships truncated' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Reads: none without private_cognition; with it, only the session's tenant.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', no_cognition);
  IF (SELECT count(*) FROM clockgrove.actor_relationships) <> 0
     OR (SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type = 'RelationshipRevised') <> 0 THEN
    RAISE EXCEPTION 'a ceiling without private_cognition read relationships';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b', full_ceiling);
  IF (SELECT count(*) FROM clockgrove.actor_relationships WHERE tenant_id <> 'tenant-b') <> 0
     OR (SELECT count(*) FROM clockgrove.actor_relationships) <> 1
     OR (SELECT count(*) FROM clockgrove.cognitive_events
          WHERE event_type = 'RelationshipRevised' AND tenant_id <> 'tenant-b') <> 0 THEN
    RAISE EXCEPTION 'another tenant read tenant-a relationships';
  END IF;
  -- Within the tenant, relationships and every other cognitive event are read only in their own
  -- world: by its system principal or an unrevoked member (principal-a), never by another world's
  -- system principal or a principal without a membership (issue 1236).
  PERFORM pg_temp.act_as('tenant-a', 'principal-outsider', full_ceiling);
  INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES ('tenant-a', 'principal-outsider');
  FOREACH command IN ARRAY ARRAY['system:world:world-x', 'principal-outsider'] LOOP
    PERFORM pg_temp.act_as('tenant-a', command, full_ceiling);
    IF (SELECT count(*) FROM clockgrove.actor_relationships) <> 0
       OR (SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type = 'RelationshipRevised') <> 0
       OR (SELECT count(*) FROM clockgrove.cognitive_events) <> 0 THEN
      RAISE EXCEPTION '% read world-a cognition', command;
    END IF;
  END LOOP;
  FOREACH command IN ARRAY ARRAY['system:world:world-a', 'principal-a'] LOOP
    PERFORM pg_temp.act_as('tenant-a', command, full_ceiling);
    IF (SELECT count(*) FROM clockgrove.actor_relationships) <> 2
       OR (SELECT count(*) FROM clockgrove.actor_relationships WHERE tenant_id <> 'tenant-a') <> 0
       OR (SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type = 'RelationshipRevised') <> 4
       OR (SELECT count(*) FROM clockgrove.cognitive_events
            WHERE event_type = 'RelationshipRevised' AND tenant_id <> 'tenant-a') <> 0 THEN
      RAISE EXCEPTION '% did not read exactly its own world''s relationships', command;
    END IF;
  END LOOP;
END;
$$;
ROLLBACK;

-- World graph (0097): nodes, edges and evidence are public projections of the world's journal, written
-- only by the world's own system principal citing a stored event of its world and timeline whose
-- privacy class is the row's access class. An edge only closes, once; nothing is deleted; and a
-- reader sees a row only when its ceiling admits the access class.
BEGIN;
DO $$
DECLARE
  ceiling text := '{"version":1,"allowedCategories":["public_scene","conversation"]}';
  public_only text := '{"version":1,"allowedCategories":["public_scene"]}';
  no_public text := '{"version":1,"allowedCategories":["private_cognition","conversation","credential","operator_evidence"]}';
  opened text := '(SELECT recorded_at FROM clockgrove.events WHERE tenant_id = ''tenant-a'' AND event_id = ''event-a-public'')';
  private_opened text := '(SELECT recorded_at FROM clockgrove.events WHERE tenant_id = ''tenant-a'' AND event_id = ''event-a-private'')';
  node_insert text := 'INSERT INTO clockgrove.graph_nodes (tenant_id, world_id, timeline_id, node_id, node_kind, first_event_id, access_class, principal_id) VALUES ';
  edge_insert text := 'INSERT INTO clockgrove.graph_edges (tenant_id, world_id, timeline_id, edge_id, edge_type, from_node, to_node, source_event_id, valid_from, recorded_from, valid_to, recorded_to, ended_by_event_id, access_class, principal_id) VALUES ';
  evidence_insert text := 'INSERT INTO clockgrove.graph_evidence (tenant_id, world_id, timeline_id, edge_id, event_id, role, access_class, principal_id) VALUES ';
  batch jsonb := '{"nodes":[{"nodeId":"object-batch","kind":"object","eventId":"event-a-public"}],"ops":[{"op":"open","edgeId":"edge-batch","type":"located-in","from":"object-batch","to":"space-a","eventId":"event-a-public","validFrom":"0","closes":true}]}';
  attempt record;
  statement text;
  affected bigint;
  changed integer;
BEGIN
  -- A second world of the tenant, whose creation installs its own system principal (0017).
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');

  -- The world's system principal projects a node and an open edge from its public event.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', ceiling);
  EXECUTE node_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'object-new', 'object', 'event-a-public', 'public_scene', 'system:world:world-a')$q$;
  EXECUTE edge_insert || format($q$('tenant-a', 'world-a', 'timeline-a', 'edge-new', 'located-in', 'object-new', 'space-a', 'event-a-public', 0, %s, NULL, NULL, NULL, 'public_scene', 'system:world:world-a')$q$, opened);

  FOR attempt IN SELECT * FROM (VALUES
    ('node by an ordinary principal', 'principal-a',
     node_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'object-x', 'object', 'event-a-public', 'public_scene', 'principal-a')$q$),
    ('node by an ordinary principal naming the world principal', 'principal-a',
     node_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'object-x', 'object', 'event-a-public', 'public_scene', 'system:world:world-a')$q$),
    ('node by another tenant''s world principal', 'system:world:world-b',
     node_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'object-x', 'object', 'event-a-public', 'public_scene', 'system:world:world-b')$q$),
    ('node of world A by world B''s principal', 'system:world:world-x',
     node_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'object-x', 'object', 'event-a-public', 'public_scene', 'system:world:world-x')$q$),
    ('node of world A by world B''s principal naming world A''s', 'system:world:world-x',
     node_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'object-x', 'object', 'event-a-public', 'public_scene', 'system:world:world-a')$q$),
    ('node citing an event of another world', 'system:world:world-x',
     node_insert || $q$('tenant-a', 'world-x', 'timeline-x', 'object-x', 'object', 'event-a-public', 'public_scene', 'system:world:world-x')$q$),
    ('node with a mismatched access class', 'system:world:world-a',
     node_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'object-x', 'object', 'event-a-public', 'conversation', 'system:world:world-a')$q$),
    ('node citing a private event as public', 'system:world:world-a',
     node_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'object-x', 'object', 'event-a-private', 'public_scene', 'system:world:world-a')$q$),
    ('edge by an ordinary principal', 'principal-a',
     edge_insert || format($q$('tenant-a', 'world-a', 'timeline-a', 'edge-x', 'located-in', 'object-a', 'space-a', 'event-a-public', 0, %s, NULL, NULL, NULL, 'public_scene', 'principal-a')$q$, opened)),
    ('edge of world A by world B''s principal', 'system:world:world-x',
     edge_insert || format($q$('tenant-a', 'world-a', 'timeline-a', 'edge-x', 'located-in', 'object-a', 'space-a', 'event-a-public', 0, %s, NULL, NULL, NULL, 'public_scene', 'system:world:world-x')$q$, opened)),
    ('edge with a mismatched access class', 'system:world:world-a',
     edge_insert || format($q$('tenant-a', 'world-a', 'timeline-a', 'edge-x', 'located-in', 'object-a', 'space-a', 'event-a-public', 0, %s, NULL, NULL, NULL, 'conversation', 'system:world:world-a')$q$, opened)),
    ('edge citing a private event as public', 'system:world:world-a',
     edge_insert || format($q$('tenant-a', 'world-a', 'timeline-a', 'edge-x', 'located-in', 'object-a', 'space-a', 'event-a-private', 1, %s, NULL, NULL, NULL, 'public_scene', 'system:world:world-a')$q$, private_opened)),
    ('edge with a forged recorded time', 'system:world:world-a',
     edge_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'edge-x', 'located-in', 'object-a', 'space-a', 'event-a-public', 0, '2000-01-01T00:00:00Z', NULL, NULL, NULL, 'public_scene', 'system:world:world-a')$q$),
    ('edge inserted already closed', 'system:world:world-a',
     edge_insert || format($q$('tenant-a', 'world-a', 'timeline-a', 'edge-x', 'located-in', 'object-a', 'space-a', 'event-a-public', 0, %1$s, 0, %1$s, 'event-a-public', 'public_scene', 'system:world:world-a')$q$, opened)),
    ('evidence by an ordinary principal', 'principal-a',
     evidence_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'edge-new', 'event-a-public', 'source', 'public_scene', 'principal-a')$q$),
    ('evidence of world A by world B''s principal', 'system:world:world-x',
     evidence_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'edge-new', 'event-a-public', 'source', 'public_scene', 'system:world:world-x')$q$),
    ('evidence with a mismatched access class', 'system:world:world-a',
     evidence_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'edge-new', 'event-a-public', 'source', 'conversation', 'system:world:world-a')$q$),
    ('evidence citing another event as the source', 'system:world:world-a',
     evidence_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'edge-new', 'event-a-private', 'source', 'public_scene', 'system:world:world-a')$q$),
    ('ending evidence of an open edge', 'system:world:world-a',
     evidence_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'edge-new', 'event-a-public', 'ended', 'public_scene', 'system:world:world-a')$q$)
  ) AS t (label, principal, statement) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal, ceiling);
    BEGIN
      EXECUTE attempt.statement;
      RAISE EXCEPTION 'graph write accepted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', ceiling);
  EXECUTE evidence_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'edge-new', 'event-a-public', 'source', 'public_scene', 'system:world:world-a')$q$;

  -- Another principal closes no edge.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  EXECUTE format($q$UPDATE clockgrove.graph_edges SET valid_to = 0, recorded_to = %s, ended_by_event_id = 'event-a-public' WHERE edge_id = 'edge-new'$q$, opened);
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN
    RAISE EXCEPTION 'another principal closed a graph edge';
  END IF;

  -- The world's system principal closes it only citing an ending event of its class and recorded time.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', ceiling);
  FOREACH statement IN ARRAY ARRAY[
    format($q$UPDATE clockgrove.graph_edges SET valid_to = 1, recorded_to = %s, ended_by_event_id = 'event-a-private' WHERE edge_id = 'edge-new'$q$, private_opened),
    $q$UPDATE clockgrove.graph_edges SET valid_to = 0, recorded_to = '2000-01-01T00:00:00Z', ended_by_event_id = 'event-a-public' WHERE edge_id = 'edge-new'$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'graph edge closed by a forged ending: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  EXECUTE format($q$UPDATE clockgrove.graph_edges SET valid_to = 0, recorded_to = %s, ended_by_event_id = 'event-a-public' WHERE edge_id = 'edge-new'$q$, opened);
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'the world''s system principal did not close its graph edge';
  END IF;
  EXECUTE evidence_insert || $q$('tenant-a', 'world-a', 'timeline-a', 'edge-new', 'event-a-public', 'ended', 'public_scene', 'system:world:world-a')$q$;

  -- A closed edge never changes again, and an open one changes nothing but its closing.
  FOREACH statement IN ARRAY ARRAY[
    format($q$UPDATE clockgrove.graph_edges SET valid_to = 0, recorded_to = %s, ended_by_event_id = 'event-a-public' WHERE edge_id = 'edge-new'$q$, opened),
    $q$UPDATE clockgrove.graph_edges SET valid_to = NULL, recorded_to = NULL, ended_by_event_id = NULL WHERE edge_id = 'edge-new'$q$,
    $q$UPDATE clockgrove.graph_edges SET superseded_by = 'edge-a' WHERE edge_id = 'edge-new'$q$,
    $q$UPDATE clockgrove.graph_edges SET from_node = 'space-a' WHERE edge_id = 'edge-a'$q$,
    $q$UPDATE clockgrove.graph_edges SET to_node = 'object-new' WHERE edge_id = 'edge-a'$q$,
    $q$UPDATE clockgrove.graph_edges SET edge_type = 'member-of' WHERE edge_id = 'edge-a'$q$,
    $q$UPDATE clockgrove.graph_edges SET valid_from = 1 WHERE edge_id = 'edge-a'$q$,
    $q$UPDATE clockgrove.graph_edges SET access_class = 'conversation' WHERE edge_id = 'edge-a'$q$,
    $q$UPDATE clockgrove.graph_edges SET principal_id = 'principal-a' WHERE edge_id = 'edge-a'$q$,
    $q$UPDATE clockgrove.graph_edges SET tenant_id = 'tenant-b' WHERE edge_id = 'edge-a'$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'graph edge changed: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
    END;
  END LOOP;

  -- A node changes only to name an earlier first event, and only by its world's system principal:
  -- another principal reaches no node, and the same event, a later one or one of another access
  -- class is refused.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  UPDATE clockgrove.graph_nodes SET first_event_id = 'event-a-public' WHERE node_id = 'object-new';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN
    RAISE EXCEPTION 'another principal changed a graph node';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', ceiling);
  FOREACH statement IN ARRAY ARRAY[
    $q$UPDATE clockgrove.graph_nodes SET first_event_id = 'event-a-public' WHERE node_id = 'object-new'$q$,
    $q$UPDATE clockgrove.graph_nodes SET first_event_id = 'event-a-private' WHERE node_id = 'object-new'$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'graph node changed: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN SQLSTATE 'CG006' OR insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- Nodes change nothing else, evidence never changes; nothing is deleted or truncated.
  FOREACH statement IN ARRAY ARRAY[
    $q$UPDATE clockgrove.graph_nodes SET node_kind = 'actor' WHERE node_id = 'object-a'$q$,
    $q$UPDATE clockgrove.graph_evidence SET event_id = event_id$q$,
    $q$DELETE FROM clockgrove.graph_nodes$q$,
    $q$DELETE FROM clockgrove.graph_edges$q$,
    $q$DELETE FROM clockgrove.graph_evidence$q$,
    $q$TRUNCATE clockgrove.graph_evidence$q$,
    $q$TRUNCATE clockgrove.graph_edges CASCADE$q$,
    $q$TRUNCATE clockgrove.graph_nodes CASCADE$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'graph row changed or removed: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- The writer function runs as its caller: another principal writes nothing through it, an op
  -- citing an event of another world is refused, and a redelivered batch adds nothing.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  BEGIN
    PERFORM clockgrove.project_world_graph('tenant-a', 'world-a', 'timeline-a', batch);
    RAISE EXCEPTION 'another principal projected the world graph' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-x', ceiling);
  BEGIN
    PERFORM clockgrove.project_world_graph('tenant-a', 'world-x', 'timeline-x', batch);
    RAISE EXCEPTION 'a graph op cited an event of another world' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG006' THEN NULL;
  END;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', ceiling);
  changed := clockgrove.project_world_graph('tenant-a', 'world-a', 'timeline-a', batch);
  IF changed <> 2 THEN
    RAISE EXCEPTION 'the first projection of a batch changed % rows, expected 2', changed;
  END IF;
  changed := clockgrove.project_world_graph('tenant-a', 'world-a', 'timeline-a', batch);
  IF changed <> 0
     OR (SELECT count(*) FROM clockgrove.graph_nodes WHERE node_id = 'object-batch') <> 1
     OR (SELECT count(*) FROM clockgrove.graph_edges WHERE edge_id = 'edge-batch') <> 1
     OR (SELECT count(*) FROM clockgrove.graph_evidence WHERE edge_id = 'edge-batch') <> 1 THEN
    RAISE EXCEPTION 'a redelivered batch changed % rows', changed;
  END IF;

  -- Reads: none without public_scene; with it, only the session's tenant.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', no_public);
  IF (SELECT count(*) FROM clockgrove.graph_nodes) <> 0
     OR (SELECT count(*) FROM clockgrove.graph_edges) <> 0
     OR (SELECT count(*) FROM clockgrove.graph_evidence) <> 0 THEN
    RAISE EXCEPTION 'a ceiling without public_scene read world graph rows';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', public_only);
  IF (SELECT count(*) FROM clockgrove.graph_nodes) <> 8
     OR (SELECT count(*) FROM clockgrove.graph_edges) <> 7
     OR (SELECT count(*) FROM clockgrove.graph_evidence) <> 4
     OR (SELECT count(*) FROM clockgrove.graph_edges WHERE tenant_id <> 'tenant-a') <> 0 THEN
    RAISE EXCEPTION 'public_scene ceiling did not read exactly its own tenant world graph';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b', public_only);
  IF (SELECT count(*) FROM clockgrove.graph_nodes) <> 0
     OR (SELECT count(*) FROM clockgrove.graph_edges) <> 0
     OR (SELECT count(*) FROM clockgrove.graph_evidence) <> 0 THEN
    RAISE EXCEPTION 'another tenant read the world graph';
  END IF;
END;
$$;
ROLLBACK;

-- Retrieval (0098): a turn's search reads only its session actor's own current beliefs and direct
-- episodes, on its timeline and its fork ancestry up to the cut its fork manifest recorded; RLS and
-- that scope apply before any row is ranked. The projection is written only by the world's system
-- principal beside the event it indexes in the same transaction, and never changed; its rebuild from
-- the journal holds only what that writer would have written.
BEGIN;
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
-- Returns the rows written: none when the caller cannot read the source event (issue 1236).
CREATE FUNCTION pg_temp.memory_index(event text, principal text, forged text DEFAULT NULL)
RETURNS bigint LANGUAGE plpgsql AS $f$
DECLARE written bigint;
BEGIN
  INSERT INTO clockgrove.cognitive_search (tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence,
    source_kind, source_id, revision, epistemic, content, byte_length, source_hash, principal_id)
  SELECT tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence,
         CASE event_type WHEN 'BeliefRevised' THEN 'belief' ELSE 'episode' END,
         coalesce(payload ->> 'beliefId', payload ->> 'episodeId'), coalesce((payload ->> 'revision')::integer, 1),
         payload -> 'provenance' ->> 'epistemic', content, octet_length(content),
         encode(sha256(convert_to(content, 'UTF8')), 'hex'), principal
    FROM clockgrove.cognitive_events,
         LATERAL coalesce(forged, clockgrove.cognitive_search_text(event_type, payload)) AS content
   WHERE event_id = event;
  GET DIAGNOSTICS written = ROW_COUNT;
  RETURN written;
END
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
        'participants', '["food"]'::jsonb, 'place', '{"spaceId":"snack-dish"}'::jsonb) END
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
-- principal-a talks to actor-x on branch-1; principal-a2 on timeline-a, whose summary mentions food.
SELECT pg_temp.act_as('tenant-a', 'principal-a2');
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
DO $$
DECLARE
  talk text := '{"version":1,"allowedCategories":["conversation"]}';
  attempt record;
  statement text;
  written bigint;
BEGIN
  -- The exact candidates of each session, whether RLS admits only the session's actor (a Talk
  -- participant's ceiling) or the whole tenant's cognition: the WHERE clause scopes either way.
  FOR attempt IN SELECT * FROM (VALUES
    ('principal-a', talk, 'session-m1', ARRAY['memory-x-belief-2', 'memory-x-branch', 'memory-x-direct']),
    ('principal-a', NULL, 'session-m1', ARRAY['memory-x-belief-2', 'memory-x-branch', 'memory-x-direct']),
    ('principal-a', talk, 'session-m2', NULL),
    ('principal-a2', talk, 'session-m1', NULL),
    ('principal-a2', talk, 'session-m2', ARRAY['memory-x-belief-2', 'memory-x-direct', 'memory-x-late'])
  ) AS t (principal, ceiling, session, expected) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.principal, coalesce(attempt.ceiling,
      '{"version":1,"allowedCategories":["conversation","private_cognition"]}'));
    IF (SELECT array_agg(event_id ORDER BY event_id)
          FROM clockgrove.actor_memory_candidates('tenant-a', attempt.session, 'Is the snack dish food?'))
       IS DISTINCT FROM attempt.expected THEN
      RAISE EXCEPTION '% in % retrieved the wrong memories', attempt.principal, attempt.session;
    END IF;
  END LOOP;
  -- Neither listing nor ranking nor the search hands a hidden row to a non-leakproof function.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', talk);
  PERFORM set_config('attack.seen', '', true);
  PERFORM count(*) FROM clockgrove.cognitive_search WHERE pg_temp.leak(event_id);
  PERFORM ts_rank(search_vector, to_tsquery('english', 'snack | food')) FROM clockgrove.cognitive_search
    WHERE search_vector @@ to_tsquery('english', 'snack | food') AND pg_temp.leak(event_id);
  PERFORM count(*) FROM clockgrove.actor_memory_candidates('tenant-a', 'session-m1', 'snack dish food')
    WHERE pg_temp.leak(event_id);
  IF current_setting('attack.seen') !~ 'memory-x-branch'
     OR current_setting('attack.seen') ~ '(memory-y|memory-x-world|memory-x-tenant|memory-x-sibling|belief-revision)'
     OR EXISTS (SELECT 1 FROM clockgrove.cognitive_search
                 WHERE actor_id <> 'actor-x' OR world_id <> 'world-a' OR tenant_id <> 'tenant-a'
                    OR timeline_id NOT IN ('timeline-a', 'branch-1')) THEN
    RAISE EXCEPTION 'a participant saw foreign cognition: %', current_setting('attack.seen');
  END IF;

  -- Only the world's system principal indexes, only an event of its own transaction, only as rendered;
  -- not even an episode a principal appended itself under its own private_cognition decision (0088).
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
    event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
    principal_id, command_id, authority_decision_id)
  SELECT tenant_id, world_id, timeline_id, actor_id, 6, 'memory-x-own', event_type, 2, 6, privacy_class,
         payload, payload_hash, 'principal-a', 'command-a', 'authority:command-a'
    FROM clockgrove.cognitive_events WHERE event_id = 'memory-x-direct';
  FOR attempt IN SELECT * FROM (VALUES
    ('own episode', 'principal-a', 'principal-a', 'memory-x-own', NULL),
    ('participant', 'principal-a', 'principal-a', 'memory-x-pending', NULL),
    ('participant as the world', 'principal-a', 'system:world:world-a', 'memory-x-pending', NULL),
    ('another world', 'system:world:world-x', 'system:world:world-x', 'memory-x-pending', NULL),
    ('earlier transaction', 'system:world:world-a', 'system:world:world-a', 'belief-revision:' || repeat('a', 64), NULL),
    ('forged text', 'system:world:world-a', 'system:world:world-a', 'memory-x-pending', 'episode snack dish food')
  ) AS t (label, actor, principal, event, forged) LOOP
    PERFORM pg_temp.act_as('tenant-a', attempt.actor);
    BEGIN
      -- Another world's principal no longer reads the source event at all (issue 1236); every other
      -- attempt reads it and is refused by the writer policy.
      written := pg_temp.memory_index(attempt.event, attempt.principal, attempt.forged);
      IF written <> 0 OR attempt.label <> 'another world' THEN
        RAISE EXCEPTION 'search row written, or its source hidden: %', attempt.label USING ERRCODE = 'XX999';
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  FOREACH statement IN ARRAY ARRAY['UPDATE clockgrove.cognitive_search SET epistemic = ''direct''',
      'DELETE FROM clockgrove.cognitive_search', 'TRUNCATE clockgrove.cognitive_search'] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'search projection changed: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', talk);
  IF jsonb_array_length(clockgrove.turn_retrieval_candidates('tenant-a','session-m1','actor','snack food')) <> 3 THEN
    RAISE EXCEPTION 'actor cache did not contain its three authorized matches';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  PERFORM pg_temp.memory_index('memory-x-pending', 'system:world:world-a');
  PERFORM pg_temp.act_as('tenant-a','principal-a',talk);
  IF (SELECT array_agg(value->>'source_id' ORDER BY value->>'source_id')
      FROM jsonb_array_elements(clockgrove.turn_retrieval_candidates('tenant-a','session-m1','actor','snack food')))
       IS DISTINCT FROM ARRAY['belief-x','episode-x','memory-x-branch','memory-x-pending'] THEN
    RAISE EXCEPTION 'actor cache survived its source index write in the same transaction';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a');

  -- Versioned embeddings are a system-owned projection; duplicate delivery is a no-op.
  DECLARE item jsonb; query_vector public.vector := ('[1,'||repeat('0,',1534)||'0]')::public.vector;
    enriched jsonb; lexical jsonb; before_calls bigint;
  BEGIN
    SELECT to_jsonb(i) || jsonb_build_object('chunk_ordinal',0,'source_span','{}'::jsonb,
      'alias','memory.embedding','version','test-v1','model','test-model','dimension',1536,
      'embedding',query_vector::text) INTO item
    FROM clockgrove.cognitive_search i WHERE event_id='memory-x-pending';
    IF NOT clockgrove.write_cognitive_embedding(item)
      OR clockgrove.write_cognitive_embedding(item)
      OR NOT clockgrove.write_cognitive_embedding(item||'{"version":"test-v2"}'::jsonb) THEN
      RAISE EXCEPTION 'embedding version rebuild or deduplication failed';
    END IF;
    FOR item IN SELECT to_jsonb(i) || jsonb_build_object('chunk_ordinal',0,'source_span','{}'::jsonb,
      'alias','memory.embedding','version','test-v1','model','test-model','dimension',1536,
      'embedding',query_vector::text)
      FROM clockgrove.cognitive_search i WHERE event_id IN ('memory-x-direct','memory-x-branch')
    LOOP
      PERFORM clockgrove.write_cognitive_embedding(item);
    END LOOP;
    PERFORM pg_temp.act_as('tenant-a','principal-a',talk);
    BEGIN
      PERFORM clockgrove.write_cognitive_embedding(item);
      RAISE EXCEPTION 'participant wrote embedding' USING ERRCODE='XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RESET ROLE;
    before_calls := coalesce(pg_stat_get_xact_function_calls('clockgrove.actor_memory_candidates(text,text,text)'::regprocedure),0);
    PERFORM pg_temp.act_as('tenant-a','principal-a',talk);
    lexical:=clockgrove.turn_retrieval_candidates('tenant-a','session-m1','actor','snack  food');
    enriched:=clockgrove.turn_vector_candidates('tenant-a','session-m1','actor','snack  food',
      'memory.embedding','test-v1',query_vector);
    IF jsonb_array_length(enriched)<>jsonb_array_length(lexical)
      OR (SELECT value->>'semantic' FROM jsonb_array_elements(enriched)
        WHERE value->>'source_id'='memory-x-pending') IS DISTINCT FROM '1'
      OR (SELECT count(*) FROM jsonb_array_elements(enriched) WHERE value ? 'semantic')<>3
      OR (SELECT value->>'semantic' FROM jsonb_array_elements(enriched)
        WHERE value->>'source_id'='episode-x') IS DISTINCT FROM '1'
      OR (SELECT value->>'semantic' FROM jsonb_array_elements(enriched)
        WHERE value->>'source_id'='memory-x-branch') IS DISTINCT FROM '1'
      OR clockgrove.turn_vector_candidates('tenant-a','session-m1','actor','snack  food',
        'memory.embedding','missing-version',query_vector) IS DISTINCT FROM lexical THEN
      RAISE EXCEPTION 'exact authorized embedding lookup or lexical fallback failed';
    END IF;
    RESET ROLE;
    IF pg_stat_get_xact_function_calls('clockgrove.actor_memory_candidates(text,text,text)'::regprocedure) IS DISTINCT FROM before_calls+1 THEN
      RAISE EXCEPTION 'warm vector retrieval reran actor ranker';
    END IF;
    PERFORM pg_temp.act_as('tenant-b','principal-b',talk);
    IF clockgrove.turn_vector_candidates('tenant-a','session-m1','actor','snack food',
      'memory.embedding','test-v1',query_vector)<>'[]'::jsonb THEN
      RAISE EXCEPTION 'vector candidates leaked across tenant';
    END IF;
    PERFORM pg_temp.act_as('tenant-a','system:world:world-a');
  END;

  IF (SELECT count(*) FROM clockgrove.cognitive_search WHERE event_id = 'memory-x-pending') <> 1 THEN
    RAISE EXCEPTION 'the world''s system principal did not index its own event';
  END IF;
  -- The rebuild from the journal (0098's backfill) holds exactly the rows the writer wrote: never the
  -- episode principal-a appended itself, which the writer refused above.
  IF EXISTS (SELECT 1 FROM clockgrove.cognitive_search_journal WHERE event_id = 'memory-x-own')
     OR (SELECT array_agg(event_id ORDER BY event_id) FROM clockgrove.cognitive_search_journal
          WHERE event_id LIKE 'memory-%')
        IS DISTINCT FROM (SELECT array_agg(event_id ORDER BY event_id) FROM clockgrove.cognitive_search
          WHERE event_id LIKE 'memory-%') THEN
    RAISE EXCEPTION 'the journal rebuild differs from what the writer wrote';
  END IF;
END;
$$;
ROLLBACK;

-- World graph traversal (0100): the walk reads under the caller's own authority, so it never returns
-- an edge or node whose access class the ceiling lacks, nor one of another world or tenant; a walk
-- over its node cap or a request outside the bounds is refused whole.
BEGIN;
DO $$
DECLARE
  types text[] := ARRAY['parent-of', 'member-of', 'located-in'];
  wide text := '{"version":1,"allowedCategories":["public_scene","conversation"]}';
  public_only text := '{"version":1,"allowedCategories":["public_scene"]}';
  no_public text := '{"version":1,"allowedCategories":["conversation","private_cognition","operator_evidence"]}';
  walk jsonb;
  attempt record;
BEGIN
  -- Beside the seeded public edge (object-a located-in space-a), the world's system principal projects
  -- a node and two edges from the seeded conversation-class event.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a', wide);
  PERFORM clockgrove.project_world_graph('tenant-a', 'world-a', 'timeline-a', '{"nodes":[{"nodeId":"object-secret","kind":"object","eventId":"event-a-private"}],"ops":[{"op":"open","edgeId":"edge-secret","type":"parent-of","from":"object-a","to":"object-secret","eventId":"event-a-private","validFrom":"1"},{"op":"open","edgeId":"edge-hidden","type":"member-of","from":"object-a","to":"space-a","eventId":"event-a-private","validFrom":"1"}]}');
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene","conversation"]}');
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');

  PERFORM pg_temp.act_as('tenant-a', 'principal-a', wide);
  walk := clockgrove.traverse_world_graph('tenant-a', 'world-a', 'timeline-a', 'object-a', types, 'both', 4, 256, NULL);
  -- The four seeded actors stand in space-a too (seed.sql), two hops from object-a.
  IF jsonb_path_query_array(walk, '$.edges[*].edgeId')
       <> '["edge-hidden", "edge-secret", "edge-a", "edge-actor", "edge-actor-x", "edge-keeper", "edge-other-actor"]'::jsonb
     AND jsonb_path_query_array(walk, '$.edges[*].edgeId')
       <> '["edge-a", "edge-actor", "edge-actor-x", "edge-keeper", "edge-other-actor", "edge-hidden", "edge-secret"]'::jsonb
     OR jsonb_path_query_array(walk, '$.nodes[*].nodeId')
       <> '["object-a", "object-secret", "space-a", "actor", "actor-x", "keeper", "other-actor"]'::jsonb THEN
    RAISE EXCEPTION 'a ceiling holding both classes walked %', walk;
  END IF;
  IF jsonb_path_query_array(walk, '$.edges[*] ? (@.edgeId == "edge-a").evidence[*].eventId') <> '["event-a-public"]'::jsonb THEN
    RAISE EXCEPTION 'an edge''s evidence path is not its source event: %', walk;
  END IF;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a', public_only);
  walk := clockgrove.traverse_world_graph('tenant-a', 'world-a', 'timeline-a', 'object-a', types, 'both', 4, 256, NULL);
  IF jsonb_path_query_array(walk, '$.edges[*].edgeId')
       <> '["edge-a", "edge-actor", "edge-actor-x", "edge-keeper", "edge-other-actor"]'::jsonb
     OR jsonb_path_query_array(walk, '$.nodes[*].nodeId')
       <> '["object-a", "space-a", "actor", "actor-x", "keeper", "other-actor"]'::jsonb THEN
    RAISE EXCEPTION 'a public_scene ceiling walked an edge or node above it: %', walk;
  END IF;

  FOR attempt IN SELECT * FROM (VALUES
    ('a ceiling without the start node''s class', 'tenant-a', 'principal-a', no_public, 'tenant-a', 'world-a', 'timeline-a'),
    ('another tenant', 'tenant-b', 'principal-b', wide, 'tenant-a', 'world-a', 'timeline-a'),
    ('another tenant naming its own tenant', 'tenant-b', 'principal-b', wide, 'tenant-b', 'world-a', 'timeline-a'),
    ('another tenant''s world principal', 'tenant-b', 'system:world:world-b', wide, 'tenant-a', 'world-a', 'timeline-a'),
    ('another world of the tenant', 'tenant-a', 'principal-a', wide, 'tenant-a', 'world-x', 'timeline-x'),
    ('another world naming this timeline', 'tenant-a', 'principal-a', wide, 'tenant-a', 'world-x', 'timeline-a')
  ) AS t (label, tenant, principal, ceiling, walk_tenant, walk_world, walk_timeline) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, attempt.ceiling);
    walk := clockgrove.traverse_world_graph(attempt.walk_tenant, attempt.walk_world, attempt.walk_timeline, 'object-a', types, 'both', 4, 256, NULL);
    IF walk IS NOT NULL THEN
      RAISE EXCEPTION 'graph traversal by % read %', attempt.label, walk;
    END IF;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a', wide);
  BEGIN
    PERFORM clockgrove.traverse_world_graph('tenant-a', 'world-a', 'timeline-a', 'object-a', types, 'both', 4, 2, NULL);
    RAISE EXCEPTION 'a walk over its node cap answered' USING ERRCODE = 'XX999';
  EXCEPTION WHEN SQLSTATE 'CG028' THEN NULL;
  END;
  FOR attempt IN SELECT * FROM (VALUES
    (ARRAY['located-in'], 5, 256), (ARRAY['located-in'], 0, 256), (ARRAY['located-in'], 4, 257),
    (ARRAY['trusts'], 4, 256), (ARRAY[]::text[], 4, 256)
  ) AS t (edge_types, depth, cap) LOOP
    BEGIN
      PERFORM clockgrove.traverse_world_graph('tenant-a', 'world-a', 'timeline-a', 'object-a', attempt.edge_types, 'both', attempt.depth, attempt.cap, NULL);
      RAISE EXCEPTION 'a traversal outside the bounds answered: %', attempt USING ERRCODE = 'XX999';
    EXCEPTION WHEN SQLSTATE 'CG029' THEN NULL;
    END;
  END LOOP;
END;
$$;
ROLLBACK;

-- Partition and snapshot cognition (0089) and decision cognition reads (0090): private_cognition rows, readable only under a ceiling
-- holding that class, insertable only with it and only in the principal's own tenant, never updated
-- or deleted. Each record is insertable only by the transaction that owns it (0094): a partition
-- record under an allowing decision this transaction recorded, a snapshot record with its snapshot.
BEGIN;
DO $$
DECLARE
  no_cognition text := '{"version":1,"allowedCategories":["public_scene","operator_evidence","conversation"]}';
  full_ceiling text := '{"version":1,"allowedCategories":["public_scene","private_cognition"]}';
  tbl text;
  attempt record;
  affected bigint;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['partition_cognition', 'snapshot_cognition', 'decision_cognition_reads'] LOOP
    PERFORM pg_temp.act_as('tenant-a', 'principal-a', no_cognition);
    EXECUTE format('SELECT count(*) FROM clockgrove.%I', tbl) INTO affected;
    IF affected <> 0 THEN
      RAISE EXCEPTION 'a ceiling without private_cognition read % rows of %', affected, tbl;
    END IF;
    PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
    EXECUTE format('SELECT count(*) FROM clockgrove.%I', tbl) INTO affected;
    IF affected <> 1 THEN
      RAISE EXCEPTION 'private_cognition ceiling read % rows of %', affected, tbl;
    END IF;
    EXECUTE format('SELECT count(*) FROM clockgrove.%I WHERE tenant_id = %L', tbl, 'tenant-b') INTO affected;
    IF affected <> 0 THEN
      RAISE EXCEPTION 'private_cognition ceiling read % foreign rows of %', affected, tbl;
    END IF;
  END LOOP;

  -- A command this transaction decides, as `begin_command` records one, and the read record its
  -- decisions write: the one insert the writer policy admits.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  INSERT INTO clockgrove.command_receipts
    SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
      '{"command_id":"command-fresh","status":"pending","authority_decision_id":null,"committed_at":null,"canonical_event_ids":[]}'::jsonb)).*
    FROM clockgrove.command_receipts AS receipt
    WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
  INSERT INTO clockgrove.authority_decisions
    SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
      '{"authority_decision_id":"authority:command-fresh","command_id":"command-fresh"}'::jsonb)).*
    FROM clockgrove.authority_decisions AS decision
    WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
  INSERT INTO clockgrove.decision_cognition_reads (tenant_id, timeline_id, partition_id, command_id,
    draft_index, object_id, simulation_time, privacy_class, document_version, document, reads_hash,
    principal_id, authority_decision_id)
  VALUES ('tenant-a', 'timeline-a', 'partition-a', 'command-fresh', 0, 'actor', 0,
    'private_cognition', 1, '[]', repeat('c', 64), 'principal-a', 'authority:command-fresh');
  -- Nor may it name another principal than the session's.
  BEGIN
    INSERT INTO clockgrove.decision_cognition_reads (tenant_id, timeline_id, partition_id, command_id,
      draft_index, object_id, simulation_time, privacy_class, document_version, document, reads_hash,
      principal_id, authority_decision_id)
    VALUES ('tenant-a', 'timeline-a', 'partition-a', 'command-fresh', 1, 'actor', 0,
      'private_cognition', 1, '[]', repeat('c', 64), 'principal-b', 'authority:command-fresh');
    RAISE EXCEPTION 'decision cognition reads inserted for another principal' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Decisions this transaction records elsewhere (0094): one in another world of tenant-a, one in
  -- tenant-b. Neither may stand behind a tenant-a/timeline-a partition record.
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-a2', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-a2', 'timeline-a2');
  INSERT INTO clockgrove.command_receipts
    SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
      '{"command_id":"command-a2","status":"pending","authority_decision_id":null,"committed_at":null,"canonical_event_ids":[]}'::jsonb)).*
    FROM clockgrove.command_receipts AS receipt
    WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
  INSERT INTO clockgrove.authority_decisions
    SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
      '{"authority_decision_id":"authority:command-a2","command_id":"command-a2","world_id":"world-a2","timeline_id":"timeline-a2"}'::jsonb)).*
    FROM clockgrove.authority_decisions AS decision
    WHERE tenant_id = 'tenant-a' AND command_id = 'command-a';
  PERFORM pg_temp.act_as('tenant-b', 'principal-b', full_ceiling);
  INSERT INTO clockgrove.command_receipts
    SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
      '{"command_id":"command-b-fresh","status":"pending","authority_decision_id":null,"committed_at":null,"canonical_event_ids":[]}'::jsonb)).*
    FROM clockgrove.command_receipts AS receipt
    WHERE tenant_id = 'tenant-b' AND command_id = 'command-b';
  INSERT INTO clockgrove.authority_decisions
    SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
      '{"authority_decision_id":"authority:command-b-fresh","command_id":"command-b-fresh"}'::jsonb)).*
    FROM clockgrove.authority_decisions AS decision
    WHERE tenant_id = 'tenant-b' AND command_id = 'command-b';

  -- A partition record names the session principal and an allowing decision this transaction
  -- recorded for its tenant and timeline; the ceiling alone no longer writes one.
  FOR attempt IN SELECT * FROM (VALUES
    ('fresh decision', 'tenant-a', 'principal-a', full_ceiling, 'tenant-a', 'principal-a', 'command-fresh', 'private_cognition', 'inserted'),
    ('no private_cognition', 'tenant-a', 'principal-a', no_cognition, 'tenant-a', 'principal-a', 'command-fresh', 'private_cognition', 'insufficient_privilege'),
    ('public_scene class', 'tenant-a', 'principal-a', full_ceiling, 'tenant-a', 'principal-a', 'command-fresh', 'public_scene', 'check_violation'),
    ('foreign tenant row', 'tenant-a', 'principal-a', full_ceiling, 'tenant-b', 'principal-a', 'command-fresh', 'private_cognition', 'insufficient_privilege'),
    ('another principal named', 'tenant-a', 'principal-a', full_ceiling, 'tenant-a', 'principal-b', 'command-fresh', 'private_cognition', 'insufficient_privilege'),
    ('another transaction''s decision', 'tenant-a', 'principal-a', full_ceiling, 'tenant-a', 'principal-a', 'command-a', 'private_cognition', 'insufficient_privilege'),
    ('no decision', 'tenant-a', 'principal-a', full_ceiling, 'tenant-a', 'principal-a', NULL, 'private_cognition', 'insufficient_privilege'),
    ('unrun command', 'tenant-a', 'principal-a', full_ceiling, 'tenant-a', 'principal-a', 'command-unrun', 'private_cognition', 'insufficient_privilege'),
    ('another world''s decision', 'tenant-a', 'principal-a', full_ceiling, 'tenant-a', 'principal-a', 'command-a2', 'private_cognition', 'insufficient_privilege'),
    ('another tenant''s principal', 'tenant-b', 'principal-b', full_ceiling, 'tenant-a', 'principal-b', 'command-b-fresh', 'private_cognition', 'insufficient_privilege'),
    ('another tenant''s decision', 'tenant-a', 'principal-a', full_ceiling, 'tenant-a', 'principal-a', 'command-b-fresh', 'private_cognition', 'insufficient_privilege')
  ) AS t (label, session_tenant, session_principal, ceiling, tenant, principal, command, class, expected) LOOP
    PERFORM pg_temp.act_as(attempt.session_tenant, attempt.session_principal, attempt.ceiling);
    BEGIN
      -- The seeded row holds the key, so an admitted insert meets the primary key.
      INSERT INTO clockgrove.partition_cognition (tenant_id, timeline_id, partition_id, privacy_class,
        document_version, document, cognition_hash, principal_id, command_id, authority_decision_id)
      VALUES (attempt.tenant, CASE attempt.tenant WHEN 'tenant-a' THEN 'timeline-a' ELSE 'timeline-b' END,
        CASE attempt.tenant WHEN 'tenant-a' THEN 'partition-a' ELSE 'partition-b' END,
        attempt.class, 1, '[]', repeat('c', 64), attempt.principal, attempt.command,
        'authority:' || attempt.command);
      RAISE EXCEPTION 'partition cognition inserted: %', attempt.label USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN unique_violation THEN
        IF attempt.expected <> 'inserted' THEN
          RAISE EXCEPTION 'partition cognition insert reached the key: %', attempt.label;
        END IF;
      WHEN insufficient_privilege THEN
        IF attempt.expected <> 'insufficient_privilege' THEN
          RAISE EXCEPTION 'partition cognition insert refused as insufficient_privilege: %', attempt.label;
        END IF;
      WHEN check_violation THEN
        IF attempt.expected <> 'check_violation' THEN
          RAISE EXCEPTION 'partition cognition insert refused as check_violation: %', attempt.label;
        END IF;
    END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  SELECT count(*) INTO affected FROM clockgrove.partition_cognition;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'refused partition cognition inserts left % tenant-a rows', affected;
  END IF;

  -- A snapshot this transaction writes, with its record: the one snapshot record the writer policy
  -- admits. Its head (1) is free in `snapshots_partition_head`.
  INSERT INTO clockgrove.snapshots
    SELECT (jsonb_populate_record(NULL::clockgrove.snapshots, to_jsonb(snapshot) ||
      '{"snapshot_id":"snapshot-fresh","covered_sequence":1,"covered_partition_sequence":1}'::jsonb)).*
    FROM clockgrove.snapshots AS snapshot
    WHERE tenant_id = 'tenant-a' AND snapshot_id = 'snapshot-a';
  INSERT INTO clockgrove.snapshot_cognition (tenant_id, snapshot_id, privacy_class, document_version,
    document, cognition_hash)
  VALUES ('tenant-a', 'snapshot-fresh', 'private_cognition', 1, '[]', repeat('c', 64));

  FOR attempt IN SELECT * FROM (VALUES
    -- The seeded snapshot was written by another transaction (0094).
    ('snapshot', full_ceiling, 'tenant-a', 'private_cognition', 'insufficient_privilege'),
    ('snapshot-fresh', full_ceiling, 'tenant-a', 'private_cognition', 'inserted'),
    ('snapshot-fresh', no_cognition, 'tenant-a', 'private_cognition', 'insufficient_privilege'),
    ('snapshot', no_cognition, 'tenant-a', 'private_cognition', 'insufficient_privilege'),
    ('snapshot', full_ceiling, 'tenant-b', 'private_cognition', 'insufficient_privilege'),
    ('snapshot-fresh', full_ceiling, 'tenant-a', 'public_scene', 'check_violation'),
    -- A read record binds to its command's allowing decision recorded by the same transaction
    -- (command-fresh, recorded above), so a principal holding private_cognition can neither add one
    -- to a command another transaction committed (command-a) nor plant one for a command that has
    -- not run (command-unrun).
    ('fresh', full_ceiling, 'tenant-a', 'private_cognition', 'inserted'),
    ('reads', full_ceiling, 'tenant-a', 'private_cognition', 'insufficient_privilege'),
    ('unrun', full_ceiling, 'tenant-a', 'private_cognition', 'insufficient_privilege'),
    ('fresh', no_cognition, 'tenant-a', 'private_cognition', 'insufficient_privilege'),
    ('reads', full_ceiling, 'tenant-b', 'private_cognition', 'insufficient_privilege'),
    ('fresh', full_ceiling, 'tenant-a', 'public_scene', 'check_violation')
  ) AS t (kind, ceiling, tenant, class, expected) LOOP
    PERFORM pg_temp.act_as('tenant-a', 'principal-a', attempt.ceiling);
    BEGIN
      -- A fresh key would need a fresh parent row, so the primary key is the only refusal an
      -- accepted-looking insert can meet: the seeded row is already there.
      IF attempt.kind IN ('reads', 'unrun', 'fresh') THEN
        INSERT INTO clockgrove.decision_cognition_reads (tenant_id, timeline_id, partition_id, command_id,
          draft_index, object_id, simulation_time, privacy_class, document_version, document, reads_hash,
          principal_id, authority_decision_id)
        VALUES (attempt.tenant, CASE attempt.tenant WHEN 'tenant-a' THEN 'timeline-a' ELSE 'timeline-b' END,
          CASE attempt.tenant WHEN 'tenant-a' THEN 'partition-a' ELSE 'partition-b' END,
          CASE WHEN attempt.kind = 'unrun' THEN 'command-unrun' WHEN attempt.kind = 'fresh' THEN 'command-fresh'
               WHEN attempt.tenant = 'tenant-a' THEN 'command-a' ELSE 'command-b' END,
          CASE attempt.kind WHEN 'fresh' THEN 0 ELSE 1 END, 'actor', 0, attempt.class, 1, '[]',
          repeat('c', 64), 'principal-a',
          CASE WHEN attempt.kind = 'unrun' THEN 'authority:command-unrun'
               WHEN attempt.kind = 'fresh' THEN 'authority:command-fresh'
               WHEN attempt.tenant = 'tenant-a' THEN 'authority:command-a' ELSE 'authority:command-b' END);
      ELSE
        INSERT INTO clockgrove.snapshot_cognition (tenant_id, snapshot_id, privacy_class,
          document_version, document, cognition_hash)
        VALUES (attempt.tenant, CASE WHEN attempt.kind = 'snapshot-fresh' THEN 'snapshot-fresh'
            WHEN attempt.tenant = 'tenant-a' THEN 'snapshot-a' ELSE 'snapshot-b' END,
          attempt.class, 1, '[]', repeat('c', 64));
      END IF;
      RAISE EXCEPTION '% cognition inserted: % %', attempt.kind, attempt.tenant, attempt.class
        USING ERRCODE = 'XX999';
    EXCEPTION
      WHEN unique_violation THEN
        IF attempt.expected <> 'inserted' THEN
          RAISE EXCEPTION '% cognition insert reached the key: % % %', attempt.kind, attempt.ceiling, attempt.tenant, attempt.class;
        END IF;
      WHEN insufficient_privilege THEN
        IF attempt.expected <> 'insufficient_privilege' THEN
          RAISE EXCEPTION '% cognition insert refused as insufficient_privilege', attempt.kind;
        END IF;
      WHEN check_violation THEN
        IF attempt.expected <> 'check_violation' THEN
          RAISE EXCEPTION '% cognition insert refused as check_violation', attempt.kind;
        END IF;
    END;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  BEGIN
    UPDATE clockgrove.partition_cognition SET cognition_hash = repeat('f', 64);
    RAISE EXCEPTION 'partition cognition updated' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.partition_cognition;
    RAISE EXCEPTION 'partition cognition deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.decision_cognition_reads SET reads_hash = repeat('f', 64);
    RAISE EXCEPTION 'decision cognition reads updated' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.decision_cognition_reads;
    RAISE EXCEPTION 'decision cognition reads deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE clockgrove.snapshot_cognition SET cognition_hash = repeat('f', 64);
    RAISE EXCEPTION 'snapshot cognition updated' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM clockgrove.snapshot_cognition;
    RAISE EXCEPTION 'snapshot cognition deleted' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
ROLLBACK;

-- Timeline forks (0096): a manifest is private_cognition, read only in its tenant under a ceiling
-- holding that class, written only by the session principal beside a branch row and an allowing
-- world-author decision of its own transaction, and never changed. The runtime inserts a branch only
-- with a parent and such a decision; a fork's parent and kind never change; a world holds at most 8
-- non-archived branches (CG026); a parented branch commits only with its manifest (CG027).
BEGIN;
DO $$
DECLARE
  full_ceiling text := '{"version":1,"allowedCategories":["public_scene","private_cognition"]}';
  attempt record;
  seen bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-b', 'principal-b', full_ceiling);
  SELECT count(*) INTO seen FROM clockgrove.fork_manifests WHERE branch_timeline_id='branch-a';
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}');
  IF seen <> 0 OR (SELECT count(*) FROM clockgrove.fork_manifests) <> 0 THEN
    RAISE EXCEPTION 'fork manifests read across tenants or without private_cognition';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', full_ceiling);
  IF (SELECT count(*) FROM clockgrove.fork_manifests) <> 2 THEN
    RAISE EXCEPTION 'the seeded fork manifest is not readable in its tenant';
  END IF;

  -- No decision, a parentless branch, then a decision of this transaction without runtime:world-author.
  FOR attempt IN SELECT * FROM (VALUES ('timeline-a', 'fork-none'), (NULL, 'fork-none'),
    ('timeline-a', 'fork-plain')) AS t (parent, fork) LOOP
    IF attempt.fork <> 'fork-none' THEN
      INSERT INTO clockgrove.command_receipts
        SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
          jsonb_build_object('command_id', 'trusted:fork:' || attempt.fork, 'status', 'pending',
            'authority_decision_id', NULL, 'committed_at', NULL))).*
        FROM clockgrove.command_receipts AS receipt
        WHERE tenant_id = 'tenant-a' AND command_id = 'trusted:fork:fork-a';
      INSERT INTO clockgrove.authority_decisions
        SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
          jsonb_build_object('authority_decision_id', 'authority:' || attempt.fork,
            'command_id', 'trusted:fork:' || attempt.fork, 'inputs', '{"grants":[]}'::jsonb))).*
        FROM clockgrove.authority_decisions AS decision
        WHERE tenant_id = 'tenant-a' AND command_id = 'trusted:fork:fork-a';
    END IF;
    BEGIN
      INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, parent_timeline_id)
      VALUES ('tenant-a', 'world-a', 'branch-x', 'branch', attempt.parent);
      RAISE EXCEPTION 'branch timeline inserted: %/%', attempt.parent, attempt.fork USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- The fork as the runtime writes it: an allowing world-author decision, the branch, its manifest.
  INSERT INTO clockgrove.command_receipts
    SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(receipt) ||
      '{"command_id":"trusted:fork:fork-fresh","status":"pending","authority_decision_id":null,"committed_at":null}'::jsonb)).*
    FROM clockgrove.command_receipts AS receipt
    WHERE tenant_id = 'tenant-a' AND command_id = 'trusted:fork:fork-a';
  INSERT INTO clockgrove.authority_decisions
    SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions, to_jsonb(decision) ||
      '{"authority_decision_id":"authority:fork-fresh","command_id":"trusted:fork:fork-fresh"}'::jsonb)).*
    FROM clockgrove.authority_decisions AS decision
    WHERE tenant_id = 'tenant-a' AND command_id = 'trusted:fork:fork-a';
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, parent_timeline_id)
  VALUES ('tenant-a', 'world-a', 'branch-fresh', 'branch', 'timeline-a'),
         ('tenant-a', 'world-a', 'branch-fresh2', 'branch', 'timeline-a');
  FOR attempt IN SELECT * FROM (VALUES
    ('admitted', 'branch-fresh', 'fork-fresh', 'principal-a'),
    ('no world-author grant', 'branch-fresh2', 'fork-plain', 'principal-a'),
    ('another transaction''s decision', 'branch-fresh2', 'fork-a', 'principal-a'),
    ('another transaction''s branch', 'branch-a', 'fork-fresh', 'principal-a'),
    ('another principal', 'branch-fresh2', 'fork-fresh', 'principal-b')
  ) AS t (label, branch, fork, principal) LOOP
    BEGIN
      INSERT INTO clockgrove.fork_manifests (tenant_id, world_id, parent_timeline_id,
        branch_timeline_id, fork_request_id, command_id, schema_version, manifest, manifest_hash,
        barrier_pause_ms, barrier_snapshot, principal_id, authority_decision_id)
      VALUES ('tenant-a', 'world-a', 'timeline-a', attempt.branch, attempt.fork,
        'trusted:fork:' || attempt.fork, 1, '{}', repeat('c', 64), 0, pg_current_snapshot(),
        attempt.principal, 'authority:' || attempt.fork);
      IF attempt.label <> 'admitted' THEN
        RAISE EXCEPTION 'fork manifest inserted: %', attempt.label USING ERRCODE = 'XX999';
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      IF attempt.label = 'admitted' THEN RAISE; END IF;
    END;
  END LOOP;

  FOR attempt IN SELECT * FROM (VALUES
    ('42501', $q$UPDATE clockgrove.fork_manifests SET manifest_hash = repeat('d', 64)$q$),
    ('42501', $q$DELETE FROM clockgrove.fork_manifests$q$),
    ('CG006', $q$UPDATE clockgrove.timelines SET parent_timeline_id = NULL WHERE timeline_id = 'branch-a'$q$),
    ('CG006', $q$UPDATE clockgrove.timelines SET kind = 'live' WHERE timeline_id = 'branch-a'$q$),
    ('CG026', $q$INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, parent_timeline_id)
      SELECT 'tenant-a', 'world-a', 'branch-' || n, 'branch', 'timeline-a' FROM generate_series(1, 5) AS n$q$),
    ('CG027', 'SET CONSTRAINTS ALL IMMEDIATE')
  ) AS t (code, statement) LOOP
    BEGIN
      EXECUTE attempt.statement;
      RAISE EXCEPTION 'fork statement admitted: %', attempt.statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN OTHERS THEN
      IF SQLSTATE <> attempt.code THEN RAISE; END IF;
    END;
  END LOOP;
  -- Four branches stand; four more fill the world's eight places, the fifth (above) is refused.
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id, kind, parent_timeline_id)
    SELECT 'tenant-a', 'world-a', 'branch-' || n, 'branch', 'timeline-a' FROM generate_series(1, 4) AS n;
END;
$$;
ROLLBACK;

-- Ingestion (0102). A request is inserted only by its own principal holding a live
-- `runtime:world-ingest` membership of that exact scope (seed.sql grants principal-a one in space-a,
-- with no `runtime:world-operate`), and moved only by its world's system principal, each write citing
-- an allowing decision of that world and timeline recorded by the same transaction. The database
-- refuses to validate a request beyond the requester's grants, refuses illegal edges, and keeps the
-- events immutable and visible only to the requester and the world's system principal.
CREATE FUNCTION pg_temp.ingestion_decide(command text, world text DEFAULT 'world-a',
  timeline text DEFAULT 'timeline-a', outcome text DEFAULT 'allow') RETURNS void
LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes,
    target_address, status, provenance, attribution, action_id, correlation_id, expected)
  VALUES (clockgrove.runtime_tenant_id(), command, 'hash-' || command, convert_to(command, 'UTF8'),
    jsonb_build_object('worldId', world), 'pending', 'attributed',
    '{"effectiveActorId":"ingestion","causalRootActionId":"action-ingestion"}', 'action-ingestion',
    'correlation-ingestion', '{}');
  INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id, outcome,
    world_id, timeline_id, action_id, attribution, inputs, reason_code)
  VALUES (clockgrove.runtime_tenant_id(), 'authority:' || command, command, outcome, world, timeline,
    'action-ingestion', '{"effectiveActorId":"ingestion","causalRootActionId":"action-ingestion"}',
    jsonb_build_object('principalId', clockgrove.runtime_principal_id()),
    CASE outcome WHEN 'deny' THEN 'denied' END);
  UPDATE clockgrove.command_receipts
     SET status = CASE outcome WHEN 'deny' THEN 'rejected' ELSE 'committed' END,
         authority_decision_id = 'authority:' || command, committed_at = statement_timestamp()
   WHERE tenant_id = clockgrove.runtime_tenant_id() AND command_id = command;
END;
$f$;

-- The INSERT of a request row staging the bytes 'source', as a statement.
CREATE FUNCTION pg_temp.ingestion_request_sql(request text, command text,
  privacy text DEFAULT 'conversation', mode text DEFAULT 'unverified-artifact',
  targets text[] DEFAULT ARRAY['space-a'], principal text DEFAULT 'principal-a',
  tenant text DEFAULT 'tenant-a', world text DEFAULT 'world-a', timeline text DEFAULT 'timeline-a',
  part_id text DEFAULT 'partition-a', space text DEFAULT 'space-a', state text DEFAULT 'requested')
RETURNS text
LANGUAGE sql AS $f$
  SELECT format(
    $q$INSERT INTO clockgrove.ingestion_requests (tenant_id, world_id, timeline_id, space_id,
         partition_id, request_id, principal_id, source_sha256, media_type, byte_length, privacy_class,
         authority_mode, target_space_ids, retention, refresh, client_request_key, request_hash, state,
         staged_source, command_id, authority_decision_id)
       VALUES (%L, %L, %L, %L, %L, %L, %L, encode(sha256(convert_to('source', 'UTF8')), 'hex'),
         'text/plain', 6, %L, %L, %L::text[], 'durable', 'none', 'key-1', repeat('e', 64), %L,
         convert_to('source', 'UTF8'), %L, %L)$q$,
    tenant, world, timeline, space, part_id, request, principal, privacy, mode, targets, state,
    command, 'authority:' || command)
$f$;

-- The INSERT of a tenant-a world-a event, as a statement.
CREATE FUNCTION pg_temp.ingestion_event_sql(request text, seq integer, from_state text,
  to_state text, command text, principal text, privacy text DEFAULT 'conversation',
  step text DEFAULT NULL, reason text DEFAULT NULL) RETURNS text
LANGUAGE sql AS $f$
  SELECT format(
    $q$INSERT INTO clockgrove.ingestion_events (tenant_id, world_id, timeline_id, request_id, event_id,
         sequence, from_state, to_state, principal_id, command_id, authority_decision_id, step, reason,
         privacy_class)
       VALUES ('tenant-a', 'world-a', 'timeline-a', %L, %L, %s, %L, %L, %L, %L, %L, %L, %L, %L)$q$,
    request, request || ':' || to_state, seq, from_state, to_state, principal, command,
    'authority:' || command, step, reason, privacy)
$f$;

-- The UPDATE moving a tenant-a request, citing `command`, as a statement.
CREATE FUNCTION pg_temp.ingestion_move_sql(request text, to_state text, command text,
  extra text DEFAULT '') RETURNS text
LANGUAGE sql AS $f$
  SELECT format(
    $q$UPDATE clockgrove.ingestion_requests
          SET state = %L, command_id = %L, authority_decision_id = %L %s
        WHERE tenant_id = 'tenant-a' AND request_id = %L$q$,
    to_state, command, 'authority:' || command, extra, request)
$f$;

-- Runs `statement` in a subtransaction: it must fail with `expected`, or with 'no_rows' reach none.
CREATE FUNCTION pg_temp.ingestion_refused(label text, statement text, expected text DEFAULT '42501')
RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE
  affected bigint;
BEGIN
  BEGIN
    EXECUTE statement;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF expected = 'no_rows' AND affected = 0 THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'ingestion attack succeeded: % (% rows)', label, affected USING ERRCODE = 'XX999';
  EXCEPTION
    WHEN SQLSTATE 'XX999' THEN RAISE;
    WHEN OTHERS THEN
      IF SQLSTATE <> expected THEN
        RAISE EXCEPTION 'ingestion attack % refused with % (%), expected %', label, SQLSTATE, SQLERRM,
          expected;
      END IF;
  END;
END;
$f$;

BEGIN;
-- For this transaction only: a conversation-class artifact standing for a stored source (ingestion
-- never stores public_scene, which the artifact store keeps unencrypted).
SELECT pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["conversation"]}');
INSERT INTO clockgrove.artifact_data_keys (tenant_id, world_id, privacy_class, key_version, kek_id,
  wrapped_key)
VALUES ('tenant-a', 'world-a', 'conversation', 1, 'kek-test', decode(repeat('a3', 61), 'hex'));
INSERT INTO clockgrove.artifact_references (tenant_id, world_id, timeline_id, partition_id, space_id,
  artifact_id, content_hash, media_type, storage_key, byte_length, privacy_class, retention_class,
  encryption, data_key_version)
VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'artifact-a-conversation',
  'sha256:' || repeat('c', 64), 'text/plain',
  'durable/' || encode(convert_to('tenant-a', 'UTF8'), 'hex') || '/sha256/' || repeat('c', 64), 64,
  'conversation', 'durable', 'aes-256-gcm-v1', 1);
DO $$
DECLARE
  ceiling text := '{"version":1,"allowedCategories":["conversation","operator_evidence"]}';
  system_a text := 'system:world:world-a';
  r_ok text := 'ingestion:' || repeat('1', 64);
  r_class text := 'ingestion:' || repeat('2', 64);
  r_creator text := 'ingestion:' || repeat('3', 64);
  r_trusted text := 'ingestion:' || repeat('4', 64);
  r_foreign_space text := 'ingestion:' || repeat('5', 64);
  r_unknown_space text := 'ingestion:' || repeat('6', 64);
  r_refused text := 'ingestion:' || repeat('7', 64);
  attempt record;
  affected bigint;
  states text[];
BEGIN
  -- Another world of tenant-a (its system principal is installed with it), and the decisions the
  -- refused requests cite. Decisions are recorded outside any subtransaction, as the store does.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');
  INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id)
  VALUES ('tenant-a', 'world-x', 'timeline-x', 'partition-x', 'space-x');
  PERFORM pg_temp.ingestion_decide('cmd-request');
  PERFORM pg_temp.ingestion_decide('cmd-xworld', 'world-x', 'timeline-x');
  PERFORM pg_temp.ingestion_decide('cmd-denied', outcome => 'deny');
  PERFORM pg_temp.act_as('tenant-b', 'principal-b', ceiling);
  PERFORM pg_temp.ingestion_decide('cmd-request-b', 'world-b', 'timeline-b');

  -- (a) No live ingest membership of the row's scope, or another tenant: refused.
  -- (b) The grant without an allowing decision recorded by this transaction: refused.
  FOR attempt IN SELECT * FROM (VALUES
    ('another tenant''s row', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-request-b', tenant => 'tenant-b', world => 'world-b',
       timeline => 'timeline-b', part_id => 'partition-b', space => 'space-b')),
    ('a member of tenant-b without the grant', 'tenant-b', 'principal-b',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-request-b', principal => 'principal-b',
       tenant => 'tenant-b', world => 'world-b', timeline => 'timeline-b', part_id => 'partition-b',
       space => 'space-b')),
    ('another world, no membership', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-xworld', world => 'world-x', timeline => 'timeline-x',
       part_id => 'partition-x', space => 'space-x')),
    ('another space, no membership', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-request', space => 'space-unknown')),
    ('another timeline, no membership', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-request', timeline => 'timeline-x')),
    ('a principal of another tenant', 'tenant-a', 'principal-b',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-request', principal => 'principal-b')),
    ('another principal''s row', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-request', principal => 'principal-b')),
    ('the world''s system principal', 'tenant-a', 'system:world:world-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-request', principal => 'system:world:world-a')),
    ('born past requested', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-request', state => 'policy_validated')),
    ('a decision of an earlier transaction', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'command-a')),
    ('a decision of another world', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-xworld')),
    ('a denied decision', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-denied')),
    ('an unknown decision', 'tenant-a', 'principal-a',
     pg_temp.ingestion_request_sql(r_refused, 'cmd-unrun'))
  ) AS t (label, tenant, principal, statement) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, ceiling);
    PERFORM pg_temp.ingestion_refused(attempt.label, attempt.statement);
  END LOOP;

  -- The requester records its requests, each with its own decision and `requested` event.
  FOR attempt IN SELECT * FROM (VALUES
    (r_ok, 'conversation', 'unverified-artifact', ARRAY['space-a']),
    (r_class, 'operator_evidence', 'unverified-artifact', ARRAY['space-a']),
    (r_creator, 'conversation', 'creator-reference', ARRAY['space-a']),
    (r_trusted, 'conversation', 'trusted-external-observation', ARRAY['space-a']),
    (r_foreign_space, 'conversation', 'participant-testimony', ARRAY['space-a', 'space-b']),
    (r_unknown_space, 'conversation', 'actor-directed-message', ARRAY['space-a', 'space-unknown'])
  ) AS t (request, privacy, mode, targets) LOOP
    PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
    PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || attempt.request || ':requested');
    EXECUTE pg_temp.ingestion_request_sql(attempt.request,
      'trusted:ingestion:' || attempt.request || ':requested', attempt.privacy, attempt.mode,
      attempt.targets);
    -- (g) Only the requester records `requested`, citing its own decision, once its row holds it.
    PERFORM pg_temp.ingestion_refused('requested event naming another principal',
      pg_temp.ingestion_event_sql(attempt.request, 1, NULL, 'requested',
        'trusted:ingestion:' || attempt.request || ':requested', system_a, attempt.privacy));
    PERFORM pg_temp.ingestion_refused('requested event citing an earlier decision',
      pg_temp.ingestion_event_sql(attempt.request, 1, NULL, 'requested', 'command-a', 'principal-a',
        attempt.privacy));
    PERFORM pg_temp.ingestion_refused('event ahead of its request',
      pg_temp.ingestion_event_sql(attempt.request, 2, 'requested', 'policy_validated',
        'trusted:ingestion:' || attempt.request || ':requested', 'principal-a', attempt.privacy));
    PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
    PERFORM pg_temp.ingestion_refused('requested event by the world''s system principal',
      pg_temp.ingestion_event_sql(attempt.request, 1, NULL, 'requested',
        'trusted:ingestion:' || attempt.request || ':requested', system_a, attempt.privacy));
    PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
    EXECUTE pg_temp.ingestion_event_sql(attempt.request, 1, NULL, 'requested',
      'trusted:ingestion:' || attempt.request || ':requested', 'principal-a', attempt.privacy);
  END LOOP;

  -- Decisions for the moves below, recorded by this transaction.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  PERFORM pg_temp.ingestion_decide('cmd-requester-move');
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-x', ceiling);
  PERFORM pg_temp.ingestion_decide('cmd-xworld-move', 'world-x', 'timeline-x');
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  FOR attempt IN SELECT request FROM (VALUES (r_ok), (r_class), (r_creator), (r_trusted),
      (r_foreign_space), (r_unknown_space)) AS t (request) LOOP
    PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || attempt.request || ':policy_validated');
  END LOOP;
  PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || r_ok || ':artifact_stored');
  PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || r_ok || ':extracted');
  PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || r_ok || ':chunked');
  PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || r_ok || ':indexed');
  PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || r_ok || ':coverage_verified');
  PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || r_ok || ':available');
  PERFORM pg_temp.ingestion_decide('trusted:ingestion:' || r_class || ':rejected');

  -- (c) The requester and another world's system principal reach no request, and the requester
  -- cannot ask the policy; the world's own system principal is refused without an allowing decision
  -- of its world recorded by this transaction, and cannot rewrite what was requested.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  PERFORM pg_temp.ingestion_refused('requester transition',
    pg_temp.ingestion_move_sql(r_ok, 'policy_validated', 'cmd-requester-move'), 'no_rows');
  PERFORM pg_temp.ingestion_refused('requester reads the policy',
    format('SELECT clockgrove.ingestion_policy_refusal(%L, %L)', 'tenant-a', r_ok));
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-x', ceiling);
  PERFORM pg_temp.ingestion_refused('another world''s system principal',
    pg_temp.ingestion_move_sql(r_ok, 'policy_validated', 'cmd-xworld-move'), 'no_rows');
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  PERFORM pg_temp.ingestion_refused('transition citing an earlier transaction''s decision',
    pg_temp.ingestion_move_sql(r_ok, 'policy_validated', 'command-a'));
  PERFORM pg_temp.ingestion_refused('transition citing another world''s decision',
    pg_temp.ingestion_move_sql(r_ok, 'policy_validated', 'cmd-xworld'));
  PERFORM pg_temp.ingestion_refused('transition citing a denied decision',
    pg_temp.ingestion_move_sql(r_ok, 'policy_validated', 'cmd-denied'));
  PERFORM pg_temp.ingestion_refused('requester rewritten',
    pg_temp.ingestion_move_sql(r_ok, 'policy_validated',
      'trusted:ingestion:' || r_ok || ':policy_validated', ', principal_id = ''principal-b'''), 'CG006');
  PERFORM pg_temp.ingestion_refused('target spaces rewritten',
    pg_temp.ingestion_move_sql(r_foreign_space, 'policy_validated',
      'trusted:ingestion:' || r_foreign_space || ':policy_validated',
      ', target_space_ids = ARRAY[''space-a'']'), 'CG006');
  -- (e) Illegal edge: requested -> available.
  PERFORM pg_temp.ingestion_refused('requested -> available',
    pg_temp.ingestion_move_sql(r_ok, 'available', 'trusted:ingestion:' || r_ok || ':available',
      ', staged_source = NULL, artifact_id = ''artifact-a-conversation'''), 'CG006');

  -- (d) Validation beyond the requester's grants is refused, whatever the writer claims.
  FOR attempt IN SELECT * FROM (VALUES
    (r_ok, NULL),
    (r_class, 'privacy_class_not_granted'),
    (r_creator, 'authority_mode_not_granted'),
    (r_trusted, 'authority_mode_not_granted'),
    (r_foreign_space, 'target_scope_not_readable'),
    (r_unknown_space, 'target_scope_not_readable')
  ) AS t (request, reason) LOOP
    IF clockgrove.ingestion_policy_refusal('tenant-a', attempt.request) IS DISTINCT FROM attempt.reason THEN
      RAISE EXCEPTION 'ingestion policy of % answered %, expected %', attempt.request,
        clockgrove.ingestion_policy_refusal('tenant-a', attempt.request), attempt.reason;
    END IF;
    IF attempt.reason IS NOT NULL THEN
      PERFORM pg_temp.ingestion_refused('validated despite ' || attempt.reason,
        pg_temp.ingestion_move_sql(attempt.request, 'policy_validated',
          'trusted:ingestion:' || attempt.request || ':policy_validated'));
    END IF;
  END LOOP;

  -- (h) Only a committed membership counts, as for every reader of world_memberships: one whose
  -- committed_at is still ahead (seed.sql's principal-later) admits no request.
  PERFORM pg_temp.act_as('tenant-a', 'principal-later', ceiling);
  PERFORM pg_temp.ingestion_refused('an ingest membership not yet committed',
    pg_temp.ingestion_request_sql(r_refused, 'cmd-request', principal => 'principal-later'));
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);

  -- A refused request is rejected with its reason by the world's system principal.
  EXECUTE pg_temp.ingestion_move_sql(r_class, 'rejected', 'trusted:ingestion:' || r_class || ':rejected',
    ', staged_source = NULL, rejection_reason = ''privacy_class_not_granted''');
  EXECUTE pg_temp.ingestion_event_sql(r_class, 2, 'requested', 'rejected',
    'trusted:ingestion:' || r_class || ':rejected', system_a, 'operator_evidence', NULL,
    'privacy_class_not_granted');

  -- The forward path: requested -> policy_validated -> artifact_stored -> extracted -> chunked ->
  -- indexed -> coverage_verified -> available, each move with its event. The conversation artifact recorded above
  -- stands for the stored source; it has no extractable text, so no chunk is needed to cover it.
  FOR attempt IN SELECT * FROM (VALUES
    (2, 'requested', 'policy_validated', ''),
    (3, 'policy_validated', 'artifact_stored', ', staged_source = NULL, artifact_id = ''artifact-a-conversation'''),
    (4, 'artifact_stored', 'extracted', ', extractor = ''clockgrove-utf8'', extractor_version = ''1'', extractable_characters = 0'),
    (5, 'extracted', 'chunked', ''),
    (6, 'chunked', 'indexed', ''),
    (7, 'indexed', 'coverage_verified', ''),
    (8, 'coverage_verified', 'available', '')
  ) AS t (seq, from_state, to_state, extra) LOOP
    EXECUTE pg_temp.ingestion_move_sql(r_ok, attempt.to_state,
      'trusted:ingestion:' || r_ok || ':' || attempt.to_state, attempt.extra);
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected <> 1 THEN
      RAISE EXCEPTION 'the world''s system principal did not move % to %', r_ok, attempt.to_state;
    END IF;
    -- An event from a state the request was not in is refused.
    PERFORM pg_temp.ingestion_refused('event from the wrong state into ' || attempt.to_state,
      pg_temp.ingestion_event_sql(r_ok, attempt.seq, 'available', attempt.to_state,
        'trusted:ingestion:' || r_ok || ':' || attempt.to_state, system_a));
    EXECUTE pg_temp.ingestion_event_sql(r_ok, attempt.seq, attempt.from_state, attempt.to_state,
      'trusted:ingestion:' || r_ok || ':' || attempt.to_state, system_a);
  END LOOP;
  -- (e) Illegal edge: available -> requested.
  PERFORM pg_temp.ingestion_refused('available -> requested',
    pg_temp.ingestion_move_sql(r_ok, 'requested', 'trusted:ingestion:' || r_ok || ':available'), 'CG006');
  SELECT array_agg(to_state ORDER BY sequence) INTO states FROM clockgrove.ingestion_events
   WHERE request_id = r_ok;
  IF states IS DISTINCT FROM ARRAY['requested', 'policy_validated', 'artifact_stored', 'extracted',
                                   'chunked', 'indexed', 'coverage_verified', 'available']
     OR (SELECT state FROM clockgrove.ingestion_requests WHERE request_id = r_ok) <> 'available' THEN
    RAISE EXCEPTION 'ingestion forward path recorded %', states;
  END IF;

  -- (f) Events are never changed or removed, and requests never removed.
  FOR attempt IN SELECT * FROM (VALUES
    ('event update', 'UPDATE clockgrove.ingestion_events SET reason = NULL'),
    ('event delete', 'DELETE FROM clockgrove.ingestion_events'),
    ('event truncate', 'TRUNCATE clockgrove.ingestion_events'),
    ('request delete', 'DELETE FROM clockgrove.ingestion_requests'),
    ('request truncate', 'TRUNCATE clockgrove.ingestion_requests')
  ) AS t (label, statement) LOOP
    PERFORM pg_temp.ingestion_refused(attempt.label, attempt.statement);
  END LOOP;

  -- (f) Reads: the requester and the world's system principal, under a ceiling holding the class;
  -- nothing for another tenant, another principal or another world's system principal.
  FOR attempt IN SELECT * FROM (VALUES
    ('tenant-a', 'principal-a', ceiling, 6, 14),
    ('tenant-a', system_a, ceiling, 6, 14),
    ('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["conversation"]}', 5, 12),
    ('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["private_cognition"]}', 0, 0),
    ('tenant-a', 'system:world:world-x', ceiling, 0, 0),
    ('tenant-a', 'principal-b', ceiling, 0, 0),
    ('tenant-b', 'principal-b', ceiling, 0, 0),
    ('tenant-b', 'system:world:world-b', ceiling, 0, 0)
  ) AS t (tenant, principal, session_ceiling, requests, events) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, attempt.session_ceiling);
    IF (SELECT count(*) FROM clockgrove.ingestion_requests) <> attempt.requests
       OR (SELECT count(*) FROM clockgrove.ingestion_events) <> attempt.events THEN
      RAISE EXCEPTION 'ingestion reads as %/% saw % requests and % events', attempt.tenant,
        attempt.principal, (SELECT count(*) FROM clockgrove.ingestion_requests),
        (SELECT count(*) FROM clockgrove.ingestion_events);
    END IF;
  END LOOP;
END;
$$;
ROLLBACK;

-- Ingestion chunks and coverage (#545). Chunks are written only by the world's system principal, only
-- for its request in `extracted`, citing the request's artifact, source hash and recorded extractor;
-- each chunk's range and hash agree with its content. They are read only by that principal, never
-- changed, and removed only once the request has failed or ended. `coverage_verified` needs the
-- chunks to cover 0.95 of the extractable characters; `failed` for coverage needs them not to.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["conversation"]}');
INSERT INTO clockgrove.artifact_data_keys (tenant_id, world_id, privacy_class, key_version, kek_id,
  wrapped_key)
VALUES ('tenant-a', 'world-a', 'conversation', 1, 'kek-test', decode(repeat('a3', 61), 'hex'));
INSERT INTO clockgrove.artifact_references (tenant_id, world_id, timeline_id, partition_id, space_id,
  artifact_id, content_hash, media_type, storage_key, byte_length, privacy_class, retention_class,
  encryption, data_key_version)
VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'ingestion-source:chunks',
  'sha256:' || repeat('c', 64), 'text/plain',
  'durable/' || encode(convert_to('tenant-a', 'UTF8'), 'hex') || '/sha256/' || repeat('c', 64), 64,
  'conversation', 'durable', 'aes-256-gcm-v1', 1);
DO $$
DECLARE
  ceiling text := '{"version":1,"allowedCategories":["conversation"]}';
  system_a text := 'system:world:world-a';
  r_text text := 'ingestion:' || repeat('8', 64);
  r_short text := 'ingestion:' || repeat('9', 64);
  r_waiting text := 'ingestion:' || repeat('0', 64);
  -- One chunk 'alpha beta gamma' (16 bytes, 14 non-whitespace characters) of a tenant-a request:
  -- world, request, artifact, extractor, page, byte_end, content hash, principal.
  chunk_sql text := $q$INSERT INTO clockgrove.ingestion_chunks (tenant_id, world_id, timeline_id,
      request_id, ordinal, artifact_id, source_sha256, extractor, extractor_version, page, byte_start,
      byte_end, content, content_sha256, characters, privacy_class, principal_id, authority_mode)
    VALUES ('tenant-a', %L, 'timeline-a', %L, 0, %L, encode(sha256(convert_to('source', 'UTF8')), 'hex'),
      %L, '1', %s, 0, %s, 'alpha beta gamma', %L, 14, 'conversation', %L, 'unverified-artifact')$q$;
  good text := encode(sha256(convert_to('alpha beta gamma', 'UTF8')), 'hex');
  index_sql text := $q$INSERT INTO clockgrove.cognitive_search (tenant_id, world_id, timeline_id,
    event_id, source_kind, source_id, chunk_ordinal, revision, epistemic, content, byte_length,
    source_hash, privacy_class, principal_id, target_space_ids)
    VALUES ('tenant-a', 'world-a', 'timeline-a', %L || ':0:' || %L || ':1', 'source', %1$L, 0, 1,
      'unverified-artifact', 'alpha beta gamma', 16, %2$L, 'conversation', %L, %L::text[])$q$;
  request text;
  step record;
  attempt record;
  affected bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  PERFORM pg_temp.ingestion_decide('cmd-request');
  FOREACH request IN ARRAY ARRAY[r_text, r_short, r_waiting] LOOP
    IF request=r_waiting THEN
      EXECUTE replace(replace(pg_temp.ingestion_request_sql(request,'cmd-request',targets=>ARRAY[]::text[]),
        'target_space_ids, retention','target_space_ids, target_world, retention'),
        '::text[], ''durable''','::text[], true, ''durable''');
    ELSE
      EXECUTE pg_temp.ingestion_request_sql(request, 'cmd-request');
    END IF;
  END LOOP;
  -- r_text and r_short reach `extracted`: 14 and 100 extractable characters. r_waiting stays requested.
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  FOR step IN SELECT * FROM (VALUES
    ('policy_validated', ''),
    ('artifact_stored', ', staged_source = NULL, artifact_id = ''ingestion-source:chunks'''),
    ('extracted', ', extractor = ''clockgrove-utf8'', extractor_version = ''1'', extractable_characters = ')
  ) AS t (to_state, extra) LOOP
    PERFORM pg_temp.ingestion_decide('cmd-chunks-' || step.to_state);
    EXECUTE pg_temp.ingestion_move_sql(r_text, step.to_state, 'cmd-chunks-' || step.to_state,
      step.extra || CASE step.to_state WHEN 'extracted' THEN '14' ELSE '' END);
    EXECUTE pg_temp.ingestion_move_sql(r_short, step.to_state, 'cmd-chunks-' || step.to_state,
      step.extra || CASE step.to_state WHEN 'extracted' THEN '100' ELSE '' END);
  END LOOP;
  -- Extraction is recorded once, by the move into `extracted`.
  PERFORM pg_temp.ingestion_decide('cmd-chunks-chunked');
  PERFORM pg_temp.ingestion_refused('extraction rewritten',
    pg_temp.ingestion_move_sql(r_text, 'chunked', 'cmd-chunks-chunked', ', extractable_characters = 1'),
    'CG006');

  -- Writers: refused for anyone but the world's system principal, and for a chunk that does not cite
  -- its request's artifact, extractor and kind, or whose request is not `extracted`.
  FOR attempt IN SELECT * FROM (VALUES
    ('the requester', 'tenant-a', 'principal-a', r_text, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL', 'principal-a'),
    ('the system principal naming the requester', 'tenant-a', system_a, r_text, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL', 'principal-a'),
    ('another world''s system principal', 'tenant-a', 'system:world:world-x', r_text, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL', 'system:world:world-x'),
    ('another tenant''s system principal', 'tenant-b', 'system:world:world-b', r_text, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL', 'system:world:world-b'),
    ('another artifact', 'tenant-a', system_a, r_text, 'artifact-a-public', 'clockgrove-utf8', 'NULL', system_a),
    ('another extractor', 'tenant-a', system_a, r_text, 'ingestion-source:chunks', 'unpdf', 'NULL', system_a),
    ('a page of a text source', 'tenant-a', system_a, r_text, 'ingestion-source:chunks', 'clockgrove-utf8', '1', system_a),
    ('a request not yet extracted', 'tenant-a', system_a, r_waiting, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL', system_a)
  ) AS t (label, tenant, principal, request, artifact, extractor, page, named) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, ceiling);
    PERFORM pg_temp.ingestion_refused('chunk written by or for ' || attempt.label,
      format(chunk_sql, 'world-a', attempt.request, attempt.artifact, attempt.extractor,
        attempt.page, 16, good, attempt.named));
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  PERFORM pg_temp.ingestion_refused('a chunk whose hash is not its content''s',
    format(chunk_sql, 'world-a', r_text, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL', 16,
      repeat('0', 64), system_a), '23514');
  PERFORM pg_temp.ingestion_refused('a chunk whose range is not its content''s length',
    format(chunk_sql, 'world-a', r_text, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL', 17,
      good, system_a), '23514');
  FOREACH request IN ARRAY ARRAY[r_text, r_short] LOOP
    EXECUTE format(chunk_sql, 'world-a', request, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL',
      16, good, system_a);
    EXECUTE pg_temp.ingestion_move_sql(request, 'chunked', 'cmd-chunks-chunked');
  END LOOP;
  PERFORM pg_temp.ingestion_refused('a chunk added once chunked',
    replace(format(chunk_sql, 'world-a', r_text, 'ingestion-source:chunks', 'clockgrove-utf8', 'NULL',
      16, good, system_a), ', 0, ''ingestion-source', ', 1, ''ingestion-source'));
  PERFORM pg_temp.ingestion_refused('a chunk changed', 'UPDATE clockgrove.ingestion_chunks SET characters = 0');

  -- The index accepts exactly the immutable chunk under its recorded scope and system identity.
  PERFORM pg_temp.ingestion_decide('cmd-chunks-indexed');
  PERFORM pg_temp.ingestion_refused('indexed with a missing chunk reference',
    pg_temp.ingestion_move_sql(r_text, 'indexed', 'cmd-chunks-indexed'));
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  PERFORM pg_temp.ingestion_refused('an index row written by the requester',
    format(index_sql, r_text, good, 'principal-a', '{space-a}'));
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  PERFORM pg_temp.ingestion_refused('an index row with widened target scope',
    format(index_sql, r_text, good, system_a, '{space-a,space-other}'));
  FOREACH request IN ARRAY ARRAY[r_text, r_short] LOOP
    EXECUTE format(index_sql, request, good, system_a, '{space-a}');
    EXECUTE pg_temp.ingestion_move_sql(request, 'indexed', 'cmd-chunks-indexed');
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  IF EXISTS (SELECT 1 FROM clockgrove.cognitive_search WHERE source_id = r_text) THEN
    RAISE EXCEPTION 'an indexed source became readable before coverage and publish';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);

  -- Coverage: 14 of 14 characters is verified and never failed for coverage; 14 of 100 the reverse.
  PERFORM pg_temp.ingestion_decide('cmd-chunks-coverage_verified');
  PERFORM pg_temp.ingestion_decide('cmd-chunks-failed');
  PERFORM pg_temp.ingestion_refused('coverage verified below the floor',
    pg_temp.ingestion_move_sql(r_short, 'coverage_verified', 'cmd-chunks-coverage_verified'));
  PERFORM pg_temp.ingestion_refused('failed for coverage at the floor',
    pg_temp.ingestion_move_sql(r_text, 'failed', 'cmd-chunks-failed',
      ', failed_step = ''coverage'', failure_reason = ''coverage'''));
  EXECUTE pg_temp.ingestion_move_sql(r_text, 'coverage_verified', 'cmd-chunks-coverage_verified');
  EXECUTE pg_temp.ingestion_move_sql(r_short, 'failed', 'cmd-chunks-failed',
    ', failed_step = ''coverage'', failure_reason = ''coverage''');
  PERFORM pg_temp.ingestion_decide('cmd-chunks-available');
  PERFORM pg_temp.act_as('tenant-a','principal-a',ceiling);
  INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
    VALUES ('tenant-a','session-cache-source','principal-a','persona-a');
  INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
    VALUES ('tenant-a','session-cache-source','world-a','timeline-a','partition-a','space-a','actor-x','cognitive');
  IF clockgrove.turn_retrieval_candidates('tenant-a','session-cache-source','space','beta') <> '[]'::jsonb
    OR clockgrove.turn_retrieval_candidates('tenant-a','session-cache-source','world','beta') <> '[]'::jsonb THEN
    RAISE EXCEPTION 'unpublished sources entered the cache';
  END IF;
  PERFORM pg_temp.act_as('tenant-a',system_a,ceiling);
  EXECUTE pg_temp.ingestion_move_sql(r_text, 'available', 'cmd-chunks-available');
  PERFORM pg_temp.act_as('tenant-a','principal-a',ceiling);
  IF clockgrove.turn_retrieval_candidates('tenant-a','session-cache-source','space','beta')->0->>'source_id'
      IS DISTINCT FROM r_text THEN
    RAISE EXCEPTION 'space cache survived publication in the same transaction';
  END IF;
  PERFORM pg_temp.act_as('tenant-a',system_a,ceiling);


  -- Listing and ranking are available only inside the target membership and both privacy ceilings.
  FOR attempt IN SELECT * FROM (VALUES
    ('tenant-a', 'principal-a', ceiling, 'world-a', 'timeline-a', 'space-a', 1, 1),
    ('tenant-a', 'principal-a', ceiling, 'world-a', 'timeline-a', 'space-other', 1, 0),
    ('tenant-a', 'principal-a', ceiling, 'world-other', 'timeline-a', 'space-a', 1, 0),
    ('tenant-a', 'principal-a', ceiling, 'world-a', 'timeline-other', 'space-a', 1, 0),
    ('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}', 'world-a', 'timeline-a', 'space-a', 0, 0),
    ('tenant-a', 'principal-later', ceiling, 'world-a', 'timeline-a', 'space-a', 0, 0),
    ('tenant-a', 'system:world:world-other', ceiling, 'world-a', 'timeline-a', 'space-a', 0, 0),
    ('tenant-b', 'principal-b', ceiling, 'world-a', 'timeline-a', 'space-a', 0, 0)
  ) AS t (tenant, principal, session_ceiling, world_id, timeline_id, space_id, listed, ranked) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, attempt.session_ceiling);
    IF (SELECT count(*) FROM clockgrove.cognitive_search WHERE source_kind = 'source') <> attempt.listed
       OR (SELECT count(*) FROM clockgrove.source_search_candidates('tenant-a', attempt.world_id,
             attempt.timeline_id, attempt.space_id, 'beta') WHERE rank > 0) <> attempt.ranked THEN
      RAISE EXCEPTION 'source search scope failed for %/%/%', attempt.tenant, attempt.principal, attempt.space_id;
    END IF;
  END LOOP;

  -- A turn authorizes its participant and exact session scope before source ranking.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  INSERT INTO clockgrove.conversation_participants (tenant_id, session_id, principal_id, persona_id)
    VALUES ('tenant-a', 'session-source', 'principal-a', 'persona-a');
  INSERT INTO clockgrove.conversation_sessions (tenant_id, session_id, world_id, timeline_id,
    partition_id, space_id, actor_id, voice_mode)
    VALUES ('tenant-a', 'session-source', 'world-a', 'timeline-a', 'partition-a', 'space-a',
      'actor-x', 'cognitive');
  FOR attempt IN SELECT * FROM (VALUES
    ('tenant-a', 'principal-a', ceiling, 'session-source', 1),
    ('tenant-a', 'principal-a', ceiling, 'session-m1', 0),
    ('tenant-a', 'principal-a2', ceiling, 'session-source', 0),
    ('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}', 'session-source', 0),
    ('tenant-b', 'principal-b', ceiling, 'session-source', 0),
    ('tenant-a', 'principal-a', ceiling, 'session-does-not-exist', 0)
  ) AS t (tenant, principal, session_ceiling, session, expected) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, attempt.session_ceiling);
    IF (SELECT count(*) FROM clockgrove.turn_source_candidates('tenant-a', attempt.session, 'beta'))
       <> attempt.expected THEN
      RAISE EXCEPTION 'turn source scope leaked for %/%/%', attempt.tenant, attempt.principal, attempt.session;
    END IF;
    IF jsonb_array_length(clockgrove.turn_retrieval_candidates(
      'tenant-a',attempt.session,'space','beta')) <> attempt.expected THEN
      RAISE EXCEPTION 'source cache crossed session, tenant, principal or privacy authorization';
    END IF;
    IF attempt.expected = 1 AND (SELECT array_agg(scope || ':' || source_id)
      FROM clockgrove.turn_source_candidates('tenant-a', attempt.session, 'beta'))
      IS DISTINCT FROM ARRAY['space:' || r_text] THEN
      RAISE EXCEPTION 'turn source returned the wrong scoped candidate';
    END IF;
  END LOOP;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  FOR attempt IN SELECT * FROM (VALUES
    ('relationship', ARRAY['relationship']::text[]),
    ('neighbourhood', ARRAY['neighbourhood']::text[]),
    ('world', ARRAY['world']::text[]),
    ('session-private', ARRAY['session']::text[]),
    ('actor-private', ARRAY['actor']::text[]),
    ('no scopes', ARRAY[]::text[])
  ) AS t (label, scopes) LOOP
    IF EXISTS (SELECT 1 FROM clockgrove.turn_source_candidates(
      'tenant-a', 'session-source', 'beta', attempt.scopes)) THEN
      RAISE EXCEPTION 'an empty or narrowed % scope leaked a source', attempt.label;
    END IF;
  END LOOP;
  IF (SELECT array_agg(scope || ':' || source_id) FROM clockgrove.turn_source_candidates(
      'tenant-a', 'session-source', 'beta', ARRAY['space','world','relationship','neighbourhood']))
     IS DISTINCT FROM ARRAY['space:' || r_text] THEN
    RAISE EXCEPTION 'a broadened policy escaped its authorized source scope';
  END IF;
  PERFORM pg_temp.act_as('tenant-b', 'principal-b', ceiling);
  IF EXISTS (SELECT 1 FROM clockgrove.turn_source_candidates('tenant-a', 'session-source',
      'beta', ARRAY['space','world','relationship','neighbourhood','actor','session'])) THEN
    RAISE EXCEPTION 'a broadened policy crossed the tenant grant';
  END IF;

  -- Reads: the world's system principal under a ceiling holding the class, nobody else.
  FOR attempt IN SELECT * FROM (VALUES
    ('tenant-a', system_a, ceiling, 2),
    ('tenant-a', system_a, '{"version":1,"allowedCategories":["public_scene"]}', 0),
    ('tenant-a', 'principal-a', ceiling, 0),
    ('tenant-a', 'system:world:world-x', ceiling, 0),
    ('tenant-b', 'system:world:world-b', ceiling, 0)
  ) AS t (tenant, principal, session_ceiling, chunks) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, attempt.session_ceiling);
    IF (SELECT count(*) FROM clockgrove.ingestion_chunks) <> attempt.chunks THEN
      RAISE EXCEPTION 'ingestion chunks read as %/% saw %', attempt.tenant, attempt.principal,
        (SELECT count(*) FROM clockgrove.ingestion_chunks);
    END IF;
  END LOOP;

  -- Removal: none of a live request's chunks, nor by another principal; a failed request's, yes.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  PERFORM pg_temp.ingestion_refused('the requester removes chunks',
    'DELETE FROM clockgrove.ingestion_chunks', 'no_rows');
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  PERFORM pg_temp.ingestion_refused('a live request''s chunks removed',
    format('DELETE FROM clockgrove.ingestion_chunks WHERE request_id = %L', r_text), 'no_rows');
  DELETE FROM clockgrove.ingestion_chunks WHERE request_id = r_short;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 OR (SELECT count(*) FROM clockgrove.ingestion_chunks) <> 1
     OR EXISTS (SELECT 1 FROM clockgrove.cognitive_search WHERE source_id = r_short) THEN
    RAISE EXCEPTION 'the failed request''s chunk was not removed alone';
  END IF;
  -- A world-targeted publication invalidates an already cached empty world result.
  PERFORM pg_temp.act_as('tenant-a','principal-a',ceiling);
  IF clockgrove.turn_retrieval_candidates('tenant-a','session-cache-source','world','beta') <> '[]'::jsonb THEN
    RAISE EXCEPTION 'world cache was not initially empty';
  END IF;
  PERFORM pg_temp.act_as('tenant-a',system_a,ceiling);
  EXECUTE pg_temp.ingestion_move_sql(r_waiting,'policy_validated','cmd-chunks-policy_validated');
  EXECUTE pg_temp.ingestion_move_sql(r_waiting,'artifact_stored','cmd-chunks-artifact_stored',
    ', staged_source=NULL, artifact_id=''ingestion-source:chunks''');
  EXECUTE pg_temp.ingestion_move_sql(r_waiting,'extracted','cmd-chunks-extracted',
    ', extractor=''clockgrove-utf8'', extractor_version=''1'', extractable_characters=14');
  EXECUTE format(chunk_sql,'world-a',r_waiting,'ingestion-source:chunks','clockgrove-utf8','NULL',16,good,system_a);
  EXECUTE pg_temp.ingestion_move_sql(r_waiting,'chunked','cmd-chunks-chunked');
  EXECUTE replace(replace(format(index_sql,r_waiting,good,system_a,'{}'),
    'principal_id, target_space_ids)','principal_id, target_space_ids, target_world)'),
    '::text[])','::text[],true)');
  EXECUTE pg_temp.ingestion_move_sql(r_waiting,'indexed','cmd-chunks-indexed');
  EXECUTE pg_temp.ingestion_move_sql(r_waiting,'coverage_verified','cmd-chunks-coverage_verified');
  EXECUTE pg_temp.ingestion_move_sql(r_waiting,'available','cmd-chunks-available');
  PERFORM pg_temp.act_as('tenant-a','principal-a',ceiling);
  IF clockgrove.turn_retrieval_candidates('tenant-a','session-cache-source','world','beta')->0->>'source_id'
    IS DISTINCT FROM r_waiting THEN
    RAISE EXCEPTION 'world cache survived publication in the same transaction';
  END IF;

END;
$$;
ROLLBACK;

-- The event table's own CHECKs, apart from its writer policy: a `rejected` event needs a typed
-- reason, and a reason other than `coverage` belongs to no other state.
BEGIN;
CREATE TEMP TABLE ingestion_event_checks (LIKE clockgrove.ingestion_events INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
  ON COMMIT DROP;
DO $$
DECLARE
  event_sql text := $q$INSERT INTO pg_temp.ingestion_event_checks (tenant_id, world_id, timeline_id,
      request_id, event_id, sequence, from_state, to_state, principal_id, command_id,
      authority_decision_id, step, reason, privacy_class)
    VALUES ('tenant-a', 'world-a', 'timeline-a', 'r', 'r:%s', 2, 'requested', %L, 'p', 'c', 'a', %L, %L,
      'conversation')$q$;
BEGIN
  PERFORM pg_temp.ingestion_refused('a rejected event without a reason',
    format(event_sql, 'rejected', 'rejected', NULL, NULL), '23514');
  PERFORM pg_temp.ingestion_refused('a rejected event with an untyped reason',
    format(event_sql, 'rejected', 'rejected', NULL, 'other'), '23514');
  PERFORM pg_temp.ingestion_refused('a failed event with a reason other than coverage',
    format(event_sql, 'failed', 'failed', 'store', 'ingest_grant_not_held'), '23514');
  EXECUTE format(event_sql, 'rejected', 'rejected', NULL, 'ingest_grant_not_held');
  EXECUTE format(event_sql, 'failed', 'failed', 'coverage', 'coverage');
END;
$$;
ROLLBACK;

-- The cap of 1,000 sources per world (issue decision), counted from each request's insert: with
-- 1,000 requests of world-a open or live, the 1,001st insert is refused `CG030`, so requests waiting
-- for their Workflow (each staging its bytes) cannot pile up past the limit. Only open and live
-- requests count: one ending `failed` frees a place.
BEGIN;
DO $$
DECLARE
  ceiling text := '{"version":1,"allowedCategories":["conversation"]}';
  system_a text := 'system:world:world-a';
  last text := 'ingestion:' || repeat('f', 64);
  affected bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  PERFORM pg_temp.ingestion_decide('cmd-bulk');
  INSERT INTO clockgrove.ingestion_requests (tenant_id, world_id, timeline_id, space_id,
    partition_id, request_id, principal_id, source_sha256, media_type, byte_length, privacy_class,
    authority_mode, target_space_ids, retention, refresh, client_request_key, request_hash, state,
    staged_source, command_id, authority_decision_id)
  SELECT 'tenant-a', 'world-a', 'timeline-a', 'space-a', 'partition-a',
    'ingestion:' || lpad(to_hex(n), 64, '0'), 'principal-a',
    encode(sha256(convert_to('source', 'UTF8')), 'hex'), 'text/plain', 6, 'conversation',
    'unverified-artifact', ARRAY['space-a'], 'durable', 'none', 'key-' || n, repeat('e', 64),
    'requested', convert_to('source', 'UTF8'), 'cmd-bulk', 'authority:cmd-bulk'
    FROM generate_series(1, 1000) AS n;
  PERFORM pg_temp.ingestion_refused('the 1,001st request inserted while 1,000 wait',
    pg_temp.ingestion_request_sql(last, 'cmd-bulk'), 'CG030');

  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  PERFORM pg_temp.ingestion_decide('cmd-bulk-move');
  UPDATE clockgrove.ingestion_requests
     SET state = 'policy_validated', command_id = 'cmd-bulk-move',
         authority_decision_id = 'authority:cmd-bulk-move'
   WHERE tenant_id = 'tenant-a' AND state = 'requested';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1000 THEN
    RAISE EXCEPTION 'ingestion cap setup validated % requests, expected 1000', affected;
  END IF;

  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  PERFORM pg_temp.ingestion_refused('the 1,001st request inserted beside 1,000 live sources',
    pg_temp.ingestion_request_sql(last, 'cmd-bulk'), 'CG030');

  -- A live request that fails leaves the world at 999: the last one is now recorded.
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  EXECUTE pg_temp.ingestion_move_sql('ingestion:' || lpad(to_hex(1), 64, '0'), 'failed',
    'cmd-bulk-move', ', staged_source = NULL, failed_step = ''store''');
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  EXECUTE pg_temp.ingestion_request_sql(last, 'cmd-bulk');
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    RAISE EXCEPTION 'the freed place was not taken';
  END IF;
  -- Issue 270: only the world's ingestion system authority records or reads a source's
  -- terminal provider refusal; its submitter can do neither, nor read the table.
  BEGIN
    PERFORM clockgrove.graph_provider_refusal('tenant-a', last, true);
    RAISE EXCEPTION 'the submitter recorded a provider refusal' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'graph provider refusal refused' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM 1 FROM clockgrove.graph_provider_refusals;
    RAISE EXCEPTION 'the submitter read provider refusals' USING ERRCODE='XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Issue 270: a provider refusing a source's graph extraction opens a `provider_block` case
  -- against the request's submitter; only the world's ingestion system authority opens it, and
  -- its policy version is a bounded identifier.
  BEGIN
    PERFORM clockgrove.open_ingestion_provider_block_case('tenant-a', last, 'graph@1');
    RAISE EXCEPTION 'the submitter opened its own source case' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'moderation case refused' THEN RAISE; END IF;
  END;
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  BEGIN
    PERFORM clockgrove.open_ingestion_provider_block_case('tenant-a', last, 'I will hurt them');
    RAISE EXCEPTION 'a prose policy version opened a source case' USING ERRCODE='XX999';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'moderation case refused' THEN RAISE; END IF;
  END;
  IF clockgrove.open_ingestion_provider_block_case('tenant-a', last, 'graph@1') IS DISTINCT FROM true
     OR clockgrove.open_ingestion_provider_block_case('tenant-a', last, NULL) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'the ingestion system authority opened no source case';
  END IF;
  IF clockgrove.graph_provider_refusal('tenant-a', last, false)
     OR NOT clockgrove.graph_provider_refusal('tenant-a', last, true)
     OR NOT clockgrove.graph_provider_refusal('tenant-a', last, true)
     OR NOT clockgrove.graph_provider_refusal('tenant-a', last, false) THEN
    RAISE EXCEPTION 'the ingestion system authority did not record one provider refusal';
  END IF;
  -- The opener reads no case: the world's operator does (moderation_cases_operator).
  IF (SELECT count(*) FROM clockgrove.moderation_cases) <> 0 THEN
    RAISE EXCEPTION 'the ingestion system authority read a moderation case';
  END IF;
END;
$$;
ROLLBACK;

-- Ingestion end states (0103). Only a request's own requester orders it deleted, while it is
-- available, citing an allowing decision of its world recorded by the same transaction; the order is
-- never changed and is read only by the requester and the world's system principal. Every end is a
-- move of that system principal refused unless it is due, and an `ingestion-source:` artifact is
-- tombstoned, once, only by that principal and only when no live request cites it.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["conversation"]}');
INSERT INTO clockgrove.artifact_data_keys (tenant_id, world_id, privacy_class, key_version, kek_id,
  wrapped_key)
VALUES ('tenant-a', 'world-a', 'conversation', 1, 'kek-test', decode(repeat('a3', 61), 'hex'));
INSERT INTO clockgrove.artifact_references (tenant_id, world_id, timeline_id, partition_id, space_id,
  artifact_id, content_hash, media_type, storage_key, byte_length, privacy_class, retention_class,
  encryption, data_key_version)
VALUES ('tenant-a', 'world-a', 'timeline-a', 'partition-a', 'space-a', 'ingestion-source:a',
  'sha256:' || repeat('d', 64), 'text/plain',
  'durable/' || encode(convert_to('tenant-a', 'UTF8'), 'hex') || '/sha256/' || repeat('d', 64), 64,
  'conversation', 'durable', 'aes-256-gcm-v1', 1);
DO $$
DECLARE
  ceiling text := '{"version":1,"allowedCategories":["public_scene","conversation"]}';
  system_a text := 'system:world:world-a';
  r_del text := 'ingestion:' || repeat('a', 64);
  r_eph text := 'ingestion:' || repeat('b', 64);
  r_open text := 'ingestion:' || repeat('c', 64);
  order_sql text := $q$INSERT INTO clockgrove.ingestion_deletions (tenant_id, world_id, timeline_id,
      request_id, principal_id, privacy_class, command_id, authority_decision_id)
    VALUES (%L, 'world-a', 'timeline-a', %L, %L, 'conversation', %L, 'authority:' || %4$L)$q$;
  attempt record;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES ('tenant-a', 'world-x', 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES ('tenant-a', 'world-x', 'timeline-x');
  INSERT INTO clockgrove.timeline_partitions (tenant_id, world_id, timeline_id, partition_id, space_id)
  VALUES ('tenant-a', 'world-x', 'timeline-x', 'partition-x', 'space-x');
  PERFORM pg_temp.ingestion_decide('cmd-xworld', 'world-x', 'timeline-x');
  PERFORM pg_temp.ingestion_decide('cmd-denied', outcome => 'deny');
  PERFORM pg_temp.ingestion_decide('cmd-request');
  PERFORM pg_temp.ingestion_decide('cmd-delete');
  -- Two requests sharing one artifact: r_del durable, r_eph ephemeral and refreshed by supersession
  -- (the newer of the two under one client key, so nothing supersedes it); r_open stays requested.
  EXECUTE pg_temp.ingestion_request_sql(r_del, 'cmd-request');
  EXECUTE replace(pg_temp.ingestion_request_sql(r_eph, 'cmd-request'), '''durable'', ''none''',
    '''ephemeral'', ''supersede''');
  EXECUTE pg_temp.ingestion_request_sql(r_open, 'cmd-request');
  EXECUTE pg_temp.ingestion_event_sql(r_del, 1, NULL, 'requested', 'cmd-request', 'principal-a');
  EXECUTE pg_temp.ingestion_event_sql(r_eph, 1, NULL, 'requested', 'cmd-request', 'principal-a');
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-x', ceiling);
  PERFORM pg_temp.ingestion_decide('cmd-xworld-end', 'world-x', 'timeline-x');
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  FOR attempt IN SELECT * FROM (VALUES
    (2, 'requested', 'policy_validated', ''),
    (3, 'policy_validated', 'artifact_stored', ', staged_source = NULL, artifact_id = ''ingestion-source:a'''),
    (4, 'artifact_stored', 'extracted', ', extractor = ''clockgrove-utf8'', extractor_version = ''1'', extractable_characters = 0'),
    (5, 'extracted', 'chunked', ''),
    (6, 'chunked', 'indexed', ''),
    (7, 'indexed', 'coverage_verified', ''),
    (8, 'coverage_verified', 'available', ''),
    (9, 'available', 'deleted', ''), (10, 'available', 'retired', ''), (11, 'available', 'superseded', '')
  ) AS t (seq, from_state, to_state, extra) LOOP
    PERFORM pg_temp.ingestion_decide('cmd-' || attempt.to_state);
    CONTINUE WHEN attempt.seq > 8;
    EXECUTE pg_temp.ingestion_move_sql(r_del, attempt.to_state, 'cmd-' || attempt.to_state, attempt.extra);
    EXECUTE pg_temp.ingestion_move_sql(r_eph, attempt.to_state, 'cmd-' || attempt.to_state, attempt.extra);
    EXECUTE pg_temp.ingestion_event_sql(r_del, attempt.seq, attempt.from_state, attempt.to_state,
      'cmd-' || attempt.to_state, system_a);
    EXECUTE pg_temp.ingestion_event_sql(r_eph, attempt.seq, attempt.from_state, attempt.to_state,
      'cmd-' || attempt.to_state, system_a);
  END LOOP;

  -- (b) No end is due yet: no deletion order, r_del durable, r_eph not 30 days old and not outdated.
  FOR attempt IN SELECT * FROM (VALUES (r_del, 'deleted'), (r_del, 'retired'), (r_eph, 'deleted'),
      (r_eph, 'retired'), (r_eph, 'superseded')) AS t (request, end_state) LOOP
    PERFORM pg_temp.ingestion_refused(attempt.end_state || ' before it is due',
      pg_temp.ingestion_move_sql(attempt.request, attempt.end_state, 'cmd-' || attempt.end_state));
  END LOOP;

  -- (a) Deletion orders by anyone but the requester, of a request not available, or without an
  -- allowing decision of the request's world recorded by this transaction: refused.
  FOR attempt IN SELECT * FROM (VALUES
    ('another principal of the tenant', 'tenant-a', 'principal-later', r_del, 'principal-later', 'cmd-delete'),
    ('another principal naming the requester', 'tenant-a', 'principal-later', r_del, 'principal-a', 'cmd-delete'),
    ('a principal of another tenant', 'tenant-a', 'principal-b', r_del, 'principal-b', 'cmd-delete'),
    ('a session of another tenant', 'tenant-b', 'principal-b', r_del, 'principal-b', 'cmd-delete'),
    ('the world''s system principal', 'tenant-a', system_a, r_del, system_a, 'cmd-delete'),
    ('a request still requested', 'tenant-a', 'principal-a', r_open, 'principal-a', 'cmd-delete'),
    ('a decision of an earlier transaction', 'tenant-a', 'principal-a', r_del, 'principal-a', 'command-a'),
    ('a decision of another world', 'tenant-a', 'principal-a', r_del, 'principal-a', 'cmd-xworld'),
    ('a denied decision', 'tenant-a', 'principal-a', r_del, 'principal-a', 'cmd-denied'),
    ('an unknown decision', 'tenant-a', 'principal-a', r_del, 'principal-a', 'cmd-unrun')
  ) AS t (label, tenant, principal, request, named, command) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, ceiling);
    PERFORM pg_temp.ingestion_refused('deletion order by ' || attempt.label,
      format(order_sql, 'tenant-a', attempt.request, attempt.named, attempt.command));
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', ceiling);
  EXECUTE format(order_sql, 'tenant-a', r_del, 'principal-a', 'cmd-delete');
  FOR attempt IN SELECT * FROM (VALUES
    ('order update', 'UPDATE clockgrove.ingestion_deletions SET command_id = command_id'),
    ('order delete', 'DELETE FROM clockgrove.ingestion_deletions'),
    ('order truncate', 'TRUNCATE clockgrove.ingestion_deletions'),
    ('tombstone written directly', format($q$INSERT INTO clockgrove.artifact_tombstones (tenant_id,
       artifact_id, world_id, privacy_class, request_id, principal_id) VALUES ('tenant-a',
       'ingestion-source:a', 'world-a', 'conversation', %L, 'principal-a')$q$, r_del)),
    -- (c) and (d) Only the world's system principal tombstones or asks which end is due.
    ('requester tombstones', $q$SELECT clockgrove.tombstone_ingestion_artifact('tenant-a', 'ingestion-source:a')$q$)
  ) AS t (label, statement) LOOP
    PERFORM pg_temp.ingestion_refused(attempt.label, attempt.statement);
  END LOOP;
  IF clockgrove.ingestion_end_due('tenant-a', r_del) IS NOT NULL THEN
    RAISE EXCEPTION 'the requester was told the end due';
  END IF;

  -- Reads of the order: the requester and the world's system principal only.
  FOR attempt IN SELECT * FROM (VALUES ('tenant-a', 'principal-a', 1), ('tenant-a', system_a, 1),
      ('tenant-a', 'principal-later', 0), ('tenant-a', 'system:world:world-x', 0),
      ('tenant-b', 'principal-b', 0), ('tenant-b', 'system:world:world-b', 0)
  ) AS t (tenant, principal, orders) LOOP
    PERFORM pg_temp.act_as(attempt.tenant, attempt.principal, ceiling);
    IF (SELECT count(*) FROM clockgrove.ingestion_deletions) <> attempt.orders THEN
      RAISE EXCEPTION 'deletion orders read as %/%: %', attempt.tenant, attempt.principal,
        (SELECT count(*) FROM clockgrove.ingestion_deletions);
    END IF;
  END LOOP;

  -- Another world's system principal reaches no request, cannot tombstone, and is told no end.
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-x', ceiling);
  PERFORM pg_temp.ingestion_refused('another world''s system principal deletes',
    pg_temp.ingestion_move_sql(r_del, 'deleted', 'cmd-xworld-end'), 'no_rows');
  PERFORM pg_temp.ingestion_refused('another world''s system principal tombstones',
    $q$SELECT clockgrove.tombstone_ingestion_artifact('tenant-a', 'ingestion-source:a')$q$);
  IF clockgrove.ingestion_end_due('tenant-a', r_del) IS NOT NULL THEN
    RAISE EXCEPTION 'another world''s system principal was told the end due';
  END IF;

  -- The order makes `deleted` due for every request citing the artifact, and that end only. The
  -- artifact stays live while one of them is available, then is tombstoned once.
  PERFORM pg_temp.act_as('tenant-a', system_a, ceiling);
  PERFORM pg_temp.ingestion_refused('a non-ingestion artifact tombstoned',
    $q$SELECT clockgrove.tombstone_ingestion_artifact('tenant-a', 'artifact-a-public')$q$);
  IF clockgrove.ingestion_end_due('tenant-a', r_del) IS DISTINCT FROM 'deleted'
     OR clockgrove.ingestion_end_due('tenant-a', r_eph) IS DISTINCT FROM 'deleted'
     OR clockgrove.tombstone_ingestion_artifact('tenant-a', 'ingestion-source:a') <> 'live' THEN
    RAISE EXCEPTION 'ordered deletion not due, or artifact not live';
  END IF;
  PERFORM pg_temp.ingestion_refused('retired instead of deleted',
    pg_temp.ingestion_move_sql(r_eph, 'retired', 'cmd-retired'));
  EXECUTE pg_temp.ingestion_move_sql(r_del, 'deleted', 'cmd-deleted');
  EXECUTE pg_temp.ingestion_event_sql(r_del, 9, 'available', 'deleted', 'cmd-deleted', system_a);
  IF clockgrove.tombstone_ingestion_artifact('tenant-a', 'ingestion-source:a') <> 'live' THEN
    RAISE EXCEPTION 'artifact tombstoned while r_eph is available';
  END IF;
  EXECUTE pg_temp.ingestion_move_sql(r_eph, 'deleted', 'cmd-deleted');
  EXECUTE pg_temp.ingestion_event_sql(r_eph, 9, 'available', 'deleted', 'cmd-deleted', system_a);
  IF clockgrove.tombstone_ingestion_artifact('tenant-a', 'ingestion-source:a') <> 'tombstoned' THEN
    RAISE EXCEPTION 'ended sources left their artifact live';
  END IF;
  IF clockgrove.tombstone_ingestion_artifact('tenant-a', 'ingestion-source:a') <> 'tombstoned'
     OR (SELECT count(*) FROM clockgrove.artifact_tombstones) <> 1
     OR (SELECT array_agg(state ORDER BY request_id) FROM clockgrove.ingestion_requests
          WHERE request_id IN (r_del, r_eph)) <> ARRAY['deleted', 'deleted']
     OR (SELECT count(*) FROM clockgrove.ingestion_events
          WHERE to_state = 'deleted' AND from_state = 'available') <> 2 THEN
    RAISE EXCEPTION 'deleted sources did not end with one tombstone and their events';
  END IF;
END;
$$;
ROLLBACK;

-- Policy adoption is a system-world write, not a privilege conveyed by a cognition read ceiling.
BEGIN;
DO $$
DECLARE
  artifact jsonb;
  binding jsonb;
  candidate jsonb;
  principal text;
  patch jsonb;
  changed_bytes bytea;
  changed_hash text;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  SELECT to_jsonb(row) INTO artifact FROM clockgrove.compiled_policy_artifacts AS row
   WHERE world_id = 'world-a';
  SELECT to_jsonb(row) INTO binding FROM clockgrove.actor_policy_bindings AS row
   WHERE binding_id = 'policy-binding';
  IF artifact IS NULL OR binding IS NULL THEN RAISE EXCEPTION 'policy adoption fixtures missing'; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  BEGIN
    INSERT INTO clockgrove.compiled_policy_artifacts
      SELECT (jsonb_populate_record(NULL::clockgrove.compiled_policy_artifacts, artifact)).*;
    RAISE EXCEPTION 'artifact insert accepted missing authority context' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    INSERT INTO clockgrove.actor_policy_bindings
      SELECT (jsonb_populate_record(NULL::clockgrove.actor_policy_bindings,
        binding || '{"binding_id":"policy-no-context","adoption_ordinal":2}'::jsonb)).*;
    RAISE EXCEPTION 'binding insert accepted missing authority context' USING ERRCODE = 'XX999';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  FOREACH principal IN ARRAY ARRAY['principal-a', 'principal-later', 'system:world:world-b'] LOOP
    PERFORM pg_temp.act_as('tenant-a', principal);
    FOREACH patch IN ARRAY ARRAY[
      jsonb_build_object('principal_id', principal),
      jsonb_build_object('principal_id', 'system:world:world-a')
    ] LOOP
      BEGIN
        INSERT INTO clockgrove.compiled_policy_artifacts
          SELECT (jsonb_populate_record(NULL::clockgrove.compiled_policy_artifacts, artifact || patch)).*;
        RAISE EXCEPTION 'non-adopting principal inserted artifact' USING ERRCODE = 'XX999';
      EXCEPTION WHEN insufficient_privilege THEN NULL; END;
      BEGIN
        INSERT INTO clockgrove.actor_policy_bindings
          SELECT (jsonb_populate_record(NULL::clockgrove.actor_policy_bindings, binding || patch ||
            '{"binding_id":"policy-second","adoption_ordinal":2}'::jsonb)).*;
        RAISE EXCEPTION 'non-adopting principal inserted binding' USING ERRCODE = 'XX999';
      EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    END LOOP;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  -- A second adoption reuses exact immutable bytes while preserving both bindings.
  INSERT INTO clockgrove.compiled_policy_artifacts
    SELECT (jsonb_populate_record(NULL::clockgrove.compiled_policy_artifacts, artifact)).*
    ON CONFLICT (tenant_id, world_id, artifact_hash) DO NOTHING;
  INSERT INTO clockgrove.actor_policy_bindings
    SELECT (jsonb_populate_record(NULL::clockgrove.actor_policy_bindings,
      binding || '{"binding_id":"policy-second","adoption_ordinal":2}'::jsonb)).*;
  IF (SELECT count(*) FROM clockgrove.compiled_policy_artifacts) <> 1
     OR (SELECT count(*) FROM clockgrove.actor_policy_bindings) <> 2
     OR (SELECT max(adoption_ordinal) FROM clockgrove.actor_policy_bindings) <> 2 THEN
    RAISE EXCEPTION 'policy adoption did not reuse artifact and retain ordered bindings';
  END IF;
  INSERT INTO clockgrove.cognitive_events
    SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(event) ||
      jsonb_build_object('actor_id', 'policy-other-actor', 'actor_sequence', 1,
        'event_id', 'belief-revision-policy-other',
        'payload', jsonb_set(event.payload, '{provenance,ownerActorId}', '"policy-other-actor"')))).*
      FROM clockgrove.cognitive_events AS event
     WHERE event_id = 'belief-revision:' || repeat('a', 64);
  FOREACH patch IN ARRAY ARRAY[
    '{"actor_id":"another-actor"}'::jsonb,
    '{"source_document_id":"unknown-skill"}'::jsonb,
    '{"source_version":2}'::jsonb,
    jsonb_build_object('source_hash', repeat('f', 64)),
    '{"adoption_ordinal":9}'::jsonb,
    '{"validity_envelope":["array",[]]}'::jsonb,
    jsonb_build_object('belief_citations', jsonb_build_array(jsonb_build_object(
      'eventId', 'belief-revision-policy-other', 'beliefId', 'belief:' || repeat('a', 64),
      'revision', 1, 'confidence', 7500))),
    jsonb_build_object('belief_citations', jsonb_build_array(jsonb_build_object(
      'eventId', 'belief-revision:' || repeat('b', 64), 'beliefId', 'belief:' || repeat('b', 64),
      'revision', 1, 'confidence', 7500))),
    jsonb_build_object('belief_citations', jsonb_build_array(jsonb_build_object(
      'eventId', 'belief-revision:' || repeat('a', 64), 'beliefId', 'belief:' || repeat('a', 64),
      'revision', 2, 'confidence', 7500))),
    jsonb_build_object('belief_citations', jsonb_build_array(jsonb_build_object(
      'eventId', 'belief-revision:' || repeat('a', 64), 'beliefId', 'belief:' || repeat('a', 64),
      'revision', 1, 'confidence', 9000))),
    jsonb_build_object('belief_citations', (binding -> 'belief_citations') || (binding -> 'belief_citations'))
  ] LOOP
    candidate := binding || '{"binding_id":"policy-invalid","adoption_ordinal":3}'::jsonb || patch;
    BEGIN
      INSERT INTO clockgrove.actor_policy_bindings
        SELECT (jsonb_populate_record(NULL::clockgrove.actor_policy_bindings, candidate)).*;
      RAISE EXCEPTION 'policy binding accepted a foreign or forged citation' USING ERRCODE = 'XX999';
    EXCEPTION WHEN check_violation THEN NULL; END;
  END LOOP;
  -- A valid current source cannot launder an artifact whose own source belongs elsewhere.
  changed_bytes := convert_to(replace(convert_from((artifact ->> 'artifact_bytes')::bytea, 'UTF8'),
    'policy-source', 'foreign-source'), 'UTF8');
  changed_hash := encode(sha256(changed_bytes), 'hex');
  INSERT INTO clockgrove.compiled_policy_artifacts
    SELECT (jsonb_populate_record(NULL::clockgrove.compiled_policy_artifacts, artifact ||
      jsonb_build_object('artifact_hash', changed_hash, 'artifact_bytes', changed_bytes))).*;
  BEGIN
    INSERT INTO clockgrove.actor_policy_bindings
      SELECT (jsonb_populate_record(NULL::clockgrove.actor_policy_bindings, binding ||
        jsonb_build_object('binding_id', 'policy-foreign-artifact', 'adoption_ordinal', 3,
          'artifact_hash', changed_hash))).*;
    RAISE EXCEPTION 'policy binding accepted artifact of another source' USING ERRCODE = 'XX999';
  EXCEPTION WHEN check_violation THEN NULL; END;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}');
  IF EXISTS (SELECT 1 FROM clockgrove.compiled_policy_artifacts)
     OR EXISTS (SELECT 1 FROM clockgrove.actor_policy_bindings) THEN
    RAISE EXCEPTION 'policy records leaked without private cognition';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  IF (SELECT count(*) FROM clockgrove.actor_policy_bindings WHERE tenant_id <> 'tenant-a') <> 0
     OR (SELECT count(*) FROM clockgrove.actor_policy_bindings WHERE actor_id = 'actor-a') <> 2 THEN
    RAISE EXCEPTION 'policy binding reads leaked or hid their world';
  END IF;
END;
$$;
ROLLBACK;

-- Retirement is a governed write; a cognition read ceiling or a forged principal is insufficient.
BEGIN;
DO $$
DECLARE
  row_data jsonb;
  principal text;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  SELECT to_jsonb(r) INTO row_data FROM clockgrove.actor_policy_retirements r
    WHERE binding_id = 'policy-binding';
  IF row_data IS NULL THEN RAISE EXCEPTION 'retirement fixture missing'; END IF;
  FOREACH principal IN ARRAY ARRAY['principal-a', 'system:world:world-a', 'principal-b'] LOOP
    PERFORM pg_temp.act_as('tenant-a', principal);
    BEGIN
      PERFORM clockgrove.retire_actor_policy_binding('world-a', 'timeline-a', 'space-a', 'actor-a', 'policy-binding');
      RAISE EXCEPTION 'read authority retired binding for %', principal USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN
      INSERT INTO clockgrove.actor_policy_retirements
        SELECT (jsonb_populate_record(NULL::clockgrove.actor_policy_retirements,
          row_data || jsonb_build_object('principal_id', principal))).*;
      RAISE EXCEPTION 'direct retirement insert accepted for %', principal USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a', '{"version":1,"allowedCategories":["public_scene"]}');
  IF EXISTS (SELECT 1 FROM clockgrove.actor_policy_retirements) THEN
    RAISE EXCEPTION 'retirement leaked through public ceiling';
  END IF;
END;
$$;
ROLLBACK;

-- Test: Populated graph attribution fixtures remain isolated under hostile tenant contexts.
DO $$
DECLARE table_name text; visible integer; foreign_rows integer;
BEGIN
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  FOREACH table_name IN ARRAY ARRAY['graph_proposals','graph_claims','graph_proposal_decisions'] LOOP
    EXECUTE format('SELECT count(*), count(*) FILTER (WHERE tenant_id <> %L) FROM clockgrove.%I',
      'tenant-a',table_name) INTO visible,foreign_rows;
    IF visible <> 1 OR foreign_rows <> 0 THEN
      RAISE EXCEPTION 'populated graph attribution fixture visibility failed for %',table_name;
    END IF;
  END LOOP;
END;
$$;

-- A source claim and its immutable operator decision retain their two distinct principals.
BEGIN;
DO $$
DECLARE
  proposal text := repeat('1',64);
  private_proposal text := repeat('2',64);
  claim text;
  private_claim text;
  evidence_edge text;
  row_count integer;
BEGIN
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a');
  INSERT INTO clockgrove.graph_proposals
    (tenant_id,world_id,timeline_id,space_id,source_id,proposal_id,source_hash,extractor,
     extractor_version,byte_start,byte_end,confidence,content,access_class,principal_id)
  SELECT 'tenant-a','world-a','timeline-a','space-a',src,id,repeat('a',64),
         'scripted','1',0,8,9500,'{"kind":"claim","statement":"A source assertion"}'::jsonb,
         category,'system:world:world-a'
    FROM (VALUES (proposal,'public_scene','source-review'),
                 (private_proposal,'conversation','source-review-private')) p(id,category,src);
  claim := clockgrove.accept_graph_claim('tenant-a','world-a','timeline-a','source-review',
                                        proposal,'event-a-public');
  private_claim := clockgrove.accept_graph_claim('tenant-a','world-a','timeline-a','source-review-private',
                                                 private_proposal,'event-a-private');
  PERFORM pg_temp.act_as('tenant-a','principal-graph-reader');
  PERFORM clockgrove.decide_graph_proposal('tenant-a','world-a','timeline-a','source-review-private',
                                          private_proposal,'accept');
  SELECT edge_id INTO STRICT evidence_edge FROM clockgrove.graph_edges
    WHERE edge_type='asserted' AND to_node=private_claim;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.graph_nodes WHERE node_id=private_claim)
     OR NOT EXISTS (SELECT 1 FROM clockgrove.graph_evidence WHERE edge_id=evidence_edge)
     OR NOT EXISTS (SELECT 1 FROM clockgrove.graph_proposal_decisions
                    WHERE source_id='source-review-private' AND principal_id='principal-graph-reader') THEN
    RAISE EXCEPTION 'the scoped private reader did not receive its claim evidence';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','principal-graph-reviewer');
  PERFORM clockgrove.decide_graph_proposal('tenant-a','world-a','timeline-a','source-review',
                                          proposal,'accept');
  IF EXISTS (SELECT 1 FROM clockgrove.graph_proposals WHERE source_id='source-review-private')
     OR EXISTS (SELECT 1 FROM clockgrove.graph_claims WHERE claim_id=private_claim)
     OR EXISTS (SELECT 1 FROM clockgrove.graph_proposal_decisions WHERE source_id='source-review-private')
     OR EXISTS (SELECT 1 FROM clockgrove.graph_nodes WHERE node_id IN (private_claim,'source:source-review-private'))
     OR EXISTS (SELECT 1 FROM clockgrove.graph_edges WHERE edge_id=evidence_edge)
     OR EXISTS (SELECT 1 FROM clockgrove.graph_evidence WHERE edge_id=evidence_edge) THEN
    RAISE EXCEPTION 'source-space grant did not govern all private graph evidence';
  END IF;
  BEGIN
    PERFORM clockgrove.decide_graph_proposal('tenant-a','world-a','timeline-a','source-review-private',
                                            private_proposal,'accept');
    RAISE EXCEPTION 'decision admitted outside the operator membership ceiling';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT count(*) INTO row_count
    FROM clockgrove.graph_proposals p
    JOIN clockgrove.graph_claims c USING (tenant_id,world_id,timeline_id,source_id,proposal_id)
    JOIN clockgrove.graph_proposal_decisions d USING (tenant_id,world_id,timeline_id,source_id,proposal_id)
   WHERE c.claim_id=claim AND c.statement = p.content->>'statement'
     AND c.principal_id='system:world:world-a' AND c.access_class=p.access_class
     AND c.source_event_id='event-a-public' AND d.decision='accept'
     AND d.principal_id='principal-graph-reviewer';
  IF row_count <> 1 THEN RAISE EXCEPTION 'attributed claim, source, and decision did not agree'; END IF;
  IF has_table_privilege(current_user,'clockgrove.graph_claims','INSERT')
     OR has_table_privilege(current_user,'clockgrove.graph_proposal_decisions','INSERT') THEN
    RAISE EXCEPTION 'canonical evidence tables must be writable only through their functions';
  END IF;
  PERFORM pg_temp.act_as('tenant-b','principal-b');
  IF EXISTS (SELECT 1 FROM clockgrove.graph_proposals WHERE source_id='source-review')
     OR EXISTS (SELECT 1 FROM clockgrove.graph_claims WHERE source_id='source-review')
     OR EXISTS (SELECT 1 FROM clockgrove.graph_proposal_decisions WHERE source_id='source-review') THEN
    RAISE EXCEPTION 'source evidence outside current tenant';
  END IF;
END;
$$;
ROLLBACK;


-- Shared consolidation never turns public source validation into a cross-tenant oracle or
-- lends a cognition reader the world's publication authority (issue 553).
BEGIN;
DO $$
DECLARE k text; m jsonb;
BEGIN
  PERFORM pg_temp.act_as('tenant-b','principal-b');
  IF clockgrove.shared_consolidation_source('tenant-a','world-a','timeline-a','space-a','space','space-a','event-a-public','hash-event-a-public') THEN
    RAISE EXCEPTION 'shared source validation probed a foreign tenant';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a');
  IF NOT clockgrove.shared_consolidation_source('tenant-a','world-a','timeline-a','space-a','space','space-a','event-a-public','hash-event-a-public') THEN
    RAISE EXCEPTION 'world writer cannot select canonical public space evidence';
  END IF;
  IF clockgrove.shared_consolidation_source('tenant-a','world-a','timeline-a','space-a','world','world-a','cognitive-a-1','hash-cognitive-a-1')
     OR clockgrove.shared_consolidation_source('tenant-a','world-a','timeline-a','space-a','space','space-a','event-a-private','hash-event-a-private') THEN
    RAISE EXCEPTION 'private cognition or conversation entered shared source selection';
  END IF;
  IF clockgrove.valid_shared_consolidation_manifest('tenant-a','world-a','timeline-a','space-a','space','space-a',NULL) THEN
    RAISE EXCEPTION 'missing shared manifest authorized an audience';
  END IF;
  m := jsonb_build_object('worldId','world-a','timelineId','timeline-a','actorId',NULL,
    'audience',jsonb_build_object('kind','space','id','space-a'),'items','[]'::jsonb,
    'publicSources',jsonb_build_array(jsonb_build_object('eventId','event-a-public','payloadHash','hash-event-a-public',
      'simulationTime',(SELECT simulation_time FROM clockgrove.events WHERE tenant_id='tenant-a' AND event_id='event-a-public'))));
  IF clockgrove.valid_shared_consolidation_manifest('tenant-a','world-a','timeline-a','space-a','space','space-a',m) IS NOT TRUE THEN
    RAISE EXCEPTION 'canonical public frozen input failed shared adoption validation';
  END IF;
  m := jsonb_set(m,'{publicSources}',jsonb_build_array(jsonb_build_object('eventId','cognitive-a-1','payloadHash','hash-cognitive-a-1','simulationTime',1)));
  IF clockgrove.valid_shared_consolidation_manifest('tenant-a','world-a','timeline-a','space-a','space','space-a',m) THEN
    RAISE EXCEPTION 'private frozen input passed shared adoption validation';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  FOREACH k IN ARRAY ARRAY['family','space','world'] LOOP
    BEGIN
      INSERT INTO clockgrove.actor_documents
        (tenant_id,document_id,world_id,timeline_id,actor_id,audience_kind,audience_id,scope_space_id,path,kind,write_class,privacy_class)
      VALUES ('tenant-a','forged-shared-'||k,'world-a','timeline-a',NULL,k,'scope-a','space-a','summaries/forged.md','summary','governed','public_scene');
      RAISE EXCEPTION 'cognition reader forged shared publication ownership' USING ERRCODE='XX997';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  IF clockgrove.consolidation_source_available('tenant-b','world-b','timeline-b','event-b-public','hash-event-b-public')
     OR clockgrove.consolidation_source_available('tenant-a','world-b','timeline-b','event-b-public','hash-event-b-public')
     OR clockgrove.consolidation_source_available('tenant-a','world-a','timeline-a','missing-source','missing-hash') THEN
    RAISE EXCEPTION 'rebuild source probe bypassed source or tenant scope';
  END IF;
  IF clockgrove.summary_reconstruction_state('tenant-b','foreign-summary',1)<>'non-reconstructible' THEN
    RAISE EXCEPTION 'rebuild state exposed foreign summary metadata';
  END IF;
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a');
  BEGIN
    INSERT INTO clockgrove.actor_documents
      (tenant_id,document_id,world_id,timeline_id,actor_id,path,kind,write_class,privacy_class)
    VALUES ('tenant-a','missing-shared-scope','world-a','timeline-a',NULL,'summaries/forged.md','summary','governed','public_scene');
    RAISE EXCEPTION 'nullable scope bypassed shared document ownership' USING ERRCODE='XX997';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$$;
ROLLBACK;

-- A prepared field guide has no reader other than its world owner until governed sharing exists.
BEGIN;
DO $$
DECLARE reader text;
BEGIN
  PERFORM pg_temp.act_as('tenant-a','system:world:world-a');
  INSERT INTO clockgrove.actor_documents
    (tenant_id,document_id,world_id,timeline_id,actor_id,path,kind,write_class)
  VALUES ('tenant-a','private-guide-draft','world-a','timeline-a','keeper','field-guides/rain.md','field-guide','governed');
  IF NOT EXISTS (SELECT 1 FROM clockgrove.actor_documents WHERE document_id='private-guide-draft') THEN
    RAISE EXCEPTION 'world owner lost its private draft';
  END IF;
  FOREACH reader IN ARRAY ARRAY['principal-a','principal-a2','principal-b'] LOOP
    PERFORM pg_temp.act_as('tenant-a',reader);
    IF EXISTS (SELECT 1 FROM clockgrove.actor_documents WHERE document_id='private-guide-draft')
       OR EXISTS (SELECT 1 FROM clockgrove.actor_document_versions WHERE document_id='private-guide-draft') THEN
      RAISE EXCEPTION 'preparing a guide published it to a principal';
    END IF;
  END LOOP;
  PERFORM pg_temp.act_as('tenant-b','principal-b');
  IF EXISTS (SELECT 1 FROM clockgrove.actor_documents WHERE document_id='private-guide-draft') THEN
    RAISE EXCEPTION 'guide draft leaked across tenants';
  END IF;
END;
$$;
ROLLBACK;

-- Guide readers never inherit the author's private source authority, nor may a principal
-- bind a proposal or bypass the governed writer using an ordinary cognitive event insert.
BEGIN;
SELECT set_config('app.tenant_id','tenant-a',true);
SELECT set_config('app.principal_id','principal-a',true);
SELECT set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["private_cognition","conversation"]}',true);
DO $$ DECLARE kind text; body jsonb; BEGIN
 IF clockgrove.read_shared_field_guide('tenant-b','world-b','timeline-b','foreign','keeper','private-guide-draft',1,NULL)->>'refused'<>'not_granted' THEN
   RAISE EXCEPTION 'foreign guide reader gained access'; END IF;
 IF clockgrove.read_shared_field_guide('tenant-a','world-a','timeline-a','unknown','keeper','private-guide-draft',1,1)->>'refused'<>'not_granted' THEN
   RAISE EXCEPTION 'guide citation expansion lacked current reader authorization'; END IF;
 BEGIN
   PERFORM clockgrove.bind_field_guide_proposal('tenant-a','invented','invented','invented',
    '{"capability":"guide.share","input":{}}','forged','{}','forged');
   RAISE EXCEPTION 'actor principal forged a sealed guide binding';
 EXCEPTION WHEN SQLSTATE 'CG023' THEN NULL; END;
 FOR kind IN SELECT unnest(ARRAY['FieldGuideShared','FieldGuideShareRevoked']) LOOP
   body:=jsonb_build_object('shareId','forged-share','provenance',jsonb_build_object(
     'ownerActorId','actor-a','acquisition','document-tool','epistemic','direct',
     'sources',jsonb_build_array(jsonb_build_object('kind','event','id','source','revision',0)),
     'policyVersion','guide-sharing-v1','modelVersion','test'));
   IF kind='FieldGuideShared' THEN body:=body||'{"documentId":"private-guide-draft","version":1,"audienceActorIds":["actor-a"],"recipientActorIds":["actor-a"]}'::jsonb; END IF;
   BEGIN
     INSERT INTO clockgrove.cognitive_events(tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
     VALUES('tenant-a','world-a','timeline-a','actor-a',9999,'forged-guide-event',kind,1,0,'private_cognition',body,'forged','principal-a','command-a','authority:command-a');
     RAISE EXCEPTION 'generic cognitive writer admitted %',kind;
   EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 END LOOP;
END $$;
ROLLBACK;

-- Test: Confirmed promotions refuse foreign principals, forged confirmations and stale vectors.
-- Each attack starts with a successful stored promotion and mutates one authority boundary.
BEGIN;
DO $$
DECLARE original_decision jsonb; original_receipt jsonb; candidate jsonb; receipt jsonb;
  attack text; command text; original_command text; document text; answers text; operations_hash text;
  expected_state text; actual_state text; before_receipts bigint; before_decisions bigint; before_heads jsonb;
BEGIN
  PERFORM pg_temp.act_as('tenant-a','principal-a');
  SELECT to_jsonb(d) INTO STRICT original_decision FROM clockgrove.authority_decisions d
    WHERE tenant_id='tenant-a' AND command_id='trusted:promotion:'||repeat('9',64);
  original_command:=original_decision->>'command_id';
  SELECT to_jsonb(r) INTO STRICT original_receipt FROM clockgrove.command_receipts r
    WHERE tenant_id='tenant-a' AND command_id=original_command;
  IF clockgrove.read_transfer_promotion('tenant-a','world-a','timeline-a','space-a','world-membership-a','fixture-promotion')->>'status'
     IS DISTINCT FROM 'committed' THEN RAISE EXCEPTION 'successful promotion attack fixture missing'; END IF;
  SELECT count(*) INTO before_receipts FROM clockgrove.command_receipts;
  SELECT count(*) INTO before_decisions FROM clockgrove.authority_decisions;
  SELECT jsonb_agg(to_jsonb(s) ORDER BY partition_id) INTO before_heads FROM clockgrove.partition_states s;
  FOREACH attack IN ARRAY ARRAY['foreign principal','forged confirmation','stale live vector'] LOOP
    command:='trusted:promotion:'||repeat(CASE attack WHEN 'foreign principal' THEN 'a' WHEN 'forged confirmation' THEN 'b' ELSE 'c' END,64);
    candidate:=replace(original_decision::text,original_command,command)::jsonb;
    candidate:=jsonb_set(candidate,'{authority_decision_id}',to_jsonb('authority:'||command));
    candidate:=jsonb_set(candidate,'{inputs,promotion,id}',to_jsonb('attack-'||attack));
    document:=replace(candidate#>>'{inputs,promotion,confirmationDocument}','fixture-promotion','attack-'||attack);
    IF attack='stale live vector' THEN
      document:=regexp_replace(document,'"revision", \["bigint", "[0-9]+"\]','"revision", ["bigint", "999999"]','g');
    END IF;
    operations_hash:='sha256:'||encode(sha256(convert_to(document,'UTF8')),'hex');
    answers:=replace(candidate#>>'{inputs,promotion,answersDocument}',candidate#>>'{inputs,promotion,operationsHash}',operations_hash);
    IF attack='forged confirmation' THEN answers:=replace(answers,'"confirm"','"cancel"'); END IF;
    candidate:=jsonb_set(candidate,'{inputs,promotion,confirmationDocument}',to_jsonb(document));
    candidate:=jsonb_set(candidate,'{inputs,promotion,operationsHash}',to_jsonb(operations_hash));
    candidate:=jsonb_set(candidate,'{inputs,promotion,answersDocument}',to_jsonb(answers));
    receipt:=replace(original_receipt::text,original_command,command)::jsonb;
    receipt:=receipt||jsonb_build_object('command_bytes',convert_to(replace(convert_from(
      (original_receipt->>'command_bytes')::bytea,'UTF8'),original_command,command),'UTF8'),
      'status','pending','authority_decision_id',NULL,'committed_at',NULL,
      'canonical_event_ids','[]'::jsonb,'result',NULL);
    expected_state:=CASE WHEN attack='stale live vector' THEN 'CG060' ELSE '42501' END;
    BEGIN
      INSERT INTO clockgrove.command_receipts SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts,receipt)).*;
      IF attack='foreign principal' THEN
        PERFORM pg_temp.act_as('tenant-a','principal-b');
        IF clockgrove.read_transfer_promotion('tenant-a','world-a','timeline-a','space-a','world-membership-a','fixture-promotion') IS NOT NULL THEN
          RAISE EXCEPTION 'foreign principal read retained promotion' USING ERRCODE='XX999';
        END IF;
      END IF;
      INSERT INTO clockgrove.authority_decisions SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions,candidate)).*;
      RAISE EXCEPTION 'promotion attack admitted: %',attack USING ERRCODE='XX999';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS actual_state=RETURNED_SQLSTATE;
      IF actual_state<>expected_state THEN RAISE EXCEPTION 'promotion attack % expected %, got %',attack,expected_state,actual_state; END IF;
    END;
    PERFORM pg_temp.act_as('tenant-a','principal-a');
    IF (SELECT count(*) FROM clockgrove.command_receipts)<>before_receipts
       OR (SELECT count(*) FROM clockgrove.authority_decisions)<>before_decisions
       OR (SELECT jsonb_agg(to_jsonb(s) ORDER BY partition_id) FROM clockgrove.partition_states s) IS DISTINCT FROM before_heads
       OR clockgrove.read_transfer_promotion('tenant-a','world-a','timeline-a','space-a','world-membership-a','attack-'||attack) IS NOT NULL THEN
      RAISE EXCEPTION 'refused promotion attack left durable state: %',attack;
    END IF;
  END LOOP;
END;
$$;
ROLLBACK;

-- Authoring state and its evidence are scoped to the run's world and author.
BEGIN;
DO $$
DECLARE
  target text;
  seen bigint;
BEGIN
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-a');
  INSERT INTO clockgrove.authoring_workflows (tenant_id, world_id, timeline_id, run_id, request, snapshot)
  VALUES ('tenant-a', 'world-a', 'timeline-a', 'attack-authoring', '{}',
          '{"state":"clarification_wait","revision":"2","enteredAt":"2","waitExpiresAt":"604800002"}');
  INSERT INTO clockgrove.authoring_workflow_transitions VALUES
    ('tenant-a', 'attack-authoring', 2, 'compile', '{"type":"compiled"}', '{}');

  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  INSERT INTO clockgrove.command_receipts
    SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts, to_jsonb(r) ||
      '{"command_id":"attack-authoring-command","status":"pending","authority_decision_id":null,"committed_at":null}')).*
    FROM clockgrove.command_receipts r
    WHERE tenant_id='tenant-a' AND command_id='trusted:fork:fork-a';
  INSERT INTO clockgrove.authority_decisions
    (tenant_id, authority_decision_id, command_id, outcome, world_id, timeline_id, action_id, attribution, inputs)
  VALUES ('tenant-a', 'attack-authoring-decision', 'attack-authoring-command', 'allow',
    'world-a', 'timeline-a', 'authoring:attack-authoring:answer', '{"causalRootActionId":"authoring:attack-authoring:answer"}',
    '{"principalId":"principal-a","grants":["runtime:world-author"]}');
  BEGIN
    INSERT INTO clockgrove.authoring_workflow_events VALUES
      ('tenant-a', 'attack-authoring', 'forged', 'principal-a', 'attack-authoring-decision',
       '{"type":"answers","decisionId":"attack-authoring-decision"}');
    RAISE EXCEPTION 'author reused a decision for a different event';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO clockgrove.authoring_workflow_events VALUES
    ('tenant-a', 'attack-authoring', 'answer', 'principal-a', 'attack-authoring-decision',
     '{"type":"answers","decisionId":"attack-authoring-decision"}');

  UPDATE clockgrove.authoring_workflows SET terminal=true WHERE run_id='attack-authoring';
  IF FOUND THEN RAISE EXCEPTION 'author updated workflow state'; END IF;
  BEGIN
    INSERT INTO clockgrove.authoring_workflow_transitions VALUES
      ('tenant-a', 'attack-authoring', 3, 'forged', '{}', '{}');
    RAISE EXCEPTION 'author appended a workflow transition';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  FOREACH target IN ARRAY ARRAY['authoring_workflows','authoring_workflow_transitions','authoring_workflow_events']
  LOOP
    PERFORM pg_temp.act_as('tenant-a', 'principal-a');
    EXECUTE format('SELECT count(*) FROM clockgrove.%I WHERE run_id=$1', target)
      INTO seen USING 'attack-authoring';
    IF seen <> 1 THEN
      RAISE EXCEPTION 'author cannot read own run in %', target;
    END IF;
    PERFORM pg_temp.act_as('tenant-b', 'principal-b');
    EXECUTE format('SELECT count(*) FROM clockgrove.%I WHERE run_id=$1', target)
      INTO seen USING 'attack-authoring';
    IF seen <> 0 THEN
      RAISE EXCEPTION 'cross-tenant author read run in %', target;
    END IF;
    PERFORM pg_temp.act_as('tenant-a', 'system:world:world-b');
    EXECUTE format('SELECT count(*) FROM clockgrove.%I WHERE run_id=$1', target)
      INTO seen USING 'attack-authoring';
    IF seen <> 0 THEN
      RAISE EXCEPTION 'wrong workflow principal read run in %', target;
    END IF;
  END LOOP;

  -- An author of world-a cannot read an existing run in another world of the same tenant.
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  IF NOT clockgrove.authoring_author('tenant-a','world-a','timeline-a') THEN
    RAISE EXCEPTION 'cross-world attack requires an authorized ordinary author';
  END IF;
  INSERT INTO clockgrove.worlds(tenant_id,world_id,lifecycle_status)
    VALUES ('tenant-a','world-other-author','ready');
  INSERT INTO clockgrove.timelines(tenant_id,world_id,timeline_id)
    VALUES ('tenant-a','world-other-author','timeline-other-author');
  PERFORM pg_temp.act_as('tenant-a', 'system:world:world-other-author');
  INSERT INTO clockgrove.authoring_workflows(tenant_id,world_id,timeline_id,run_id,request,snapshot)
    VALUES ('tenant-a','world-other-author','timeline-other-author','attack-other-world','{}',
            '{"state":"requested","revision":"0","enteredAt":"0","evidence":{}}');
  IF (SELECT count(*) FROM clockgrove.authoring_workflows WHERE run_id='attack-other-world') <> 1 THEN
    RAISE EXCEPTION 'cross-world attack requires a retained run';
  END IF;
  PERFORM pg_temp.act_as('tenant-a', 'principal-a');
  IF EXISTS (SELECT FROM clockgrove.authoring_workflows WHERE run_id='attack-other-world') THEN
    RAISE EXCEPTION 'cross-world ordinary author read workflow';
  END IF;
END;
$$;
ROLLBACK;

-- Future membership grants do not authorize cursor access before commitment.
RESET ROLE;
BEGIN;
SET LOCAL ROLE clockgrove_runtime;
SELECT pg_temp.act_as('tenant-a','principal-later');
DO $$ BEGIN
 IF clockgrove.feed_cursor_owner('tenant-a','world-a','timeline-a','principal-later') THEN
   RAISE EXCEPTION 'future membership owns cursor';
 END IF;
 IF EXISTS (SELECT 1 FROM clockgrove.member_feed_cursors) THEN
   RAISE EXCEPTION 'future membership reads cursor';
 END IF;
 UPDATE clockgrove.member_feed_cursors SET journal_position=11;
 IF FOUND THEN RAISE EXCEPTION 'future membership advances cursor'; END IF;
 BEGIN
   INSERT INTO clockgrove.member_feed_cursors
    VALUES ('tenant-a','world-a','timeline-a','principal-later',10);
   RAISE EXCEPTION 'future membership inserts cursor';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;
ROLLBACK;

-- A copied branch membership cannot bypass the physical fork's pinned/current authority.
BEGIN;
SET LOCAL ROLE clockgrove_runtime;
SELECT pg_temp.act_as('tenant-a','principal-a');
INSERT INTO clockgrove.command_receipts
 SELECT (jsonb_populate_record(NULL::clockgrove.command_receipts,to_jsonb(r) ||
   '{"command_id":"trusted:fork:cursor-physical","status":"pending","authority_decision_id":null,"committed_at":null}')).*
 FROM clockgrove.command_receipts r WHERE tenant_id='tenant-a' AND command_id='trusted:fork:fork-a';
INSERT INTO clockgrove.authority_decisions
 SELECT (jsonb_populate_record(NULL::clockgrove.authority_decisions,to_jsonb(d) ||
   '{"authority_decision_id":"authority:cursor-physical","command_id":"trusted:fork:cursor-physical"}')).*
 FROM clockgrove.authority_decisions d WHERE tenant_id='tenant-a' AND command_id='trusted:fork:fork-a';
INSERT INTO clockgrove.timelines (tenant_id,world_id,timeline_id,kind,parent_timeline_id)
 VALUES ('tenant-a','world-a','cursor-physical','branch','timeline-a');
INSERT INTO clockgrove.fork_manifests
 (tenant_id,world_id,parent_timeline_id,branch_timeline_id,fork_request_id,command_id,
 schema_version,manifest,manifest_hash,barrier_pause_ms,barrier_snapshot,principal_id,authority_decision_id)
 VALUES ('tenant-a','world-a','timeline-a','cursor-physical','cursor-physical','trusted:fork:cursor-physical',
 1,jsonb_build_object('physicalMembershipHash',clockgrove.fork_member_hash('tenant-a','world-a','timeline-a')),
 repeat('c',64),0,pg_current_snapshot(),'principal-a','authority:cursor-physical');
SELECT clockgrove_test.cursor_authority('copy');
DO $$ BEGIN
 IF current_user <> 'clockgrove_runtime' THEN RAISE EXCEPTION 'cursor attack login is privileged'; END IF;
 IF NOT clockgrove.feed_cursor_owner('tenant-a','world-a','cursor-physical','principal-a')
 OR NOT clockgrove.summary_event_observable('tenant-a','world-a','cursor-physical','space-a') THEN
   RAISE EXCEPTION 'physical fork observer refused before authority loss';
 END IF;
 INSERT INTO clockgrove.member_feed_cursors VALUES ('tenant-a','world-a','cursor-physical','principal-a',1);
 INSERT INTO clockgrove.player_history
   (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
   VALUES ('tenant-a','world-a','cursor-physical','principal-a','mine','space-a',1,'{}');
 IF NOT EXISTS (SELECT FROM clockgrove.player_history WHERE act_id='mine') THEN
   RAISE EXCEPTION 'player cannot read own receipt';
 END IF;
END $$;
DO $$
DECLARE attack text;
BEGIN
 FOREACH attack IN ARRAY ARRAY['other','revoked'] LOOP
   IF attack='other' THEN
     PERFORM pg_temp.act_as('tenant-a','principal-b');
   ELSE
     PERFORM pg_temp.act_as('tenant-a','principal-a');
     PERFORM clockgrove_test.cursor_authority('revoked');
   END IF;
   IF EXISTS (SELECT FROM clockgrove.player_history WHERE act_id='mine') THEN
     RAISE EXCEPTION 'private receipt readable by % principal',attack;
   END IF;
   BEGIN
     INSERT INTO clockgrove.player_history
       (tenant_id,world_id,timeline_id,principal_id,act_id,partition_id,through_sequence,summary)
       VALUES ('tenant-a','world-a','cursor-physical','principal-a','forged','space-a',2,'{}');
     RAISE EXCEPTION 'receipt forged by % principal',attack;
   EXCEPTION WHEN insufficient_privilege THEN NULL;
   END;
 END LOOP;
 FOREACH attack IN ARRAY ARRAY['grant','privacy','revoked','banned','identity'] LOOP
   PERFORM clockgrove_test.cursor_authority(attack);
   IF clockgrove.feed_cursor_owner('tenant-a','world-a','cursor-physical','principal-a')
   OR clockgrove.summary_event_observable('tenant-a','world-a','cursor-physical','space-a')
   OR EXISTS (SELECT 1 FROM clockgrove.member_feed_cursors WHERE timeline_id='cursor-physical') THEN
     RAISE EXCEPTION 'copied membership bypassed physical fork %',attack;
   END IF;
   UPDATE clockgrove.member_feed_cursors SET journal_position=2 WHERE timeline_id='cursor-physical';
   IF FOUND THEN RAISE EXCEPTION 'physical fork cursor advanced after %',attack; END IF;
 END LOOP;
END $$;
ROLLBACK;

-- A future transaction ID cannot poison a member's monotone cursor.
RESET ROLE;
BEGIN;
SET LOCAL ROLE clockgrove_runtime;
SELECT pg_temp.act_as('tenant-a','principal-a');
DO $$
DECLARE future xid8 := (pg_current_xact_id()::text::numeric+1)::text::xid8;
BEGIN
 BEGIN
   INSERT INTO clockgrove.member_feed_cursors
    (tenant_id,world_id,timeline_id,principal_id,journal_position,transaction_id)
    VALUES ('tenant-a','world-a','branch-a','principal-a',1,future);
   RAISE EXCEPTION 'cursor accepted future insert';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
   UPDATE clockgrove.member_feed_cursors SET transaction_id=future WHERE timeline_id='timeline-a';
   RAISE EXCEPTION 'cursor accepted future update';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 IF (SELECT transaction_id FROM clockgrove.member_feed_cursors WHERE timeline_id='timeline-a') <> '0'::xid8 THEN
   RAISE EXCEPTION 'future cursor attack changed progress';
 END IF;
END $$;
ROLLBACK;

-- Feed progress belongs to the caller, independently of another member's progress.
RESET ROLE;
BEGIN;
SET LOCAL ROLE clockgrove_runtime;
SELECT set_config('app.tenant_id','tenant-a',true);
SELECT set_config('app.principal_id','principal-a',true);
DO $$
BEGIN
 IF EXISTS (SELECT FROM clockgrove.my_player_mutes('tenant-a','world-a'))
    OR EXISTS (SELECT FROM clockgrove.my_player_mutes('tenant-b','world-b')) THEN
   RAISE EXCEPTION 'player read another listener preferences';
 END IF;
 IF EXISTS (SELECT 1 FROM clockgrove.member_feed_cursors WHERE principal_id='cursor-peer') THEN
   RAISE EXCEPTION 'member read another member cursor';
 END IF;
 UPDATE clockgrove.member_feed_cursors SET journal_position=99 WHERE principal_id='cursor-peer';
 IF FOUND THEN RAISE EXCEPTION 'member advanced another member cursor'; END IF;
 BEGIN
   INSERT INTO clockgrove.member_feed_cursors VALUES ('tenant-a','world-a','timeline-a','cursor-peer',99);
   RAISE EXCEPTION 'member inserted another member cursor';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 UPDATE clockgrove.member_feed_cursors SET journal_position=5 WHERE principal_id='principal-a';
 UPDATE clockgrove.member_feed_cursors SET journal_position=3 WHERE principal_id='principal-a';
 IF (SELECT journal_position FROM clockgrove.member_feed_cursors WHERE principal_id='principal-a') <> 5 THEN
   RAISE EXCEPTION 'cursor moved backwards';
 END IF;
 INSERT INTO clockgrove.member_feed_cursors VALUES ('tenant-a','world-a','branch-a','principal-a',2);
 IF (SELECT journal_position FROM clockgrove.member_feed_cursors WHERE timeline_id='branch-a') <> 2
 OR (SELECT journal_position FROM clockgrove.member_feed_cursors WHERE timeline_id='timeline-a') <> 5 THEN
   RAISE EXCEPTION 'branch cursor shares live progress';
 END IF;
 IF EXISTS (SELECT 1 FROM clockgrove.member_feed_cursors WHERE tenant_id='tenant-b' OR world_id='cursor-other-world') THEN
   RAISE EXCEPTION 'cursor crossed world or tenant';
 END IF;
END $$;
SELECT pg_temp.act_as('tenant-a','cursor-peer');
DO $$ BEGIN
 IF (SELECT journal_position FROM clockgrove.member_feed_cursors WHERE principal_id='cursor-peer') <> 42 THEN
   RAISE EXCEPTION 'peer cursor changed';
 END IF;
END $$;
ROLLBACK;
SET ROLE clockgrove_runtime;

-- A media item belongs to its sender: another principal of the tenant, or the same principal in
-- another tenant, reads, inserts and deletes none of it, and no one rewrites an item.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
DECLARE
  statement text;
  affected bigint;
BEGIN
  IF EXISTS (SELECT FROM clockgrove.media_search_due('tenant-a','world-a',gen_random_uuid(),20)) THEN
    RAISE EXCEPTION 'sender claimed system media search work';
  END IF;
  IF (SELECT array_agg(item_id) FROM clockgrove.media_items)
     IS DISTINCT FROM ARRAY['00000000-0000-4000-8000-00000000000a'] THEN
    RAISE EXCEPTION 'sender read media items not their own';
  END IF;
  DELETE FROM clockgrove.media_items WHERE principal_id <> 'principal-a' OR tenant_id <> 'tenant-a';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'sender deleted % foreign media items', affected; END IF;
  FOREACH statement IN ARRAY ARRAY[
    $q$SELECT * FROM clockgrove.media_search_items$q$,
    $q$DELETE FROM clockgrove.media_search_items$q$,
    $q$INSERT INTO clockgrove.media_items (tenant_id, world_id, item_id, principal_id, kind, state, words) VALUES ('tenant-a', 'world-a', '00000000-0000-4000-8000-0000000000f1', 'cursor-peer', 'photo', 'kept', 'forged')$q$,
    $q$INSERT INTO clockgrove.media_items (tenant_id, world_id, item_id, principal_id, kind, state, words) VALUES ('tenant-b', 'world-b', '00000000-0000-4000-8000-0000000000f2', 'principal-a', 'photo', 'kept', 'forged')$q$,
    $q$UPDATE clockgrove.media_items SET words = 'rewritten'$q$,
    $q$UPDATE clockgrove.media_items SET principal_id = 'cursor-peer'$q$,
    $q$TRUNCATE clockgrove.media_items$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'media statement was allowed: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  INSERT INTO clockgrove.media_items (tenant_id, world_id, item_id, principal_id, kind, state, words)
    VALUES ('tenant-a', 'world-a', '00000000-0000-4000-8000-0000000000a3', 'principal-a', 'sound', 'erased', NULL);
  DELETE FROM clockgrove.media_items;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 2 THEN RAISE EXCEPTION 'sender deleted % of their 2 media items', affected; END IF;
END $$;
SELECT pg_temp.act_as('tenant-b', 'principal-a');
DO $$
DECLARE
  affected bigint;
BEGIN
  IF EXISTS (SELECT FROM clockgrove.media_items) THEN
    RAISE EXCEPTION 'a principal read media items across tenants';
  END IF;
  DELETE FROM clockgrove.media_items;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'a principal deleted media items across tenants'; END IF;
END $$;
SELECT pg_temp.act_as('tenant-a', 'cursor-peer');
DO $$ BEGIN
  IF (SELECT count(*) FROM clockgrove.media_items) <> 1 THEN
    RAISE EXCEPTION 'peer media item changed';
  END IF;
END $$;
SELECT pg_temp.act_as('tenant-b', 'principal-b');
DO $$ BEGIN
  IF (SELECT count(*) FROM clockgrove.media_items) <> 1 THEN
    RAISE EXCEPTION 'another tenant''s media item changed';
  END IF;
END $$;
ROLLBACK;

-- A player's yes and uploads are theirs alone: another principal of the tenant, or the same
-- principal in another tenant, reads, inserts and deletes none of them, and no one rewrites one. The
-- room count names only counts, and only to a caller with the tenant's runtime context.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
DECLARE
  statement text;
  affected bigint;
  room jsonb;
BEGIN
  IF (SELECT array_agg(principal_id) FROM clockgrove.media_consents)
     IS DISTINCT FROM ARRAY['principal-a'] THEN
    RAISE EXCEPTION 'player read media consents not their own';
  END IF;
  IF (SELECT array_agg(upload_id) FROM clockgrove.media_uploads)
     IS DISTINCT FROM ARRAY['00000000-0000-4000-8000-0000000000c1'] THEN
    RAISE EXCEPTION 'player read media uploads not their own';
  END IF;
  room := clockgrove.media_room('tenant-a', 'world-a', 'photo');
  IF room IS DISTINCT FROM '{"muted": false, "mine": 2, "world": 3}'::jsonb THEN
    RAISE EXCEPTION 'media room counted %', room;
  END IF;
  IF clockgrove.media_room('tenant-b', 'world-b', 'sound') IS NOT NULL THEN
    RAISE EXCEPTION 'media room counted another tenant''s world';
  END IF;
  IF clockgrove.media_file_opens('tenant-a', 'world-a', '00000000-0000-4000-8000-00000000000a', repeat('a',64)) IS NOT TRUE THEN
    RAISE EXCEPTION 'sender may not open their own file';
  END IF;
  IF clockgrove.media_file_opens('tenant-b', 'world-b', '00000000-0000-4000-8000-00000000000a', repeat('a',64)) IS NOT NULL THEN
    RAISE EXCEPTION 'media file asked about across tenants';
  END IF;
  DELETE FROM clockgrove.media_consents WHERE principal_id <> 'principal-a' OR tenant_id <> 'tenant-a';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'player deleted % foreign media consents', affected; END IF;
  DELETE FROM clockgrove.media_uploads WHERE principal_id <> 'principal-a' OR tenant_id <> 'tenant-a';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'player deleted % foreign media uploads', affected; END IF;
  FOREACH statement IN ARRAY ARRAY[
    $q$INSERT INTO clockgrove.media_consents (tenant_id, world_id, principal_id, notice) VALUES ('tenant-a', 'world-a', 'cursor-peer', repeat('0', 64))$q$,
    $q$INSERT INTO clockgrove.media_consents (tenant_id, world_id, principal_id, notice) VALUES ('tenant-b', 'world-b', 'principal-a', repeat('0', 64))$q$,
    $q$INSERT INTO clockgrove.media_uploads (tenant_id, world_id, upload_id, principal_id, kind, state, issued_at, expires_at) VALUES ('tenant-a', 'world-a', '00000000-0000-4000-8000-0000000000f3', 'cursor-peer', 'photo', 'checking', now(), now())$q$,
    $q$UPDATE clockgrove.media_consents SET notice = repeat('1', 64)$q$,
    $q$UPDATE clockgrove.media_uploads SET state = 'unchecked', outcome = 'busy'$q$,
    $q$UPDATE clockgrove.media_uploads SET principal_id = 'cursor-peer'$q$,
    $q$TRUNCATE clockgrove.media_uploads$q$,
    $q$TRUNCATE clockgrove.media_consents$q$
  ] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'media statement was allowed: %', statement USING ERRCODE = 'XX999';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  DELETE FROM clockgrove.media_uploads;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN RAISE EXCEPTION 'player deleted % of their 1 media upload', affected; END IF;
  DELETE FROM clockgrove.media_consents;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN RAISE EXCEPTION 'player deleted % of their 1 media consent', affected; END IF;
END $$;
SELECT pg_temp.act_as('tenant-b', 'principal-a');
DO $$ BEGIN
  IF EXISTS (SELECT FROM clockgrove.media_consents) OR EXISTS (SELECT FROM clockgrove.media_uploads) THEN
    RAISE EXCEPTION 'a principal read media consents or uploads across tenants';
  END IF;
END $$;
SELECT pg_temp.act_as('tenant-a', 'cursor-peer');
DO $$ BEGIN
  IF (SELECT count(*) FROM clockgrove.media_uploads) <> 1 OR (SELECT count(*) FROM clockgrove.media_consents) <> 0 THEN
    RAISE EXCEPTION 'peer media upload changed';
  END IF;
  IF clockgrove.media_file_opens('tenant-a', 'world-a', '00000000-0000-4000-8000-00000000000a', repeat('a',64)) IS NOT FALSE THEN
    RAISE EXCEPTION 'peer may open a file its sender never let finders open';
  END IF;
END $$;
ROLLBACK;

-- Ecology reuses caller-RLS partition hydration and installed resources, following the scoped
-- observation guard. Tenant isolation must hold even when a caller supplies a foreign world.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$
BEGIN
  IF EXISTS (SELECT FROM clockgrove.partition_states
              WHERE tenant_id='tenant-b' AND world_id='world-b' AND space_id='space-b') THEN
    RAISE EXCEPTION 'ecology hydration disclosed another tenant';
  END IF;
  IF EXISTS (SELECT FROM clockgrove_birth.pack_installations installation
               JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
              WHERE installation.tenant_id='tenant-b' AND installation.world_id='world-b') THEN
    RAISE EXCEPTION 'ecology envelope disclosed another tenant';
  END IF;
END $$;
ROLLBACK;

-- Settings reads retain govern/private ceiling and recipient isolation. principal-a governs
-- world-a/timeline-a/space-a and reads its mute there; the same read naming another world, with
-- the timeline and space unchanged, is refused for the world alone.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
SELECT clockgrove_test.settings_authority('governor');
INSERT INTO clockgrove.conversation_participants (tenant_id,session_id,principal_id,persona_id)
  VALUES ('tenant-a','mute-session','principal-a','persona-a');
INSERT INTO clockgrove.conversation_sessions
  (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
  VALUES ('tenant-a','mute-session','world-a','timeline-a','partition-a','space-a','keeper','cognitive');
DO $$
BEGIN
  IF clockgrove.read_actor_mute('world-a','timeline-a','space-a','keeper','') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'settings mute positive control failed';
  END IF;
  BEGIN
    PERFORM clockgrove.read_actor_mute('world-b','timeline-a','space-a','keeper','');
    RAISE EXCEPTION 'settings mute disclosed in a world without govern authority' USING ERRCODE='XX999';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
    WHEN no_data_found THEN RAISE EXCEPTION 'settings mute admitted a governor of another world';
  END;
END $$;
ROLLBACK;

-- Residents history reuses tenant-RLS canonical state, public journal and own session rows.
BEGIN;
SELECT pg_temp.act_as('tenant-a', 'principal-a');
DO $$ BEGIN
 IF EXISTS (SELECT FROM clockgrove.partition_states WHERE tenant_id='tenant-b')
 OR EXISTS (SELECT FROM clockgrove.events WHERE tenant_id='tenant-b')
 OR EXISTS (SELECT FROM clockgrove.conversation_sessions WHERE tenant_id='tenant-b') THEN
   RAISE EXCEPTION 'resident history disclosed a foreign tenant';
 END IF;
END $$;
ROLLBACK;

-- Ecology authenticator reader (separate login).
BEGIN;
SELECT set_config('app.principal_id', 'principal-a', true);
SELECT set_config('app.tenant_id', 'tenant-a', true);
SELECT set_config('app.world_id', 'world-a', true);
SELECT set_config('app.timeline_id', 'timeline-a', true);
SELECT set_config('app.space_id', 'space-a', true);
-- The real authenticator's PostgreSqlWorldAuthorizationReader reads this forced-RLS membership.
DO $$
DECLARE scope text[];
BEGIN
  IF (SELECT count(*) FROM clockgrove.world_memberships) <> 1 THEN
    RAISE EXCEPTION 'ecology membership fixture is not observable';
  END IF;
  FOREACH scope SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-b','world-b','timeline-b','space-b'],
    ARRAY['tenant-a','world-b','timeline-a','space-a'],
    ARRAY['tenant-a','world-a','timeline-b','space-a'],
    ARRAY['tenant-a','world-a','timeline-a','space-b']
  ] LOOP
    PERFORM set_config('app.tenant_id',scope[1],true),set_config('app.world_id',scope[2],true),
      set_config('app.timeline_id',scope[3],true),set_config('app.space_id',scope[4],true);
    IF EXISTS (SELECT FROM clockgrove.world_memberships) THEN
      RAISE EXCEPTION 'ecology authenticator disclosed a foreign scope';
    END IF;
  END LOOP;
END $$;
ROLLBACK;

-- Residents history authenticator reader (separate login).
BEGIN;
SELECT set_config('app.principal_id', 'principal-a', true);
SELECT set_config('app.tenant_id', 'tenant-a', true);
SELECT set_config('app.world_id', 'world-a', true);
SELECT set_config('app.timeline_id', 'timeline-a', true);
SELECT set_config('app.space_id', 'space-a', true);
-- The real authenticator's PostgreSqlWorldAuthorizationReader reads this forced-RLS membership.
DO $$
DECLARE scope text[];
BEGIN
  IF (SELECT count(*) FROM clockgrove.world_memberships) <> 1 THEN
    RAISE EXCEPTION 'resident history membership fixture is not observable';
  END IF;
  FOREACH scope SLICE 1 IN ARRAY ARRAY[
    ARRAY['tenant-b','world-b','timeline-b','space-b'],
    ARRAY['tenant-a','world-b','timeline-a','space-a'],
    ARRAY['tenant-a','world-a','timeline-b','space-a'],
    ARRAY['tenant-a','world-a','timeline-a','space-b']
  ] LOOP
    PERFORM set_config('app.tenant_id',scope[1],true),set_config('app.world_id',scope[2],true),
      set_config('app.timeline_id',scope[3],true),set_config('app.space_id',scope[4],true);
    IF EXISTS (SELECT FROM clockgrove.world_memberships) THEN
      RAISE EXCEPTION 'resident history authenticator disclosed a foreign scope';
    END IF;
  END LOOP;
END $$;
ROLLBACK;

-- World authority reader: a membership committed in the future (seed.sql's principal-later) is no
-- authority yet, the time rule every database authority function applies (#1204).
BEGIN;
SELECT set_config('app.principal_id', 'principal-later', true);
SELECT set_config('app.tenant_id', 'tenant-a', true);
SELECT set_config('app.world_id', 'world-a', true);
SELECT set_config('app.timeline_id', 'timeline-a', true);
SELECT set_config('app.space_id', 'space-a', true);
DO $$
BEGIN
  IF EXISTS (SELECT FROM clockgrove.world_memberships) THEN
    RAISE EXCEPTION 'world authority reader admitted a membership committed in the future';
  END IF;
END $$;
ROLLBACK;
