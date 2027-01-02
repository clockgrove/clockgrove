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

-- The random streams a private world was born with.
ALTER TABLE clockgrove_birth.world_birth_states ADD COLUMN deal_streams jsonb;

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

CREATE TABLE clockgrove_birth.guest_limits (
  tenant_id text PRIMARY KEY REFERENCES clockgrove_birth.world_start_rules ON DELETE CASCADE,
  guest_limit integer NOT NULL CHECK (guest_limit BETWEEN 1 AND 100000)
);
ALTER TABLE clockgrove_birth.guest_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.guest_limits FORCE ROW LEVEL SECURITY;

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
CREATE INDEX authority_decisions_world_idx ON clockgrove.authority_decisions (tenant_id, world_id, decided_at);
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
CREATE FUNCTION clockgrove.configure_world_starts(t text, w text, worlds integer, guest_days integer, person_days integer, places integer DEFAULT NULL)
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
  INSERT INTO clockgrove_birth.guest_limits (tenant_id, guest_limit) VALUES (t, coalesce(places, 1024))
    ON CONFLICT (tenant_id) DO UPDATE SET guest_limit = excluded.guest_limit;
END $$;
REVOKE ALL ON FUNCTION clockgrove.configure_world_starts(text,text,integer,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.configure_world_starts(text,text,integer,integer,integer,integer) TO clockgrove_runtime;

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
  IF FOUND THEN
    IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id,k.world_id) = (t,w) AND k.surrendered)
      THEN RETURN 'conflict'; END IF;
    RETURN CASE WHEN stored = request THEN 'started' ELSE 'conflict' END;
  END IF;
  SELECT r.worlds_per_person INTO allowed FROM clockgrove_birth.world_start_rules r WHERE r.tenant_id = t;
  IF NOT FOUND THEN RETURN 'no-rule'; END IF;
  IF (SELECT count(*) FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id, k.person_id) = (t, person) AND NOT k.surrendered) >= allowed THEN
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
    UPDATE clockgrove_birth.kept_worlds k
       SET played_at = greatest(k.played_at, statement_timestamp()), waiting = coalesce(is_waiting, k.waiting)
     WHERE clockgrove.has_runtime_context(t) AND (k.tenant_id, k.world_id) = (t, w)
       -- A read or pass leaves the game's wait alone. An overseer has no player seat.
       AND (is_waiting IS NOT NULL OR EXISTS (
         SELECT FROM clockgrove.world_memberships m JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
          WHERE (m.tenant_id,m.world_id,m.principal_id) = (t,w,clockgrove.runtime_principal_id())
            AND l.kind='live' AND l.state='active' AND clockgrove.membership_in_force(m)
            AND NOT ('actor'=ANY(m.roles)) AND m.principal_id NOT LIKE 'system:%'
            AND ('world-watcher'=ANY(m.roles) OR 'runtime:world-command'=ANY(m.grants))))
     RETURNING 1)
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
DECLARE
  guests text[];
  towns text[];
