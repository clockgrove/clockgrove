-- Private worlds (issue 2164): one stored pack, many kept worlds, expiry by the operator's rule.
SET check_function_bodies = false;

ALTER FUNCTION clockgrove.project_world_graph(text, text, text, jsonb) RENAME TO write_world_graph;
CREATE FUNCTION clockgrove.project_world_graph(p_tenant_id text, p_world_id text, p_timeline_id text, p_batch jsonb) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM clockgrove.ensure_world_graph(p_tenant_id, p_world_id);
  RETURN clockgrove.write_world_graph(p_tenant_id, p_world_id, p_timeline_id, p_batch);
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.project_world_graph(text, text, text, jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.project_world_graph(text, text, text, jsonb) TO clockgrove_runtime;

-- Private worlds (issue 2164): many worlds of one stored pack, each kept for one person until nobody
-- has played it for as long as its operator's rule allows.

-- A pack version's birth, stored once for every world born from it: the birth state, and the batch
-- that places it in the world graph, under the pack's own identity.
CREATE TABLE clockgrove_birth.pack_births (
  tenant_id text NOT NULL,
  pack_id text NOT NULL,
  pack_version text NOT NULL,
  birth jsonb NOT NULL,
  graph jsonb NOT NULL,
  genesis_event_id text NOT NULL,
  PRIMARY KEY (tenant_id, pack_id, pack_version),
  FOREIGN KEY (tenant_id, pack_id, pack_version) REFERENCES clockgrove_birth.pack_artifacts
);
ALTER TABLE clockgrove_birth.pack_births ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.pack_births FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON clockgrove_birth.pack_births
  USING (clockgrove.has_runtime_context(tenant_id)) WITH CHECK (clockgrove.has_runtime_context(tenant_id));
CREATE TRIGGER pack_births_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove_birth.pack_births
  FOR EACH ROW EXECUTE FUNCTION clockgrove_birth.reject_mutation();
CREATE TRIGGER pack_births_immutable_truncate BEFORE TRUNCATE ON clockgrove_birth.pack_births
  FOR EACH STATEMENT EXECUTE FUNCTION clockgrove_birth.reject_mutation();
GRANT SELECT, INSERT ON clockgrove_birth.pack_births TO clockgrove_runtime;

-- Set when the world's birth is its pack's shared one under other IDs, which derive from this key.
-- Such a world has no rows of its own in the other birth state tables.
ALTER TABLE clockgrove_birth.world_birth_states ADD COLUMN birth_key text
  CONSTRAINT world_birth_states_birth_key_check CHECK (birth_key ~ '^[0-9a-f]{64}$');

-- The operator's rule for the tenant's kept worlds. No row: nobody may start one. The idle days
-- default to what private games have (apps/runtime/src/private-game-store.ts).
CREATE TABLE clockgrove_birth.world_start_rules (
  tenant_id text PRIMARY KEY REFERENCES clockgrove.tenants,
  worlds_per_person integer NOT NULL CHECK (worlds_per_person >= 0),
  guest_idle_days integer NOT NULL DEFAULT 14 CHECK (guest_idle_days BETWEEN 1 AND 36500),
  person_idle_days integer NOT NULL DEFAULT 365 CHECK (person_idle_days BETWEEN 1 AND 36500)
);
ALTER TABLE clockgrove_birth.world_start_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.world_start_rules FORCE ROW LEVEL SECURITY;

-- One row per kept world. `played_at` is the last play known; expiry looks for later acts itself.
-- `expiring` is only ever true inside the transaction that deletes the world.
CREATE TABLE clockgrove_birth.kept_worlds (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  person_id text NOT NULL,
  guest boolean NOT NULL,
  waiting boolean NOT NULL DEFAULT false,
  played_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expiring boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, world_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove_birth.kept_worlds ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.kept_worlds FORCE ROW LEVEL SECURITY;
CREATE INDEX kept_worlds_person_idx ON clockgrove_birth.kept_worlds (tenant_id, person_id);
CREATE INDEX kept_worlds_idle_idx ON clockgrove_birth.kept_worlds (played_at) WHERE NOT waiting;

-- The bucket objects expired worlds stored, one row per world and object, until `take_expired_object`.
CREATE TABLE clockgrove_birth.expired_objects (
  tenant_id text NOT NULL REFERENCES clockgrove.tenants,
  removal_id uuid NOT NULL DEFAULT gen_random_uuid(),
  storage_key text NOT NULL,
  expired_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, removal_id)
);
ALTER TABLE clockgrove_birth.expired_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.expired_objects FORCE ROW LEVEL SECURITY;
CREATE INDEX expired_objects_oldest_idx ON clockgrove_birth.expired_objects (expired_at);

-- Expiry finds a world's receipts and decisions by these; the other tables lead with the world or
-- hang from one that does.
CREATE INDEX command_receipts_world_idx ON clockgrove.command_receipts (tenant_id, (target_address ->> 'worldId'));
CREATE INDEX authority_decisions_world_idx ON clockgrove.authority_decisions (tenant_id, world_id);
-- An object's key is its content's, so worlds may share one: which artifacts still name it.
CREATE INDEX artifact_references_stored_idx ON clockgrove.artifact_references (tenant_id, storage_key)
  WHERE storage_key IS NOT NULL;
-- A deleted event, decision or receipt is looked for in each table that may cite it. These have a row
-- for each act or each graph change, so without an index every deleted row would read them whole.
CREATE INDEX graph_nodes_event_idx ON clockgrove.graph_nodes (tenant_id, first_event_id);
CREATE INDEX graph_edges_source_idx ON clockgrove.graph_edges (tenant_id, source_event_id);
CREATE INDEX graph_edges_ended_idx ON clockgrove.graph_edges (tenant_id, ended_by_event_id) WHERE ended_by_event_id IS NOT NULL;
CREATE INDEX graph_edges_superseded_idx ON clockgrove.graph_edges (tenant_id, superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX cognitive_events_decision_idx ON clockgrove.cognitive_events (tenant_id, authority_decision_id);
CREATE INDEX decision_cognition_reads_decision_idx ON clockgrove.decision_cognition_reads (tenant_id, authority_decision_id);
CREATE INDEX decision_utility_inputs_decision_idx ON clockgrove.decision_utility_inputs (tenant_id, authority_decision_id);

-- The rule is set by an owner of a town world, never by the owner of a kept one.
CREATE FUNCTION clockgrove.configure_world_starts(t text, w text, worlds integer, guest_days integer, person_days integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR NOT clockgrove.world_is_ready(t, w)
    OR EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id, k.world_id) = (t, w))
    OR NOT EXISTS (
      SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
      WHERE m.tenant_id = t AND m.world_id = w AND l.kind = 'live' AND l.state = 'active'
        AND m.principal_id = clockgrove.runtime_principal_id() AND m.principal_id NOT LIKE 'system:%'
        AND 'owner' = ANY (m.roles) AND NOT ('actor' = ANY (m.roles)) AND clockgrove.membership_in_force(m)
      FOR SHARE OF m
    ) THEN
    RAISE EXCEPTION 'world start rule refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person, guest_idle_days, person_idle_days)
    VALUES (t, worlds, coalesce(guest_days, 14), coalesce(person_days, 365))
    ON CONFLICT (tenant_id) DO UPDATE SET worlds_per_person = excluded.worlds_per_person,
      guest_idle_days = excluded.guest_idle_days, person_idle_days = excluded.person_idle_days;
END $$;
REVOKE ALL ON FUNCTION clockgrove.configure_world_starts(text,text,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.configure_world_starts(text,text,integer,integer,integer) TO clockgrove_runtime;

-- Admits one start and makes its world and timeline, which the caller's transaction then fills.
-- The lock makes a person's starts take turns, so two at once cannot both take the last place.
CREATE FUNCTION clockgrove.admit_world(t text, w text, tl text, case_ text, request text, person text, is_guest boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  stored text;
  allowed integer;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN
    RAISE EXCEPTION 'world start refused' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('kept-worlds/' || t || '/' || person, 2164));
  SELECT c.request_hash INTO stored FROM clockgrove_birth.provisioning_cases c
   WHERE (c.tenant_id, c.case_id) = (t, case_);
  IF FOUND THEN RETURN CASE WHEN stored = request THEN 'started' ELSE 'conflict' END; END IF;
  SELECT r.worlds_per_person INTO allowed FROM clockgrove_birth.world_start_rules r WHERE r.tenant_id = t;
  IF NOT FOUND THEN RETURN 'no-rule'; END IF;
  IF (SELECT count(*) FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id, k.person_id) = (t, person)) >= allowed THEN
    RETURN 'limit';
  END IF;
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES (t, w, 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES (t, w, tl);
  INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest) VALUES (t, w, person, is_guest);
  RETURN 'admitted';
END $$;
REVOKE ALL ON FUNCTION clockgrove.admit_world(text,text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.admit_world(text,text,text,text,text,text,boolean) TO clockgrove_runtime;

-- A player read or acted, and whether a game there now waits on a player. False: no such kept world.
CREATE FUNCTION clockgrove.mark_world_played(t text, w text, is_waiting boolean) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH marked AS (
    UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp(), waiting = is_waiting
     WHERE clockgrove.has_runtime_context(t) AND (k.tenant_id, k.world_id) = (t, w) RETURNING 1)
  SELECT EXISTS (SELECT FROM marked)
$$;
REVOKE ALL ON FUNCTION clockgrove.mark_world_played(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.mark_world_played(text,text,boolean) TO clockgrove_runtime;

-- The birth graph of a world that nobody has asked its graph of yet, with its root timeline.
CREATE FUNCTION clockgrove.pending_birth_graph(t text, w text)
RETURNS TABLE(timeline_id text, graph jsonb, genesis_event_id text)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 1 SET search_path TO pg_catalog AS $$
  SELECT b.timeline_id, p.graph, p.genesis_event_id
    FROM clockgrove_birth.world_birth_states b
    JOIN clockgrove_birth.pack_births p USING (tenant_id, pack_id, pack_version)
   WHERE b.tenant_id = t AND b.world_id = w AND b.birth_key IS NOT NULL
     AND clockgrove.has_runtime_context(t)
     AND NOT EXISTS (SELECT FROM clockgrove.graph_nodes n
       WHERE (n.tenant_id, n.world_id, n.timeline_id) = (b.tenant_id, b.world_id, b.timeline_id))
$$;
REVOKE ALL ON FUNCTION clockgrove.pending_birth_graph(text,text) FROM PUBLIC;

-- Writes a world's birth graph the first time its graph is read or added to, as the world's system
-- principal. Only the genesis event's ID differs between a pack's worlds.
CREATE FUNCTION clockgrove.ensure_world_graph(t text, w text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  pending record;
  born text;
  principal text := current_setting('app.principal_id', true);
  ceiling text := current_setting('app.privacy_ceiling', true);
BEGIN
  IF NOT EXISTS (SELECT FROM clockgrove.pending_birth_graph(t, w)) THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('birth-graph/' || t || '/' || w, 2164));
  SELECT * INTO pending FROM clockgrove.pending_birth_graph(t, w);
  IF NOT FOUND THEN RETURN; END IF;
  SELECT e.event_id INTO STRICT born FROM clockgrove.events e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'WorldGenesisCreated';
  PERFORM set_config('app.principal_id', 'system:world:' || w, true),
          set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["public_scene"]}', true);
  PERFORM clockgrove.write_world_graph(t, w, pending.timeline_id,
    replace(pending.graph::text, pending.genesis_event_id, born)::jsonb);
  PERFORM set_config('app.principal_id', principal, true), set_config('app.privacy_ceiling', ceiling, true);
END $$;
REVOKE ALL ON FUNCTION clockgrove.ensure_world_graph(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.ensure_world_graph(text,text) TO clockgrove_runtime;

-- Whether this is the schema owner's own deletion of expired worlds, the one a delete guard lets by.
-- `t` is the deleted row's tenant, or NULL from a guard on the whole statement, which has no row.
CREATE FUNCTION clockgrove.expiring_worlds(t text) RETURNS boolean
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT CASE WHEN current_user = pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname = 'clockgrove'))
    THEN EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.expiring AND (t IS NULL OR k.tenant_id = t)) ELSE false END
