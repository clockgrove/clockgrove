-- Only unfinished work contains the subject. Keep it out of timeline copies,
-- undo and receipts. The claim itself can disappear before a retry.
CREATE TABLE clockgrove.pending_player_erasures (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  principal_id text NOT NULL,
  linked_id text,
  request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deferred boolean NOT NULL,
  UNIQUE (tenant_id,world_id,principal_id),
  UNIQUE (tenant_id,world_id,linked_id),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.pending_player_erasures ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.pending_player_erasures FORCE ROW LEVEL SECURITY;

-- Called only after authorization and confirmation. Retirement holds the town
-- and admission locks until commit, including across the lookup and insert.
CREATE FUNCTION clockgrove.begin_player_erasure(t text,w text,p text) RETURNS uuid
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  held boolean;
  work_id uuid;
  subjects text[];
BEGIN
  held := clockgrove.retire_player_journal(t,w,p);
  UPDATE clockgrove.pending_player_erasures SET deferred=held
    WHERE tenant_id=t AND world_id=w AND (principal_id=p OR linked_id=p)
    RETURNING request_id INTO work_id;
  IF NOT FOUND THEN
    subjects := clockgrove.visitor_principals(t,w,p);
    INSERT INTO clockgrove.pending_player_erasures
      (tenant_id,world_id,principal_id,linked_id,deferred)
      VALUES (t,w,p,subjects[2],held) RETURNING request_id INTO work_id;
  END IF;
  RETURN work_id;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_player_erasure(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.retire_player_journal(t text, w text, p text) RETURNS boolean
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'clockgrove' AS $$
DECLARE
  town text := w;
  player text := p;
  subjects text[];
  family text[];
  undo_key bigint;
  child record;
  evidence record;
  deferred boolean := false;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Player retirement requires read committed isolation';
  END IF;
  IF player IS NULL OR player = '' OR player LIKE 'system:%' THEN
    RAISE EXCEPTION 'A player is required';
  END IF;

  -- Undo takes its line before reading worlds FOR SHARE. Never wait for
  -- that line with family rows locked. A failed probe unwinds this block,
  -- including revocations, before waiting. Each retry holds one more line
  -- and resolves the claim and family again under READ COMMITTED.
  LOOP
    BEGIN
      family := ARRAY[town];
      -- claim_guest holds the town FOR SHARE. Read the mapping in a fresh
      -- snapshot after any claim in progress has finished.
      PERFORM FROM clockgrove.worlds h WHERE h.tenant_id=t AND h.world_id=town
        AND h.encrypted_player_journal FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'This world predates player erasure. Its owner can recreate it to support erasure.';
      END IF;
      IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds k
                 WHERE k.tenant_id=t AND k.world_id=town) THEN
        RAISE EXCEPTION 'Request player erasure in the town that started this world.';
      END IF;
      PERFORM clockgrove.lock_visitor_admission(t,town,player);
      -- A retry must still retire both identities after cleanup removes the claim.
      SELECT array_remove(ARRAY[e.principal_id,e.linked_id],NULL) INTO subjects
        FROM clockgrove.pending_player_erasures e
        WHERE e.tenant_id=t AND e.world_id=town AND player IN (e.principal_id,e.linked_id);
      IF NOT FOUND THEN
        subjects := clockgrove.visitor_principals(t,town,player);
      END IF;

      -- Private birth only permits a town as parent. Include former players
      -- and watchers even when no current membership would identify them.
      FOR child IN
        SELECT h.world_id, h.encrypted_player_journal
        FROM clockgrove_birth.kept_worlds k JOIN clockgrove.worlds h USING (tenant_id,world_id)
        WHERE k.tenant_id=t AND k.town_world_id=town
        ORDER BY h.world_id FOR NO KEY UPDATE OF h
      LOOP
        IF NOT child.encrypted_player_journal THEN
          RAISE EXCEPTION 'A private world predates player erasure. Its owner can recreate it to support erasure.';
        END IF;
        family := array_append(family,child.world_id);
      END LOOP;

      -- Drain every membership before destroying any key. DELETE then sees
      -- first contributions that committed while the UPDATE was waiting.
      UPDATE clockgrove.world_memberships SET revoked_at=statement_timestamp()
        WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects) AND revoked_at IS NULL;

      -- A take-back can move a receipt between live history, a before-image
      -- and a discarded row. Wait for that move before reading any of them.
      FOR undo_key IN
        SELECT hashtextextended('undo/' || t || '/' || l.timeline_id, 2172)
        FROM clockgrove.undo_lines l WHERE l.tenant_id=t AND l.world_id=ANY(family)
        AND (EXISTS (SELECT FROM clockgrove.player_history h WHERE h.tenant_id=t AND h.world_id=l.world_id
               AND h.timeline_id=l.timeline_id AND h.principal_id=ANY(subjects))
          OR EXISTS (SELECT FROM clockgrove.undo_images i WHERE i.tenant_id=t AND i.timeline_id=l.timeline_id
               AND i.store='player_history' AND i.row_key->>'principal_id'=ANY(subjects))
          OR EXISTS (SELECT FROM clockgrove.taken_back_rows r WHERE r.tenant_id=t AND r.timeline_id=l.timeline_id
               AND r.store='player_history' AND r.held->>'principal_id'=ANY(subjects)))
        ORDER BY l.timeline_id
      LOOP
        IF NOT pg_try_advisory_xact_lock_shared(undo_key) THEN
          RAISE EXCEPTION 'Undo in progress' USING ERRCODE='CG569';
        END IF;
      END LOOP;
      EXIT;
    EXCEPTION WHEN SQLSTATE 'CG569' THEN
      PERFORM pg_advisory_xact_lock_shared(undo_key);
    END;
  END LOOP;

  DELETE FROM clockgrove.player_journal_keys
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);

  DELETE FROM clockgrove.player_history
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  -- DELETE itself records a before-image. Include insert markers (was IS NULL).
  DELETE FROM clockgrove.undo_images
    WHERE tenant_id=t AND store='player_history' AND row_key->>'world_id'=ANY(family)
      AND row_key->>'principal_id'=ANY(subjects);
  DELETE FROM clockgrove.taken_back_rows
    WHERE tenant_id=t AND world_id=ANY(family) AND store='player_history'
      AND held->>'principal_id'=ANY(subjects);

  -- An attempt can have a ruling without a history row. Keep the ruling.
  DELETE FROM clockgrove.player_attempt_words
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.waiting_acts
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  -- Report words and news places, addresses and signals cascade.
  DELETE FROM clockgrove.living_reports
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.member_news
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.member_feed_cursors
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.turn_choices
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.earlier_places
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.hint_requests
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.hint_rulings
    WHERE tenant_id=t AND town_id=town AND principal_id=ANY(subjects);
  DELETE FROM clockgrove.player_mutes
    WHERE tenant_id=t AND world_id=ANY(family)
      AND (principal_id=ANY(subjects) OR muted_id=ANY(subjects));

  FOR evidence IN
    SELECT DISTINCT world_id, principal_id FROM clockgrove.moderation_cases
    WHERE tenant_id=t AND world_id=ANY(family) AND principal_id=ANY(subjects)
    ORDER BY world_id, principal_id
  LOOP
    -- A hold must never short-circuit cleanup in the remaining scopes.
    IF clockgrove.erase_player_moderation(t,evidence.world_id,evidence.principal_id) THEN
      deferred := true;
    END IF;
  END LOOP;
  RETURN deferred;
