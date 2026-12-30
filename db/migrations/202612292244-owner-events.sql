-- Owner observations survive undo, but expire with their source. No player or game text.
CREATE TABLE clockgrove_birth.owner_events (
  tenant_id text NOT NULL,
  town text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('started','won','ended','idle')),
  at_ms bigint NOT NULL,
  -- A play can wait on the town lock past a short idle deadline. Order
  -- that late deadline by publication while reporting its true timestamp.
  visible_ms bigint NOT NULL DEFAULT floor(extract(epoch FROM clock_timestamp())*1000),
  until_ms bigint,
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove_birth.kept_worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove_birth.owner_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.owner_events FORCE ROW LEVEL SECURITY;
CREATE INDEX owner_events_feed ON clockgrove_birth.owner_events (tenant_id,town,kind,position);
CREATE INDEX owner_events_idle ON clockgrove_birth.owner_events (tenant_id,town,visible_ms,position) WHERE kind='idle';
CREATE INDEX owner_events_child ON clockgrove_birth.owner_events (tenant_id,world_id);
CREATE UNIQUE INDEX owner_events_active ON clockgrove_birth.owner_events (tenant_id,world_id)
  WHERE kind='idle' AND until_ms IS NULL;

-- A position must never become visible behind a checkpoint. Lock before assigning
-- positions and before sampling the head, including the wall clock for idle periods.
CREATE FUNCTION clockgrove.record_owner_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  t text := NEW.tenant_id;
  w text := NEW.world_id;
  parent text;
  line text;
  observed timestamptz;
  stamp bigint;
  event_kind text := TG_ARGV[0];
BEGIN
  SELECT k.town_world_id,l.timeline_id,b.created_at INTO parent,line,observed
    FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.worlds b USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE k.tenant_id=t AND k.world_id=w AND l.kind='live' AND l.state='active'
      AND (NOT k.surrendered OR event_kind='close');
  IF parent IS NULL THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME <> 'kept_worlds' THEN
    IF NEW.timeline_id IS DISTINCT FROM line THEN RETURN NULL; END IF;
  END IF;
  IF TG_TABLE_NAME='journal_events' THEN
    observed := NEW.recorded_at;
    event_kind := CASE WHEN EXISTS (
      SELECT FROM jsonb_array_elements(NEW.payload#>'{fact,players}') p
      WHERE p->>'principalId'<>'game-character' AND p->>'result'='win'
    ) THEN 'won' ELSE 'ended' END;
  ELSIF TG_TABLE_NAME='authority_decisions' THEN
    observed := NEW.decided_at;
  ELSIF event_kind='join' THEN
    event_kind := 'idle';
    observed := NEW.committed_at;
  ELSIF TG_TABLE_NAME='member_feed_cursors' THEN
    IF NOT EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=line AND m.principal_id=NEW.principal_id
        AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
        AND clockgrove.membership_in_force(m)) THEN RETURN NULL; END IF;
    observed := NEW.guest_seen_at;
  ELSIF event_kind='close' THEN
    observed := clock_timestamp();
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(t,parent)::text,2791));
  stamp := floor(extract(epoch FROM observed)*1000);
  IF event_kind IN ('idle','close') THEN
    UPDATE clockgrove_birth.owner_events e SET until_ms=stamp
      WHERE e.tenant_id=t AND e.world_id=w AND e.kind='idle' AND e.until_ms IS NULL
        AND (e.at_ms<stamp OR event_kind='close');
    IF NOT FOUND OR event_kind='close' THEN RETURN NULL; END IF;
  END IF;
  INSERT INTO clockgrove_birth.owner_events(tenant_id,town,world_id,timeline_id,kind,at_ms)
    VALUES(t,parent,w,line,event_kind,stamp);
  IF event_kind='started' THEN
    INSERT INTO clockgrove_birth.owner_events(tenant_id,town,world_id,timeline_id,kind,at_ms)
      VALUES(t,parent,w,line,'idle',stamp);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.record_owner_event() FROM PUBLIC;
CREATE TRIGGER owner_start AFTER UPDATE OF town_world_id ON clockgrove_birth.kept_worlds
  FOR EACH ROW WHEN (OLD.town_world_id IS NULL AND NEW.town_world_id IS NOT NULL)
  EXECUTE FUNCTION clockgrove.record_owner_event('started');
CREATE TRIGGER owner_close AFTER UPDATE OF surrendered ON clockgrove_birth.kept_worlds
  FOR EACH ROW WHEN (NEW.surrendered AND NOT OLD.surrendered)
  EXECUTE FUNCTION clockgrove.record_owner_event('close');
CREATE TRIGGER owner_ending AFTER INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type='visitor.commons' AND NEW.payload#>>'{fact,action}'='game-ended')
  EXECUTE FUNCTION clockgrove.record_owner_event('ending');
-- Entry first copies provisional rights. Only acceptance clears pending_entry
-- while retaining play rights. Refusal deletes the row or restores prior rights.
CREATE TRIGGER owner_join AFTER UPDATE OF pending_entry ON clockgrove.world_memberships
  FOR EACH ROW WHEN (OLD.pending_entry IS NOT NULL AND NEW.pending_entry IS NULL
    AND 'runtime:world-command'=ANY(NEW.grants) AND NOT ('actor'=ANY(NEW.roles))
    AND clockgrove.membership_in_force(NEW))
  EXECUTE FUNCTION clockgrove.record_owner_event('join');