$$;
REVOKE ALL ON FUNCTION clockgrove.expiring_worlds(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.expiring_worlds(text) TO clockgrove_runtime;

-- Deletes every row of the named worlds of one tenant, in one statement, so foreign keys are checked
-- once all are gone and no order is needed. It covers each table that names the world, that names only
-- its timeline, or that hangs from one of those by a required foreign key; `pnpm run db:verify` names
-- any the catalog has and this list lacks. The world's `kept_worlds` row goes with it.
CREATE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  WITH d1 AS (DELETE FROM clockgrove.actor_activation_policies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d2 AS (DELETE FROM clockgrove.actor_activations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d3 AS (DELETE FROM clockgrove.actor_beliefs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d4 AS (DELETE FROM clockgrove.actor_document_versions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d5 AS (DELETE FROM clockgrove.actor_documents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d6 AS (DELETE FROM clockgrove.actor_mute_changes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d7 AS (DELETE FROM clockgrove.actor_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d8 AS (DELETE FROM clockgrove.actor_policy_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d9 AS (DELETE FROM clockgrove.actor_policy_retirements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d10 AS (DELETE FROM clockgrove.actor_process_segments WHERE tenant_id = t AND process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed))),
  d11 AS (DELETE FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d12 AS (DELETE FROM clockgrove.actor_relationships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d13 AS (DELETE FROM clockgrove.actor_reply_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d14 AS (DELETE FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d15 AS (DELETE FROM clockgrove.artifact_data_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d16 AS (DELETE FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)),
  d17 AS (DELETE FROM clockgrove.artifact_tombstones WHERE tenant_id = t AND world_id = ANY (doomed)),
  d18 AS (DELETE FROM clockgrove.authoring_workflow_events WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d19 AS (DELETE FROM clockgrove.authoring_workflow_transitions WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed))),
  d20 AS (DELETE FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d21 AS (DELETE FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d22 AS (DELETE FROM clockgrove.changeset_applications WHERE tenant_id = t AND (branch_timeline_id, changeset_id) IN (SELECT branch_timeline_id, changeset_id FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed))),
  d23 AS (DELETE FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d24 AS (DELETE FROM clockgrove.channel_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d25 AS (DELETE FROM clockgrove.clock_admissions WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d26 AS (DELETE FROM clockgrove.cognitive_embeddings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d27 AS (DELETE FROM clockgrove.cognitive_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d28 AS (DELETE FROM clockgrove.cognitive_search WHERE tenant_id = t AND world_id = ANY (doomed)),
  d29 AS (DELETE FROM clockgrove.command_receipts WHERE tenant_id = t AND target_address ->> 'worldId' = ANY (doomed)),
  d30 AS (DELETE FROM clockgrove.compiled_policy_artifacts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d31 AS (DELETE FROM clockgrove.consolidation_jobs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d32 AS (DELETE FROM clockgrove.consolidation_wake_inputs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d33 AS (DELETE FROM clockgrove.context_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d34 AS (DELETE FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d35 AS (DELETE FROM clockgrove.conversation_participants WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d36 AS (DELETE FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d37 AS (DELETE FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d38 AS (DELETE FROM clockgrove.conversation_turns WHERE tenant_id = t AND (session_id, input_sequence) IN (SELECT session_id, sequence FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)))),
  d39 AS (DELETE FROM clockgrove.decision_call_recoveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d40 AS (DELETE FROM clockgrove.decision_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d41 AS (DELETE FROM clockgrove.decision_cognition_reads WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d42 AS (DELETE FROM clockgrove.decision_utility_inputs WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d43 AS (DELETE FROM clockgrove.deliveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d44 AS (DELETE FROM clockgrove.delivery_consent WHERE tenant_id = t AND world_id = ANY (doomed)),
  d45 AS (DELETE FROM clockgrove.delivery_sink_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d46 AS (DELETE FROM clockgrove.document_change_sets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70 AS (DELETE FROM clockgrove.inspector_accesses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_desk_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_desk_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_desk_tickets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d83 AS (DELETE FROM clockgrove.member_feed_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d84 AS (DELETE FROM clockgrove.model_breaker_transitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d85 AS (DELETE FROM clockgrove.model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d86 AS (DELETE FROM clockgrove.model_delivery_heads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d87 AS (DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id = t AND world_id = ANY (doomed)),
  d88 AS (DELETE FROM clockgrove.moderation_case_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d89 AS (DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id = t AND world_id = ANY (doomed)),
  d90 AS (DELETE FROM clockgrove.moderation_case_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d91 AS (DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d92 AS (DELETE FROM clockgrove.moderation_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d93 AS (DELETE FROM clockgrove.moderation_eval_label_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d94 AS (DELETE FROM clockgrove.moderation_eval_labels WHERE tenant_id = t AND world_id = ANY (doomed)),
  d95 AS (DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id = t AND world_id = ANY (doomed)),
  d96 AS (DELETE FROM clockgrove.moderation_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97 AS (DELETE FROM clockgrove.offer_presentations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d98 AS (DELETE FROM clockgrove.partition_cognition WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d99 AS (DELETE FROM clockgrove.partition_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d100 AS (DELETE FROM clockgrove.partition_state_rows WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d101 AS (DELETE FROM clockgrove.partition_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d102 AS (DELETE FROM clockgrove.perception_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d103 AS (DELETE FROM clockgrove.pilot_turn_budgets WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d104 AS (DELETE FROM clockgrove.pilot_world_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d105 AS (DELETE FROM clockgrove.preview_activity_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d106 AS (DELETE FROM clockgrove.preview_installation_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d107 AS (DELETE FROM clockgrove.preview_model_binding_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d108 AS (DELETE FROM clockgrove.principal_sanction_journal WHERE tenant_id = t AND world_id = ANY (doomed)),
  d109 AS (DELETE FROM clockgrove.principal_sanction_statements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d110 AS (DELETE FROM clockgrove.principal_sanctions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d111 AS (DELETE FROM clockgrove.promotions WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d112 AS (DELETE FROM clockgrove.referee_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d113 AS (DELETE FROM clockgrove.rerun_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d114 AS (DELETE FROM clockgrove.retrieval_cache WHERE tenant_id = t AND world_id = ANY (doomed)),
  d115 AS (DELETE FROM clockgrove.rule_firings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d116 AS (DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d117 AS (DELETE FROM clockgrove.run_steps WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed))),
  d118 AS (DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d119 AS (DELETE FROM clockgrove.snapshot_cognition WHERE tenant_id = t AND snapshot_id IN (SELECT snapshot_id FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed))),
  d120 AS (DELETE FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed)),
  d121 AS (DELETE FROM clockgrove.streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d122 AS (DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND system_world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;
REVOKE ALL ON FUNCTION clockgrove.delete_kept_worlds(text,text[]) FROM PUBLIC;

-- Deletes up to `p_limit` kept worlds idle for longer than the operator's rule allows; returns how
-- many. A world whose game waits on a player is never idle. One with a moderation case or a sanction
-- stays until moderation retention has removed that record. The decision and the deletion are one
-- transaction, so a world is playable until it is gone; what it stored in the bucket is listed in
-- `expired_objects` for the sweep that follows.
CREATE FUNCTION clockgrove.expire_idle_worlds(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  due record;
  played timestamptz;
  gone integer := 0;
BEGIN
  FOR due IN
    SELECT k.tenant_id AS t, k.world_id AS w, k.played_at, idle.since
      FROM clockgrove_birth.kept_worlds k JOIN clockgrove_birth.world_start_rules r USING (tenant_id)
     CROSS JOIN LATERAL (SELECT statement_timestamp()
       - make_interval(days => CASE WHEN k.guest THEN r.guest_idle_days ELSE r.person_idle_days END) AS since) idle
     WHERE NOT k.waiting AND k.played_at <= idle.since
       AND NOT EXISTS (SELECT FROM clockgrove.moderation_cases m WHERE (m.tenant_id, m.world_id) = (k.tenant_id, k.world_id))
       AND NOT EXISTS (SELECT FROM clockgrove.principal_sanction_journal s WHERE (s.tenant_id, s.world_id) = (k.tenant_id, k.world_id))
     ORDER BY k.played_at LIMIT greatest(p_limit, 0) FOR UPDATE OF k SKIP LOCKED
  LOOP
    -- An act in flight holds its partition: wait for it, then look for play since the last known: an act
    -- by anyone but the world itself, its birth aside.
    PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id, p.world_id) = (due.t, due.w)
      ORDER BY p.timeline_id, p.partition_id FOR UPDATE;
    SELECT max(d.decided_at) INTO played FROM clockgrove.authority_decisions d
     WHERE d.tenant_id = due.t AND d.world_id = due.w AND d.outcome = 'allow'
       AND d.inputs ->> 'principalId' IS DISTINCT FROM 'system:world:' || due.w
       AND NOT EXISTS (SELECT FROM clockgrove.events e WHERE (e.tenant_id, e.command_id) = (d.tenant_id, d.command_id)
         AND e.event_type = 'WorldGenesisCreated');
    IF played > due.played_at THEN
      UPDATE clockgrove_birth.kept_worlds k SET played_at = played WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
    END IF;
    CONTINUE WHEN played > due.since;
    INSERT INTO clockgrove_birth.expired_objects (tenant_id, storage_key)
      SELECT DISTINCT a.tenant_id, a.storage_key FROM clockgrove.artifact_references a
       WHERE a.tenant_id = due.t AND a.world_id = due.w AND a.storage_key IS NOT NULL;
    UPDATE clockgrove_birth.kept_worlds k SET expiring = true WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
    gone := gone + 1;
  END LOOP;
  PERFORM clockgrove.delete_kept_worlds(k.tenant_id, array_agg(k.world_id))
     FROM clockgrove_birth.kept_worlds k WHERE k.expiring GROUP BY k.tenant_id;
  RETURN gone;
END $$;
REVOKE ALL ON FUNCTION clockgrove.expire_idle_worlds(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.expire_idle_worlds(integer) TO clockgrove_runtime;

-- Unsealed bytes have one key in the tenant's worlds, so a new reference to them takes turns with
-- their deletion. A sealed object's key is its artifact's alone.
CREATE FUNCTION clockgrove.hold_stored_object() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('stored-object/' || NEW.storage_key, 2164));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.hold_stored_object() FROM PUBLIC;
CREATE TRIGGER artifact_references_hold_object BEFORE INSERT ON clockgrove.artifact_references
  FOR EACH ROW WHEN (NEW.storage_key IS NOT NULL AND NEW.encryption = 'none')
  EXECUTE FUNCTION clockgrove.hold_stored_object();

-- Takes one object of an expired world off the list, and says whether no artifact names it any more.
-- The caller deletes an unused one from the bucket before it commits: until then no new reference to
-- it commits, and a failure puts it back on the list.
CREATE FUNCTION clockgrove.take_expired_object() RETURNS TABLE(storage_key text, unused boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  taken clockgrove_birth.expired_objects;
BEGIN
  SELECT * INTO taken FROM clockgrove_birth.expired_objects o
   ORDER BY o.expired_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  -- The lock comes before the look, which then sees every reference made under it.
  PERFORM pg_advisory_xact_lock(hashtextextended('stored-object/' || taken.storage_key, 2164));
  DELETE FROM clockgrove_birth.expired_objects o WHERE (o.tenant_id, o.removal_id) = (taken.tenant_id, taken.removal_id);
  RETURN QUERY SELECT taken.storage_key, NOT EXISTS (SELECT FROM clockgrove.artifact_references a
    WHERE a.tenant_id = taken.tenant_id AND a.storage_key = taken.storage_key AND a.erased_at IS NULL);
END $$;
REVOKE ALL ON FUNCTION clockgrove.take_expired_object() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.take_expired_object() TO clockgrove_runtime;

-- Existing functions: the delete guards let expiry by, and graph readers ask for a pending birth graph.
CREATE OR REPLACE FUNCTION clockgrove.guard_command_receipt() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF clockgrove.expiring_worlds(OLD.tenant_id)
      OR clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.target_address->>'timelineId') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'command receipts are immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.command_id IS DISTINCT FROM OLD.command_id
    OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
    OR NEW.command_bytes IS DISTINCT FROM OLD.command_bytes
    OR NEW.target_address IS DISTINCT FROM OLD.target_address
    OR NEW.routed_space_id IS DISTINCT FROM OLD.routed_space_id
    OR NEW.provenance IS DISTINCT FROM OLD.provenance
    OR NEW.attribution IS DISTINCT FROM OLD.attribution
    OR NEW.action_id IS DISTINCT FROM OLD.action_id
    OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id
    OR NEW.trace_id IS DISTINCT FROM OLD.trace_id
    OR NEW.causation_id IS DISTINCT FROM OLD.causation_id
    OR NEW.expected IS DISTINCT FROM OLD.expected
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR (OLD.authority_decision_id IS NOT NULL
      AND NEW.authority_decision_id IS DISTINCT FROM OLD.authority_decision_id) THEN
    RAISE EXCEPTION 'command receipt identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF (OLD.utility_dispatch IS NOT NULL AND NEW.utility_dispatch IS DISTINCT FROM OLD.utility_dispatch)
     OR (OLD.utility_answer IS NOT NULL AND NEW.utility_answer IS DISTINCT FROM OLD.utility_answer) THEN
    RAISE EXCEPTION 'utility evidence is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF (OLD.referee_dispatch IS NOT NULL AND NEW.referee_dispatch IS DISTINCT FROM OLD.referee_dispatch)
     OR (OLD.referee_answer IS NOT NULL AND NEW.referee_answer IS DISTINCT FROM OLD.referee_answer) THEN
    RAISE EXCEPTION 'referee evidence is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'command receipt is terminal' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.reject_journal_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF clockgrove.expiring_worlds(to_jsonb(OLD)->>'tenant_id') THEN RETURN OLD; END IF;
    IF TG_TABLE_NAME='fork_manifests' THEN
      IF clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.branch_timeline_id) THEN RETURN OLD; END IF;
    ELSIF TG_TABLE_NAME IN ('authority_decisions','rule_firings','rule_pass_cursors','clock_admissions','world_modes',
                             'graph_evidence','graph_edges','graph_nodes') THEN
      IF clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.timeline_id) THEN RETURN OLD; END IF;
    END IF;
  END IF;
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'CG006';
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.guard_partition_schedule() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF clockgrove.expiring_worlds(OLD.tenant_id)
      OR clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.timeline_id) THEN RETURN OLD; END IF;
    IF OLD.status <> 'done' OR OLD.updated_at >= statement_timestamp() - interval '90 days' THEN
      RAISE EXCEPTION 'partition schedules are retired only when done for 90 days'
        USING ERRCODE = 'CG006';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id
    OR NEW.space_id IS DISTINCT FROM OLD.space_id
    OR NEW.schedule_id IS DISTINCT FROM OLD.schedule_id
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'partition schedule identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  -- The retirement clock is server-owned: a caller cannot backdate a row into retirement.
  NEW.updated_at := statement_timestamp();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.guard_partition_state() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF clockgrove.expiring_worlds(OLD.tenant_id)
      OR clockgrove.retiring_physical_branch(OLD.tenant_id, OLD.timeline_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'partition states are never deleted' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.world_id IS DISTINCT FROM OLD.world_id
    OR NEW.timeline_id IS DISTINCT FROM OLD.timeline_id
    OR NEW.partition_id IS DISTINCT FROM OLD.partition_id
    OR NEW.space_id IS DISTINCT FROM OLD.space_id
    OR NEW.fork_head_sequence IS DISTINCT FROM OLD.fork_head_sequence
    OR NEW.fork_clock_policy IS DISTINCT FROM OLD.fork_clock_policy
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'partition state identity is immutable' USING ERRCODE = 'CG006';
  END IF;
  IF NEW.revision < OLD.revision OR NEW.covered_head_sequence < OLD.covered_head_sequence THEN
    RAISE EXCEPTION 'partition state never moves back' USING ERRCODE = 'CG006';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove_birth.reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' AND clockgrove.expiring_worlds(to_jsonb(OLD)->>'tenant_id') THEN RETURN OLD; END IF;
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'CG006';
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.keep_pinned_snapshot() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.expiring_worlds(OLD.tenant_id) AND EXISTS (SELECT 1 FROM clockgrove.fork_manifests m WHERE m.tenant_id=OLD.tenant_id
      AND m.world_id=OLD.world_id AND m.parent_timeline_id=OLD.timeline_id
      AND m.manifest->'baseSnapshots' @> jsonb_build_array(jsonb_build_object('snapshotId',OLD.snapshot_id))) THEN
    RAISE EXCEPTION 'a retained branch pins this live snapshot' USING ERRCODE='CG006';
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.space_placements(t text, w text, tl text) RETURNS TABLE(actor_id text, space_id text)
    LANGUAGE sql STABLE SECURITY DEFINER ROWS 256
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH RECURSIVE
  lineage(ancestor_id, via, depth) AS (
    SELECT tl, NULL::text, 0
    UNION ALL
    SELECT timeline.parent_timeline_id, lineage.ancestor_id, lineage.depth + 1
      FROM lineage JOIN clockgrove.timelines AS timeline
        ON (timeline.tenant_id, timeline.world_id, timeline.timeline_id) = (t, w, lineage.ancestor_id)
     WHERE timeline.parent_timeline_id IS NOT NULL AND lineage.depth < 16
  ),
  cut AS (
    SELECT lineage.depth, head->>'partitionId' AS partition_id, (head->>'headSequence')::bigint AS head_sequence
      FROM lineage JOIN clockgrove.fork_manifests AS manifest
        ON (manifest.tenant_id, manifest.world_id, manifest.branch_timeline_id, manifest.parent_timeline_id)
         = (t, w, lineage.via, lineage.ancestor_id)
      CROSS JOIN LATERAL jsonb_array_elements(manifest.manifest->'partitionHeads') AS head
  ),
  pending AS MATERIALIZED (
    SELECT lineage.depth, birth.graph FROM clockgrove.pending_birth_graph(t, w) AS birth
      JOIN lineage ON lineage.ancestor_id = birth.timeline_id
  ),
  seen AS (
    SELECT pending.depth, op->>'from' AS from_node, op->>'to' AS to_node, (op->>'validFrom')::bigint AS valid_from,
           op->>'edgeId' AS edge_id, true AS open
      FROM pending CROSS JOIN LATERAL jsonb_array_elements(pending.graph->'ops') AS op
     WHERE op->>'type' = 'located-in'
    UNION ALL
    SELECT lineage.depth, edge.from_node, edge.to_node, edge.valid_from, edge.edge_id,
           CASE WHEN lineage.depth = 0 THEN edge.valid_to IS NULL ELSE NOT EXISTS (
             SELECT 1 FROM clockgrove.events AS ended JOIN cut ON cut.depth = lineage.depth
              WHERE (ended.tenant_id, ended.event_id) = (t, edge.ended_by_event_id)
                AND ended.partition_id = cut.partition_id AND ended.partition_sequence <= cut.head_sequence) END AS open
      FROM lineage JOIN clockgrove.graph_edges AS edge
        ON (edge.tenant_id, edge.world_id, edge.timeline_id, edge.edge_type) = (t, w, lineage.ancestor_id, 'located-in')
     WHERE lineage.depth = 0 OR EXISTS (
       SELECT 1 FROM clockgrove.events AS source JOIN cut ON cut.depth = lineage.depth
        WHERE (source.tenant_id, source.event_id) = (t, edge.source_event_id)
          AND source.partition_id = cut.partition_id AND source.partition_sequence <= cut.head_sequence)
  ),
  located AS (
    SELECT DISTINCT ON (seen.from_node) seen.from_node, seen.to_node FROM seen
     ORDER BY seen.from_node, seen.depth, seen.open DESC, seen.valid_from DESC, seen.edge_id DESC
  ),
  space AS (
    SELECT DISTINCT node.node_id FROM lineage JOIN clockgrove.graph_nodes AS node
        ON (node.tenant_id, node.world_id, node.timeline_id) = (t, w, lineage.ancestor_id)
     WHERE node.node_kind = 'space'
    UNION
    SELECT node->>'nodeId' FROM pending CROSS JOIN LATERAL jsonb_array_elements(pending.graph->'nodes') AS node
     WHERE node->>'kind' = 'space'
  ),
  chain(origin, node_id, hops) AS (
    SELECT located.from_node, located.to_node, 1 FROM located
    UNION ALL
    SELECT chain.origin, located.to_node, chain.hops + 1
      FROM chain JOIN located ON located.from_node = chain.node_id
     WHERE chain.hops < 16 AND chain.node_id NOT IN (SELECT space.node_id FROM space)
  )
  SELECT DISTINCT ON (chain.origin) chain.origin, chain.node_id FROM chain
   WHERE chain.node_id IN (SELECT space.node_id FROM space)
   ORDER BY chain.origin, chain.hops
$$;

CREATE OR REPLACE FUNCTION clockgrove.retire_actor_policy_binding(retire_world text, retire_timeline text,
  retire_space text, retire_actor text, retire_binding text) RETURNS clockgrove.actor_policy_retirements
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  tenant text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
  saved clockgrove.actor_policy_retirements%ROWTYPE;
  simulation bigint;
BEGIN
  IF tenant IS NULL OR principal IS NULL
     OR NOT clockgrove.runtime_can_access(tenant, 'private_cognition')
     OR NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id = tenant AND m.world_id = retire_world AND m.timeline_id = retire_timeline
          AND m.space_id = retire_space AND m.principal_id = principal AND clockgrove.membership_in_force(m)
          AND 'runtime:actor-govern' = ANY (m.grants)
          AND m.privacy_ceiling -> 'allowedCategories' ? 'private_cognition') THEN
    RAISE EXCEPTION 'policy retirement refused' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM clockgrove.actor_policy_bindings b
        WHERE b.tenant_id = tenant AND b.binding_id = retire_binding AND b.world_id = retire_world
          AND b.timeline_id = retire_timeline AND b.actor_id = retire_actor) THEN
    RAISE EXCEPTION 'policy binding not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM clockgrove.ensure_world_graph(tenant, retire_world);
  -- A live location edge is authoritative; conversation-only actors use their session's space,
  -- as actor mute does. Neither path accepts a client-supplied actor location.
  IF NOT EXISTS (
       SELECT 1 FROM clockgrove.graph_edges e
        WHERE e.tenant_id = tenant AND e.world_id = retire_world AND e.timeline_id = retire_timeline
          AND e.from_node = retire_actor AND e.to_node = retire_space
          AND e.edge_type = 'located-in' AND e.valid_to IS NULL)
     AND NOT EXISTS (
       SELECT 1 FROM clockgrove.conversation_sessions s
        WHERE s.tenant_id = tenant AND s.world_id = retire_world AND s.timeline_id = retire_timeline
          AND s.space_id = retire_space AND s.actor_id = retire_actor AND s.state <> 'deleted'
          AND NOT EXISTS (SELECT 1 FROM clockgrove.graph_edges e
            WHERE e.tenant_id = tenant AND e.world_id = retire_world AND e.timeline_id = retire_timeline
              AND e.from_node = retire_actor AND e.edge_type = 'located-in' AND e.valid_to IS NULL)) THEN
    RAISE EXCEPTION 'policy binding not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT simulation_time INTO simulation FROM clockgrove.partition_states
   WHERE tenant_id = tenant AND world_id = retire_world AND timeline_id = retire_timeline
     AND space_id = retire_space FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy binding not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO clockgrove.actor_policy_retirements (tenant_id, binding_id, world_id, timeline_id,
    actor_id, space_id, principal_id, retired_at)
  VALUES (tenant, retire_binding, retire_world, retire_timeline, retire_actor, retire_space, principal, simulation)
  ON CONFLICT (tenant_id, binding_id) DO NOTHING;
  SELECT * INTO STRICT saved FROM clockgrove.actor_policy_retirements
   WHERE tenant_id = tenant AND binding_id = retire_binding;
  RETURN saved;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.retire_disagreeing_policy_binding(w text, tl text, s text, a text, b text,
  ceiling_bp integer) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE
  t text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
  comparisons bigint;
  disagreements bigint;
  simulation bigint;
BEGIN
  IF t IS NULL OR principal IS DISTINCT FROM 'system:world:'||w
    OR NOT clockgrove.runtime_can_access(t,'private_cognition')
    OR ceiling_bp IS NULL OR ceiling_bp<0 OR ceiling_bp>10000
    OR NOT clockgrove.world_is_ready(t,w) THEN
    RAISE EXCEPTION 'automatic policy retirement refused' USING ERRCODE='42501';
  END IF;
  -- The binding lock serializes sample aggregation and idempotent retirement across sessions.
  PERFORM 1 FROM clockgrove.actor_policy_bindings binding
    WHERE (tenant_id,world_id,timeline_id,actor_id,binding_id)=(t,w,tl,a,b) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'policy binding not found' USING ERRCODE='P0002'; END IF;
  SELECT count(DISTINCT (shadow.run_id,shadow.step)),
    count(DISTINCT (shadow.run_id,shadow.step)) FILTER (WHERE shadow.outcome_code='disagreeing')
    INTO comparisons,disagreements
    FROM clockgrove.run_steps evaluation
    JOIN clockgrove.agent_runs run USING (tenant_id,run_id,session_id)
    JOIN clockgrove.run_steps shadow ON shadow.tenant_id=evaluation.tenant_id
      AND shadow.session_id=evaluation.session_id
      AND shadow.input_artifact_id=evaluation.input_artifact_id AND shadow.kind='policy_shadow'
    JOIN clockgrove.agent_runs shadow_run
      ON (shadow_run.tenant_id,shadow_run.run_id,shadow_run.session_id)
       = (shadow.tenant_id,shadow.run_id,shadow.session_id)
    WHERE (run.tenant_id,run.world_id,run.timeline_id,run.actor_id)=(t,w,tl,a)
      AND (shadow_run.world_id,shadow_run.timeline_id,shadow_run.actor_id)=(w,tl,a)
      AND evaluation.kind='policy_evaluation' AND evaluation.policy_binding_id=b
      AND evaluation.outcome_code='evaluated' AND shadow.status='succeeded'
      AND shadow.outcome_code IN ('agreeing','disagreeing') AND shadow.output_artifact_id IS NOT NULL;
  IF comparisons=0 OR disagreements*10000<=comparisons*ceiling_bp THEN RETURN false; END IF;
  PERFORM clockgrove.ensure_world_graph(t, w);
  SELECT simulation_time INTO simulation FROM clockgrove.partition_states
    WHERE (tenant_id,world_id,timeline_id,space_id)=(t,w,tl,s) FOR SHARE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM clockgrove.graph_edges e WHERE (e.tenant_id,e.world_id,e.timeline_id,e.from_node,e.to_node)=(t,w,tl,a,s)
      AND e.edge_type='located-in' AND e.valid_to IS NULL
    UNION ALL
    SELECT 1 FROM clockgrove.conversation_sessions c WHERE (c.tenant_id,c.world_id,c.timeline_id,c.actor_id,c.space_id)=(t,w,tl,a,s)
      AND c.state<>'deleted' AND NOT EXISTS (SELECT 1 FROM clockgrove.graph_edges e
        WHERE (e.tenant_id,e.world_id,e.timeline_id,e.from_node)=(t,w,tl,a)
          AND e.edge_type='located-in' AND e.valid_to IS NULL)
  ) THEN RAISE EXCEPTION 'policy binding not found' USING ERRCODE='P0002'; END IF;
  INSERT INTO clockgrove.actor_policy_retirements
    (tenant_id,binding_id,world_id,timeline_id,actor_id,space_id,principal_id,retired_at)
    VALUES (t,b,w,tl,a,s,principal,simulation) ON CONFLICT (tenant_id,binding_id) DO NOTHING;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.accept_graph_claim(t text, w text, tl text, src text, p text, ev text, contradicted text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE
  proposal clockgrove.graph_proposals%ROWTYPE;
  saved clockgrove.graph_claims%ROWTYPE;
  event clockgrove.events%ROWTYPE;
  -- A proposal hash travels with the extracted content; graph edges have tenant-wide keys.
  occurrence text := encode(sha256(convert_to(jsonb_build_array(t,w,tl,src,p)::text, 'UTF8')), 'hex');
  claim text := 'claim:' || occurrence;
  source_node text := 'source:' || src;
  evidence_node text;
  nodes jsonb;
  ops jsonb;
BEGIN
  SELECT * INTO proposal FROM clockgrove.graph_proposals
    WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND source_id=src AND proposal_id=p
    FOR UPDATE;
  IF NOT FOUND OR NOT clockgrove.runtime_can_access(t, proposal.access_class) OR proposal.content->>'kind' <> 'claim'
    OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'claim acceptance refused' USING ERRCODE='42501';
  END IF;
  PERFORM clockgrove.ensure_world_graph(t, w);
  IF EXISTS (SELECT 1 FROM clockgrove.graph_proposal_decisions d
     WHERE d.tenant_id=t AND d.world_id=w AND d.timeline_id=tl AND d.source_id=src
       AND d.proposal_id=p AND d.decision='reject') THEN
    RAISE EXCEPTION 'claim rejected' USING ERRCODE='22023';
  END IF;
  SELECT * INTO event FROM clockgrove.events
    WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND event_id=ev
      AND space_id=proposal.space_id AND privacy_class=proposal.access_class;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'claim event absent or wrong class' USING ERRCODE='22023';
  END IF;
  SELECT * INTO saved FROM clockgrove.graph_claims c
   WHERE (c.tenant_id,c.world_id,c.timeline_id,c.source_id,c.proposal_id)=(t,w,tl,src,p);
  IF FOUND AND (saved.claim_id,saved.statement,saved.source_event_id,saved.contradicted_event_id,
                saved.access_class,saved.principal_id)
      IS DISTINCT FROM (claim,proposal.content->>'statement',ev,contradicted,
                        proposal.access_class,clockgrove.runtime_principal_id()) THEN
    RAISE EXCEPTION 'conflicting claim replay' USING ERRCODE='22023';
  END IF;
  nodes := jsonb_build_array(jsonb_build_object('nodeId',source_node,'kind','source','eventId',ev),
    jsonb_build_object('nodeId',claim,'kind','claim','eventId',ev));
  ops := jsonb_build_array(jsonb_build_object('op','open','edgeId','asserted:' || occurrence,
    'type','asserted','from',source_node,'to',claim,'eventId',ev,'validFrom',event.simulation_time));
  IF contradicted IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM clockgrove.graph_evidence v
       JOIN clockgrove.graph_edges e USING (tenant_id,world_id,timeline_id,edge_id)
       JOIN clockgrove.events fact USING (tenant_id,world_id,timeline_id,event_id)
       WHERE v.tenant_id=t AND v.world_id=w AND v.timeline_id=tl AND v.event_id=contradicted
         AND clockgrove.runtime_can_access(t,fact.privacy_class)
         AND (fact.privacy_class='public_scene'
              OR (fact.space_id=proposal.space_id AND fact.privacy_class=proposal.access_class))
         AND v.access_class=fact.privacy_class AND e.access_class=fact.privacy_class
         AND e.edge_type IN ('located-in','parent-of','member-of')) THEN
      RAISE EXCEPTION 'contradiction cites no world fact evidence' USING ERRCODE='22023';
    END IF;
    evidence_node := 'evidence:' || contradicted;
    nodes := nodes || jsonb_build_array(jsonb_build_object(
      'nodeId',evidence_node,'kind','evidence','eventId',contradicted));
    ops := ops || jsonb_build_array(jsonb_build_object('op','open','edgeId','contradicts:' || occurrence,
      'type','contradicts','from',claim,'to',evidence_node,'eventId',ev,'validFrom',event.simulation_time));
  END IF;
  IF saved.claim_id IS NULL THEN
    INSERT INTO clockgrove.graph_claims
      (tenant_id,world_id,timeline_id,source_id,proposal_id,claim_id,statement,
       source_event_id,contradicted_event_id,access_class,principal_id)
    VALUES (t,w,tl,src,p,claim,proposal.content->>'statement',
            ev,contradicted,proposal.access_class,clockgrove.runtime_principal_id());
    PERFORM clockgrove.project_world_graph(t,w,tl,jsonb_build_object('nodes',nodes,'ops',ops));
  END IF;

  -- The graph projector can encounter a retained ID. A receipt requires the actual open edge,
  -- its source evidence, and endpoints classified by their own immutable journal events.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(ops) op
     WHERE NOT EXISTS (
       SELECT 1 FROM clockgrove.graph_edges e
        JOIN clockgrove.graph_evidence v USING (tenant_id,world_id,timeline_id,edge_id)
        WHERE (e.tenant_id,e.world_id,e.timeline_id,e.edge_id)=(t,w,tl,op->>'edgeId')
          AND (e.edge_type,e.from_node,e.to_node)=(op->>'type',op->>'from',op->>'to')
          AND e.source_event_id=ev AND e.valid_from=event.simulation_time AND e.valid_to IS NULL
          AND v.role='source' AND v.event_id=ev AND e.access_class=proposal.access_class
          AND v.access_class=e.access_class AND v.principal_id=e.principal_id
          AND e.principal_id=clockgrove.runtime_principal_id()
     )
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(nodes) n WHERE NOT EXISTS (
      SELECT 1 FROM clockgrove.graph_nodes actual
       JOIN clockgrove.events origin ON
         (origin.tenant_id,origin.world_id,origin.timeline_id,origin.event_id)=(t,w,tl,n->>'eventId')
       WHERE (actual.tenant_id,actual.world_id,actual.timeline_id,actual.node_id)=(t,w,tl,n->>'nodeId')
         AND actual.node_kind=n->>'kind' AND actual.access_class=origin.privacy_class
         AND (actual.node_kind='source' OR actual.first_event_id=origin.event_id)
         AND actual.principal_id=clockgrove.runtime_principal_id()
    )
  ) THEN RAISE EXCEPTION 'claim projection conflicts with retained evidence' USING ERRCODE='22023';
  END IF;
  RETURN claim;
END $$;