BEGIN
  -- Wait for in-flight foreign key references before taking the deletion snapshot.
  PERFORM 1 FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed) FOR UPDATE;
  PERFORM clockgrove.queue_expired_owners(t, doomed);
  SELECT array_agg(DISTINCT k.town_world_id) FILTER (WHERE k.town_world_id IS NOT NULL)
    INTO towns FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = ANY (doomed);
  SELECT array_agg(DISTINCT departing.principal_id) INTO guests FROM clockgrove.world_memberships departing
    WHERE departing.tenant_id = t AND departing.world_id = ANY (doomed) AND departing.principal_id LIKE 'guest:%';
  -- Serialize two last-world sweeps and wait for in-flight admissions and account links.
  PERFORM FROM clockgrove_management.principals p WHERE p.principal_id = ANY (guests)
    ORDER BY p.principal_id FOR UPDATE;
  PERFORM FROM clockgrove.tenant_principals p WHERE p.tenant_id = t AND p.principal_id = ANY (guests)
    ORDER BY p.principal_id FOR UPDATE;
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
  recall AS (DELETE FROM clockgrove.resident_recall WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  d_earlier_places AS (DELETE FROM clockgrove.earlier_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back AS (DELETE FROM clockgrove.taken_back WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back_rows AS (DELETE FROM clockgrove.taken_back_rows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_images AS (DELETE FROM clockgrove.undo_images WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_undo_lines AS (DELETE FROM clockgrove.undo_lines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_points AS (DELETE FROM clockgrove.undo_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_requests AS (DELETE FROM clockgrove.undo_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.journal_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_points AS (DELETE FROM clockgrove.fork_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_fork_rows AS (DELETE FROM clockgrove.fork_row_changes WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_decay AS (DELETE FROM clockgrove.fork_relationship_decay WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_player_attempt_words AS (DELETE FROM clockgrove.player_attempt_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_pending_player_erasures AS (DELETE FROM clockgrove.pending_player_erasures WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_history AS (DELETE FROM clockgrove.player_history WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_journal_keys AS (DELETE FROM clockgrove.player_journal_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_mutes AS (DELETE FROM clockgrove.player_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_requests AS (DELETE FROM clockgrove.hint_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_rulings AS (DELETE FROM clockgrove.hint_rulings WHERE tenant_id = t AND town_id = ANY (doomed)),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_words AS (DELETE FROM clockgrove.living_report_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_reports AS (DELETE FROM clockgrove.living_reports WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_uploads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  game_writings AS (DELETE FROM clockgrove.game_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82_writings AS (DELETE FROM clockgrove.media_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  d97_owners AS (DELETE FROM clockgrove.owner_placements WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  chains AS (DELETE FROM clockgrove.journal_chains WHERE tenant_id = t AND world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124_media AS (DELETE FROM clockgrove.turn_media WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124_choices AS (DELETE FROM clockgrove.turn_choices WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  report_reads AS (DELETE FROM clockgrove.visitor_report_reads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134_waiting AS (DELETE FROM clockgrove.waiting_acts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_checks AS (DELETE FROM clockgrove.player_media_checks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counters AS (DELETE FROM clockgrove.media_counters WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counts AS (DELETE FROM clockgrove.player_media_counts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_media AS (DELETE FROM clockgrove.world_media WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf_withdrawals AS (DELETE FROM clockgrove.media_shelf_withdrawals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf AS (DELETE FROM clockgrove.media_shelf WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  owner_history AS (DELETE FROM clockgrove_birth.owner_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_claims AS (DELETE FROM clockgrove_management.guest_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);

  -- Private entry creates a town membership even when the guest never joined shared play.
  -- Keep an actual shared stay, any other private world and anyone linked to an account.
  SELECT array_agg(p.principal_id) INTO guests FROM clockgrove_management.principals p
    WHERE p.principal_id = ANY (guests)
      AND EXISTS (SELECT FROM clockgrove_management.identity_links l WHERE l.principal_id = p.principal_id
        AND l.external_identity_id = 'identity-guest-' || substr(p.principal_id, 7))
      AND NOT EXISTS (SELECT FROM clockgrove_management.identity_links l WHERE l.principal_id = p.principal_id
        AND l.external_identity_id <> 'identity-guest-' || substr(p.principal_id, 7))
      AND NOT EXISTS (SELECT FROM clockgrove_management.workspace_memberships a WHERE a.principal_id = p.principal_id)
      AND NOT EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.person_id = p.principal_id)
      AND NOT EXISTS (SELECT FROM clockgrove.world_memberships remaining
        WHERE remaining.tenant_id = t AND remaining.principal_id = p.principal_id
          AND ((remaining.world_id = ANY (towns)) IS NOT TRUE OR EXISTS (
            SELECT FROM clockgrove.journal_events e
             WHERE (e.tenant_id,e.timeline_id,e.principal_id) = (remaining.tenant_id,remaining.timeline_id,remaining.principal_id)
               AND e.event_type = 'VisitorTransition' AND e.payload->>'kind' = 'joined')));
  DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove.world_memberships bootstrap WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND principal_id = ANY (guests);
  DELETE FROM clockgrove_management.identity_links l WHERE l.principal_id = ANY (guests)
    AND NOT EXISTS (SELECT FROM clockgrove.tenant_principals a WHERE a.principal_id = l.principal_id);
  DELETE FROM clockgrove_management.principals p WHERE p.principal_id = ANY (guests)
    AND NOT EXISTS (SELECT FROM clockgrove.tenant_principals a WHERE a.principal_id = p.principal_id);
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
    SELECT k.tenant_id AS t, k.world_id AS w, k.surrendered, k.played_at, idle.since
      FROM clockgrove_birth.kept_worlds k JOIN clockgrove_birth.world_start_rules r USING (tenant_id)
     CROSS JOIN LATERAL (SELECT statement_timestamp()
       - make_interval(days => CASE WHEN k.guest THEN r.guest_idle_days ELSE r.person_idle_days END) AS since) idle
     WHERE (k.surrendered OR (NOT k.waiting AND k.played_at <= idle.since))
       AND NOT EXISTS (SELECT FROM clockgrove.moderation_cases m WHERE (m.tenant_id, m.world_id) = (k.tenant_id, k.world_id))
       AND NOT EXISTS (SELECT FROM clockgrove.principal_sanction_journal s WHERE (s.tenant_id, s.world_id) = (k.tenant_id, k.world_id))
     ORDER BY k.played_at LIMIT greatest(p_limit, 0) FOR UPDATE OF k SKIP LOCKED
  LOOP
    -- An act in flight holds its partition: wait for it, then look for play since the last known: an act
    -- on live by anyone but the world itself, birth, inspection and media deletion aside.
    PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id, p.world_id) = (due.t, due.w)
      ORDER BY p.timeline_id, p.partition_id FOR UPDATE;
    IF NOT due.surrendered THEN
      SELECT max(d.decided_at) INTO played FROM clockgrove.authority_decisions d
       WHERE d.tenant_id = due.t AND d.world_id = due.w AND d.outcome = 'allow'
         AND EXISTS (SELECT FROM clockgrove.timelines l
           WHERE (l.tenant_id, l.timeline_id) = (d.tenant_id, d.timeline_id) AND l.kind = 'live')
         AND NOT EXISTS (SELECT FROM clockgrove.fork_manifests f
           WHERE (f.tenant_id, f.command_id) = (d.tenant_id, d.command_id))
         AND d.inputs ->> 'principalId' IS DISTINCT FROM 'system:world:' || due.w
         AND NOT EXISTS (SELECT FROM clockgrove.journal_events e WHERE (e.tenant_id, e.command_id) = (d.tenant_id, d.command_id)
           AND e.event_type IN ('WorldGenesisCreated', 'visitor.withdrawn'));
      IF played > due.played_at THEN
        UPDATE clockgrove_birth.kept_worlds k SET played_at = played WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
      END IF;
      CONTINUE WHEN played > due.since;
      -- An ordered turn or a sealed round waits for its players, however long that is.
      -- Recheck the committed game after taking the partition locks. Renew only due
      -- candidates so long waits cannot occupy every slot of the next sweep.
      IF EXISTS (
        SELECT FROM clockgrove.partition_states s
          JOIN clockgrove.timelines t USING (tenant_id, world_id, timeline_id)
         WHERE (s.tenant_id, s.world_id) = (due.t, due.w) AND t.state = 'active' AND t.kind <> 'branch'
           AND jsonb_path_exists(s.document,
            'strict $[1][*] ? (@[0] == "header")[1][1][*]
              ? (@[0] == "state")[1][1][*]
              ? (@[0] == "games")[1][1][*]
              ? (@[0] == "open")[1][1][*][1][*] ? (@[0] == "turn")[1][1][*]
              ? (@[0] == "holder" || @[0] == "waits")')
      ) THEN
        UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
          WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
        CONTINUE;
      END IF;
    END IF;
    INSERT INTO clockgrove_birth.expired_objects (tenant_id, storage_key)
      SELECT DISTINCT a.tenant_id, a.storage_key FROM clockgrove.artifact_references a
       WHERE a.tenant_id = due.t AND a.world_id = due.w AND a.storage_key IS NOT NULL;
    UPDATE clockgrove_birth.kept_worlds k SET expiring = true WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
    gone := gone + 1;
  END LOOP;
  PERFORM clockgrove.delete_kept_worlds(k.tenant_id, array_agg(k.world_id))
     FROM clockgrove_birth.kept_worlds k WHERE k.expiring GROUP BY k.tenant_id;
  -- Where nobody has acted, nothing can be taken back. The lock waits for an act that is just marking its point.
  FOR due IN SELECT l.tenant_id AS t, l.timeline_id AS w FROM clockgrove.undo_lines l
      WHERE pg_try_advisory_xact_lock(hashtextextended('undo/' || l.tenant_id || '/' || l.timeline_id, 2172)) LOOP
    -- With the lock held no act is on its way in, so an entry with no act before it holds nothing back.
    DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (due.t, due.w) AND p.entry
      AND NOT EXISTS (SELECT FROM clockgrove.undo_points act WHERE (act.tenant_id, act.timeline_id) = (due.t, due.w)
        AND NOT act.entry AND act.point_id < p.point_id);
    PERFORM clockgrove.trim_undo(due.t, due.w, 100);
  END LOOP;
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

-- Move an attempt behind waiting objects and outside this pass, even when its deletion fails.
-- Hold the key until the caller confirms deletion or commits the failed attempt.
CREATE FUNCTION clockgrove.take_expired_object(cutoff timestamptz)
RETURNS TABLE(storage_key text, tenant_id text, removal_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  taken clockgrove_birth.expired_objects;
BEGIN
  SELECT * INTO taken FROM clockgrove_birth.expired_objects o
   WHERE o.expired_at < cutoff ORDER BY o.expired_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stored-object/' || taken.storage_key, 2164));
  IF EXISTS (SELECT FROM clockgrove.artifact_references a
    WHERE a.tenant_id = taken.tenant_id AND a.storage_key = taken.storage_key AND a.erased_at IS NULL)
  THEN
    DELETE FROM clockgrove_birth.expired_objects o WHERE (o.tenant_id, o.removal_id) = (taken.tenant_id, taken.removal_id);
    RETURN QUERY SELECT NULL::text, taken.tenant_id, taken.removal_id;
  ELSE
    UPDATE clockgrove_birth.expired_objects o SET expired_at = statement_timestamp()
     WHERE (o.tenant_id, o.removal_id) = (taken.tenant_id, taken.removal_id);
    RETURN QUERY SELECT taken.storage_key, taken.tenant_id, taken.removal_id;
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.take_expired_object(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.take_expired_object(timestamptz) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.expired_object_deleted(t text, id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove_birth.expired_objects o WHERE (o.tenant_id, o.removal_id) = (t, id)
$$;
REVOKE ALL ON FUNCTION clockgrove.expired_object_deleted(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.expired_object_deleted(text, uuid) TO clockgrove_runtime;