END $$;
CREATE OR REPLACE FUNCTION clockgrove.restore_visitor(t text,w text,person text) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  people text[] := clockgrove.visitor_principals(t,w,person);
BEGIN
  IF clockgrove.visitor_restricted(t,w,person,'remove') THEN RETURN; END IF;
  -- Undo the suspension without undoing the family's independent erasure.
  UPDATE clockgrove.world_memberships m SET banned_at=NULL,
    revoked_at=CASE WHEN EXISTS (
      SELECT FROM clockgrove.pending_player_erasures e
      WHERE e.tenant_id=t AND e.world_id=coalesce((
        SELECT k.town_world_id FROM clockgrove_birth.kept_worlds k
        WHERE (k.tenant_id,k.world_id)=(t,w)
      ),w) AND m.principal_id IN (e.principal_id,e.linked_id)
    ) THEN m.revoked_at END
    WHERE (m.tenant_id,m.world_id)=(t,w) AND m.principal_id=ANY(people)
      AND clockgrove.membership_in_force(m,true) AND m.revoked_at=m.banned_at
      AND EXISTS (SELECT FROM clockgrove.visitor_moderator_actions a
        WHERE (a.tenant_id,a.world_id,a.action,a.recorded_at)=(t,w,'remove',m.banned_at)
          AND a.speaker=ANY(people));
END $$;
CREATE OR REPLACE FUNCTION clockgrove.guard_visitor_admission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.lock_visitor_admission(NEW.tenant_id,NEW.world_id,NEW.principal_id);
  -- A transaction snapshot taken before the lock wait could miss a newly
  -- committed request. Eligible worlds require a fresh admission snapshot.
  IF current_setting('transaction_isolation') <> 'read committed' AND NOT EXISTS (
    SELECT FROM clockgrove.worlds h WHERE (h.tenant_id,h.world_id)=(NEW.tenant_id,NEW.world_id)
      AND NOT h.encrypted_player_journal
  ) THEN
    RAISE EXCEPTION 'Player admission requires read committed isolation';
  END IF;
  IF EXISTS (
    SELECT FROM clockgrove.pending_player_erasures e
    WHERE e.tenant_id=NEW.tenant_id AND e.world_id=coalesce((
      SELECT k.town_world_id FROM clockgrove_birth.kept_worlds k
      WHERE (k.tenant_id,k.world_id)=(NEW.tenant_id,NEW.world_id)
    ),NEW.world_id) AND NEW.principal_id IN (e.principal_id,e.linked_id)
  ) THEN
    RAISE EXCEPTION 'player removed' USING ERRCODE='42501';
  END IF;
  IF clockgrove.visitor_restricted(NEW.tenant_id,NEW.world_id,NEW.principal_id,'remove') THEN
    RAISE EXCEPTION 'player removed' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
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