CREATE TRIGGER owner_visit AFTER INSERT OR UPDATE OF guest_seen_at ON clockgrove.member_feed_cursors
  FOR EACH ROW WHEN (NEW.guest_seen_at IS NOT NULL)
  EXECUTE FUNCTION clockgrove.record_owner_event('idle');
CREATE TRIGGER owner_act AFTER INSERT ON clockgrove.authority_decisions
  FOR EACH ROW WHEN (NEW.outcome='allow' AND NEW.inputs->>'principalId' NOT LIKE 'system:%'
    AND NOT (NEW.inputs->'roles' ? 'actor'))
  EXECUTE FUNCTION clockgrove.record_owner_event('idle');

CREATE FUNCTION clockgrove.owner_event_page(t text, parent text, tl text, place text,
  requested text, delay_ms bigint, after_ms bigint, after_position bigint, page_size integer)
RETURNS TABLE(child text, line text, happened bigint, checkpoint bigint, seq bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  cutoff bigint;
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE OR NOT EXISTS (
    SELECT FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,parent,tl,place)
      AND l.kind='live' AND l.state='active'
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
      AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles))
      AND 'runtime:world-inspect'=ANY(m.grants) AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence'
  ) THEN RAISE EXCEPTION 'town owner required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(t,parent)::text,2791));
  cutoff := floor(extract(epoch FROM clock_timestamp())*1000);
  IF after_position IS NULL THEN
    RETURN QUERY SELECT NULL::text,NULL::text,cutoff,cutoff,coalesce(max(e.position),0)
      FROM clockgrove_birth.owner_events e WHERE e.tenant_id=t AND e.town=parent AND e.kind=requested;
  ELSIF requested='idle' AND delay_ms>0 THEN
    RETURN QUERY SELECT e.world_id,e.timeline_id,e.at_ms+delay_ms,greatest(e.at_ms+delay_ms,e.visible_ms),e.position
      FROM clockgrove_birth.owner_events e
      WHERE e.tenant_id=t AND e.town=parent AND e.kind='idle'
        AND e.visible_ms>=after_ms-delay_ms
        AND (greatest(e.at_ms+delay_ms,e.visible_ms),e.position)>(after_ms,after_position)
        AND e.at_ms<=cutoff-delay_ms AND (e.until_ms IS NULL OR e.until_ms-e.at_ms>=delay_ms)
      ORDER BY greatest(e.at_ms+delay_ms,e.visible_ms),e.position LIMIT least(greatest(page_size,0),101);
  ELSIF requested IN ('won','ended','started') THEN
    RETURN QUERY SELECT e.world_id,e.timeline_id,e.at_ms,e.at_ms,e.position
      FROM clockgrove_birth.owner_events e
      WHERE e.tenant_id=t AND e.town=parent AND e.kind=requested AND e.position>after_position
      ORDER BY e.position LIMIT least(greatest(page_size,0),101);
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.owner_event_page(text,text,text,text,text,bigint,bigint,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.owner_event_page(text,text,text,text,text,bigint,bigint,bigint,integer) TO clockgrove_runtime;

-- Subscriptions start live, including idle deadlines still ahead for existing worlds.
INSERT INTO clockgrove_birth.owner_events(tenant_id,town,world_id,timeline_id,kind,at_ms)
  SELECT k.tenant_id,k.town_world_id,k.world_id,l.timeline_id,'idle',
      floor(extract(epoch FROM greatest(w.created_at, (
        SELECT max(greatest(m.committed_at,c.guest_seen_at))
          FROM clockgrove.world_memberships m
          LEFT JOIN clockgrove.member_feed_cursors c USING (tenant_id,world_id,timeline_id,principal_id)
         WHERE m.tenant_id=k.tenant_id AND m.world_id=k.world_id AND m.timeline_id=l.timeline_id
           AND m.pending_entry IS NULL AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
      ), (
        SELECT max(d.decided_at) FROM clockgrove.authority_decisions d
         WHERE d.tenant_id=k.tenant_id AND d.world_id=k.world_id AND d.timeline_id=l.timeline_id
           AND d.outcome='allow' AND d.inputs->>'principalId' NOT LIKE 'system:%'
           AND NOT (d.inputs->'roles' ? 'actor')
      )))*1000)::bigint
    FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.worlds w USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE k.town_world_id IS NOT NULL AND NOT k.surrendered AND w.lifecycle_status='ready'
      AND l.kind='live' AND l.state='active';

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  -- Wait for in-flight foreign key references before taking the deletion snapshot.
  PERFORM 1 FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed) FOR UPDATE;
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
  d_player_history AS (DELETE FROM clockgrove.player_history WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_requests AS (DELETE FROM clockgrove.hint_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_rulings AS (DELETE FROM clockgrove.hint_rulings WHERE tenant_id = t AND town_id = ANY (doomed)),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70 AS (DELETE FROM clockgrove.inspector_accesses WHERE tenant_id = t AND world_id = ANY (doomed)),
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
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;
