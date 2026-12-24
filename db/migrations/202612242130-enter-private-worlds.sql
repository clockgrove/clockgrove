-- Private worlds are entered by invitation (issue 2165): who may enter, invitations, and an alarm that rests.
SET check_function_bodies = false;

DROP INDEX clockgrove.authority_decisions_world_idx;
CREATE INDEX authority_decisions_world_idx ON clockgrove.authority_decisions (tenant_id, world_id, decided_at);

-- Who may enter a private world (issue 2165). A kept world is entered from the town that started it:
-- whoever enters holds there what they hold in the town, so nobody gains a grant and every command,
-- read and refusal is the town's own.

-- The town a private world was started from, and who may enter it: anyone who names it, those invited,
-- or its keeper alone. No town: nobody enters it this way.
ALTER TABLE clockgrove_birth.kept_worlds ADD COLUMN town_world_id text;
ALTER TABLE clockgrove_birth.kept_worlds ADD COLUMN entry text NOT NULL DEFAULT 'invited'
  CONSTRAINT kept_worlds_entry_check CHECK (entry IN ('anyone', 'invited', 'one'));

-- The world's current invitation to play and its current one to watch, by the digest of their words. A
-- new one takes the last one's row, so the last stops working. They go with the world.
CREATE TABLE clockgrove_birth.world_invitations (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  kind text NOT NULL CONSTRAINT world_invitations_kind_check CHECK (kind IN ('play', 'watch')),
  digest text NOT NULL CONSTRAINT world_invitations_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, world_id, kind),
  UNIQUE (tenant_id, digest),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove_birth.kept_worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove_birth.world_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.world_invitations FORCE ROW LEVEL SECURITY;

-- Copies a person's memberships of the town to every space of the private world. A watcher keeps only
-- the right to observe what is public. A membership they already have there, a ban included, stays.
CREATE FUNCTION clockgrove.copy_town_membership(t text, w text, person text, watching boolean) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    SELECT k.tenant_id, k.world_id, p.timeline_id, p.space_id, m.principal_id,
        'membership-' || left(encode(sha256(convert_to(k.world_id || E'\n' || m.principal_id, 'UTF8')), 'hex'), 16)
          || '-' || left(encode(sha256(convert_to(p.space_id, 'UTF8')), 'hex'), 8),
        m.persona_id,
        CASE WHEN NOT watching THEN m.roles WHEN 'world-guest' = ANY (m.roles)
          THEN ARRAY['world-guest', 'world-watcher'] ELSE ARRAY['world-watcher'] END,
        CASE WHEN watching THEN ARRAY['runtime:world-observe'] ELSE m.grants END,
        CASE WHEN watching THEN '{"version":1,"allowedCategories":["public_scene"]}'::jsonb ELSE m.privacy_ceiling END,
        now()
      FROM clockgrove_birth.kept_worlds k
      JOIN clockgrove.timeline_partitions p ON p.tenant_id = k.tenant_id AND p.world_id = k.world_id
      JOIN clockgrove.world_memberships m ON m.tenant_id = k.tenant_id AND m.world_id = k.town_world_id AND m.space_id = p.space_id
      JOIN clockgrove.timelines l ON l.tenant_id = m.tenant_id AND l.world_id = m.world_id AND l.timeline_id = m.timeline_id
     WHERE k.tenant_id = t AND k.world_id = w AND m.principal_id = person AND clockgrove.membership_in_force(m)
       AND l.kind = 'live' AND l.state = 'active' AND 'runtime:world-observe' = ANY (m.grants)
       AND NOT ('actor' = ANY (m.roles))
    ON CONFLICT DO NOTHING
$$;
REVOKE ALL ON FUNCTION clockgrove.copy_town_membership(text,text,text,boolean) FROM PUBLIC;

-- Opens a world its caller has just started, in the birth's own transaction: its keeper and the town's
-- owners enter. False when the caller may not act in the town, which undoes the birth.
CREATE FUNCTION clockgrove.open_world(t text, w text, town text, who text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  owner_id text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR NOT clockgrove.world_is_ready(t, town)
    OR EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id, k.world_id) = (t, town))
    OR NOT EXISTS (
      SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
      WHERE m.tenant_id = t AND m.world_id = town AND l.kind = 'live' AND l.state = 'active'
        AND m.principal_id = person AND NOT ('actor' = ANY (m.roles))
        AND 'runtime:world-command' = ANY (m.grants) AND clockgrove.membership_in_force(m)
    ) THEN
    RETURN false;
  END IF;
  UPDATE clockgrove_birth.kept_worlds k SET town_world_id = town, entry = who
   WHERE k.tenant_id = t AND k.world_id = w AND k.person_id = person AND k.town_world_id IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM clockgrove.copy_town_membership(t, w, person, false);
  FOR owner_id IN
    SELECT DISTINCT m.principal_id FROM clockgrove.world_memberships m
     WHERE m.tenant_id = t AND m.world_id = town AND 'owner' = ANY (m.roles)
       AND m.principal_id NOT LIKE 'system:%' AND clockgrove.membership_in_force(m)
  LOOP
    PERFORM clockgrove.copy_town_membership(t, w, owner_id, false);
  END LOOP;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.open_world(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.open_world(text,text,text,text) TO clockgrove_runtime;

-- Lets the caller into the world their invitation is to (`words`, its digest), or the one they name
-- (`asked`) when it is open to anyone or they are in it already. No row: they may not enter, and why
-- is not said. An invitation to play makes a watcher a player; one to watch takes nothing from a player.
CREATE FUNCTION clockgrove.enter_world(t text, asked text, words text)
RETURNS TABLE(entered_world_id text, entered_timeline_id text, entered_space_id text, entered_as text, world_entry text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  invited clockgrove_birth.world_invitations;
  kept clockgrove_birth.kept_worlds;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN
    RAISE EXCEPTION 'world entry refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO invited FROM clockgrove_birth.world_invitations i WHERE i.tenant_id = t AND i.digest = words;
  -- The row lock holds the world against its expiry until the caller is in.
  SELECT * INTO kept FROM clockgrove_birth.kept_worlds k
   WHERE k.tenant_id = t AND k.world_id = coalesce(invited.world_id, asked) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF invited.kind = 'play' THEN
    DELETE FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
      AND m.principal_id = person AND 'world-watcher' = ANY (m.roles) AND clockgrove.membership_in_force(m);
  END IF;
  IF invited.world_id IS NOT NULL OR (words IS NULL AND kept.entry = 'anyone') THEN
    PERFORM clockgrove.copy_town_membership(t, kept.world_id, person, coalesce(invited.kind = 'watch', false));
  END IF;
  RETURN QUERY
    SELECT m.world_id, m.timeline_id, m.space_id,
        CASE WHEN 'world-watcher' = ANY (m.roles) THEN 'watch' ELSE 'play' END, kept.entry
      FROM clockgrove.world_memberships m
      JOIN clockgrove.partition_states s USING (tenant_id, world_id, timeline_id, space_id)
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
     WHERE m.tenant_id = t AND m.world_id = kept.world_id AND m.principal_id = person
       AND clockgrove.membership_in_force(m) AND l.kind = 'live' AND l.state = 'active'
     LIMIT 1;
  IF FOUND THEN
    UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
     WHERE k.tenant_id = t AND k.world_id = kept.world_id;
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.enter_world(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.enter_world(text,text,text) TO clockgrove_runtime;

-- Replaces the world's invitation of one kind; only its keeper, while they are in it, may. 'one': the
-- world is its keeper's alone.
CREATE FUNCTION clockgrove.invite_to_world(t text, w text, invitation_kind text, words text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text;
BEGIN
  SELECT k.entry INTO who FROM clockgrove_birth.kept_worlds k
   WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t AND k.world_id = w
     AND k.person_id = clockgrove.runtime_principal_id()
     AND EXISTS (SELECT FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = w
       AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m))
   FOR UPDATE;
  IF NOT FOUND THEN RETURN 'refused'; END IF;
  IF who = 'one' THEN RETURN 'one'; END IF;
  INSERT INTO clockgrove_birth.world_invitations (tenant_id, world_id, kind, digest)
    VALUES (t, w, invitation_kind, words)
    ON CONFLICT ON CONSTRAINT world_invitations_pkey DO UPDATE SET digest = excluded.digest;
  RETURN 'invited';
END $$;
REVOKE ALL ON FUNCTION clockgrove.invite_to_world(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.invite_to_world(text,text,text,text) TO clockgrove_runtime;

-- Whether a private world's clock may rest until someone comes: no person has entered it or acted in
-- it for an hour. NULL for a town, which never rests. Its time still runs, and whoever comes catches
-- it up.
CREATE FUNCTION clockgrove.world_unattended(t text, w text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT k.played_at <= statement_timestamp() - make_interval(hours => 1)
      AND NOT EXISTS (SELECT FROM clockgrove.authority_decisions d
        WHERE d.tenant_id = t AND d.world_id = w AND d.outcome = 'allow'
          AND d.decided_at > statement_timestamp() - make_interval(hours => 1)
          AND d.inputs ->> 'principalId' NOT LIKE 'system:%' AND NOT (d.inputs -> 'roles' ? 'actor'))
    FROM clockgrove_birth.kept_worlds k
   WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t AND k.world_id = w
$$;
REVOKE ALL ON FUNCTION clockgrove.world_unattended(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_unattended(text,text) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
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
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;

CREATE OR REPLACE FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) RETURNS TABLE(admitted_principal_id text, admitted_persona_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  h text;
  guest text;
  persona text;
  linked text;
  fresh integer;
BEGIN
  IF coalesce(guest_issuer, '') = '' OR coalesce(guest_subject, '') = ''
     OR btrim(guest_issuer) <> guest_issuer OR btrim(guest_subject) <> guest_subject THEN
    RAISE EXCEPTION 'guest admission needs an unpadded issuer and subject' USING ERRCODE = '22023';
  END IF;
  -- FOR SHARE holds the world and timeline as they are until the admission commits.
  PERFORM 1 FROM clockgrove.worlds AS world
    JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
    WHERE world.tenant_id = guest_tenant_id AND world.world_id = guest_world_id
      AND world.lifecycle_status = 'ready' AND timeline.timeline_id = guest_timeline_id
      AND timeline.kind = 'live' AND timeline.state = 'active'
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'guest admission needs a ready world and a live timeline' USING ERRCODE = '22023';
  END IF;
  IF guest_issuer <> 'urn:clockgrove:private-games'
     AND guest_issuer !~ '^https://[^/?#[:space:]]+/private-games$' THEN
    RAISE EXCEPTION 'guest admission needs a private-game guest issuer' USING ERRCODE = '42501';
  END IF;
  -- The world's own opt-in, as its installed pack declares it: never the caller's word.
  PERFORM 1 FROM clockgrove_birth.pack_installations AS installation
    JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
    WHERE installation.tenant_id = guest_tenant_id AND installation.world_id = guest_world_id
      AND resource.resource_kind = 'policies'
      AND convert_from(resource.content, 'UTF8')::jsonb->>'type' = 'clockgrove.visitor-policy'
      AND convert_from(resource.content, 'UTF8')::jsonb->'sharedGuests' = 'true'::jsonb;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'this world does not let guests join its shared space' USING ERRCODE = '42501';
  END IF;
  h := encode(sha256(convert_to(guest_issuer || E'\n' || guest_subject, 'UTF8')), 'hex');
  guest := 'guest:' || h;
  persona := 'persona-guest-' || left(h, 16);
  -- A private world is entered from its town (28_world_entry.sql): only a guest already in it comes back.
  IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds AS kept
      WHERE kept.tenant_id = guest_tenant_id AND kept.world_id = guest_world_id)
     AND NOT EXISTS (SELECT FROM clockgrove.world_memberships AS inside
      WHERE inside.tenant_id = guest_tenant_id AND inside.world_id = guest_world_id
        AND inside.principal_id = guest AND clockgrove.membership_in_force(inside)) THEN
    RAISE EXCEPTION 'a private world is entered by invitation' USING ERRCODE = '42501';
  END IF;
  -- Admissions to one timeline queue, so concurrent guests cannot pass the cap together.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'admit_world_guest' || E'\n' || guest_tenant_id || E'\n' || guest_world_id || E'\n' || guest_timeline_id, 0));
  INSERT INTO clockgrove_management.principals (principal_id, revoked_at) VALUES (guest, NULL)
    ON CONFLICT ON CONSTRAINT principals_pkey DO NOTHING;
  INSERT INTO clockgrove_management.identity_links
      (issuer, subject, external_identity_id, principal_id, linked_by_issuer, linked_by_subject)
    VALUES (guest_issuer, guest_subject, 'identity-guest-' || h, guest, guest_issuer, guest_subject)
    ON CONFLICT ON CONSTRAINT identity_links_pkey DO NOTHING;
  -- A new link is a new guest: only a new guest counts against the cap.
  GET DIAGNOSTICS fresh = ROW_COUNT;
  SELECT link.principal_id INTO linked FROM clockgrove_management.identity_links AS link
    JOIN clockgrove_management.principals AS principal USING (principal_id)
    WHERE link.issuer = guest_issuer AND link.subject = guest_subject
      AND link.revoked_at IS NULL AND principal.revoked_at IS NULL;
  IF linked IS DISTINCT FROM guest THEN
    RAISE EXCEPTION 'guest identity is linked elsewhere or revoked' USING ERRCODE = '22023';
  END IF;
  IF fresh = 1 AND (
       SELECT count(DISTINCT m.principal_id) FROM clockgrove.world_memberships AS m
        WHERE m.tenant_id = guest_tenant_id AND m.world_id = guest_world_id
          AND m.timeline_id = guest_timeline_id AND 'world-guest' = ANY (m.roles)
          AND clockgrove.membership_in_force(m)) >= 1024 THEN
    RAISE EXCEPTION 'world-full' USING ERRCODE = '53400';
  END IF;
  INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) VALUES (guest_tenant_id, guest)
    ON CONFLICT ON CONSTRAINT tenant_principals_pkey DO NOTHING;
  -- A space the guest already has a membership of, revoked or banned included, keeps it untouched.
  INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    SELECT DISTINCT guest_tenant_id, guest_world_id, guest_timeline_id, p.space_id, guest,
        'membership-guest-' || left(h, 16) || '-' || left(encode(sha256(convert_to(p.space_id, 'UTF8')), 'hex'), 8),
        persona, ARRAY['world-member', 'world-guest'],
        ARRAY['runtime:world-observe', 'runtime:world-command'],
        '{"version":1,"allowedCategories":["public_scene"]}'::jsonb, now()
      FROM clockgrove.timeline_partitions AS p
      WHERE p.tenant_id = guest_tenant_id AND p.world_id = guest_world_id
        AND p.timeline_id = guest_timeline_id
    ON CONFLICT DO NOTHING;
  RETURN QUERY SELECT guest, persona;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.review_visitor_speech() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  opts clockgrove.visitor_moderation_settings;
  targets text[];
  flagged boolean;
BEGIN
  SELECT * INTO opts FROM clockgrove.visitor_moderation_settings
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF opts.terms IS NULL THEN
    targets := NULL;
  ELSIF NEW.payload->>'kind'='whisper' THEN
    -- A whisper to a character has no recipient principal.
    targets := CASE WHEN NEW.payload ? 'recipientPrincipalId'
      THEN ARRAY[NEW.payload->>'recipientPrincipalId'] ELSE '{}' END;
  ELSE
    -- Match the locked visitor anchor, including inherited branch presence.
    WITH cut AS (
      SELECT * FROM clockgrove.public_graph_fork_cut(NEW.tenant_id,NEW.world_id,NEW.timeline_id)
        WHERE partition_id=NEW.partition_id
    ), latest AS (
      SELECT DISTINCT ON (e.principal_id,e.attribution->>'worldMembershipId',e.attribution->>'personaId')
        e.principal_id,e.attribution->>'worldMembershipId' AS membership_id,
        e.attribution->>'personaId' AS persona_id,e.payload
      FROM clockgrove.events e
      WHERE e.tenant_id=NEW.tenant_id AND e.world_id=NEW.world_id AND e.partition_id=NEW.partition_id
        AND e.space_id=NEW.space_id AND e.event_type='VisitorTransition' AND e.privacy_class='public_scene'
        AND e.principal_id<>NEW.principal_id AND e.partition_sequence<NEW.partition_sequence
        AND (e.timeline_id=NEW.timeline_id OR EXISTS (SELECT FROM cut
          WHERE e.timeline_id=cut.parent_timeline_id AND e.partition_sequence<=cut.head_sequence))
      ORDER BY e.principal_id,e.attribution->>'worldMembershipId',e.attribution->>'personaId',e.partition_sequence DESC
    ), listeners AS MATERIALIZED (
      SELECT m.principal_id,m.persona_id
      FROM latest l JOIN clockgrove.world_memberships m USING (principal_id,membership_id,persona_id)
      LEFT JOIN cut ON true
      LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=NEW.tenant_id AND f.world_id=NEW.world_id
        AND f.branch_timeline_id=NEW.timeline_id
      CROSS JOIN LATERAL (SELECT f.physical_members->NEW.space_id->m.principal_id AS facts,
        clockgrove.branch_membership_revoked(NEW.tenant_id,NEW.world_id,NEW.timeline_id,
          NEW.space_id,m.principal_id) AS revoked) pinned
      WHERE l.payload->>'spaceId'=NEW.payload->>'spaceId' AND l.payload->>'kind'<>'left'
        AND m.tenant_id=NEW.tenant_id AND m.world_id=NEW.world_id AND m.space_id=NEW.space_id
        AND m.timeline_id=coalesce(cut.parent_timeline_id,NEW.timeline_id)
        AND clockgrove.membership_in_force(m) AND m.principal_id NOT LIKE 'system:%'
        AND NOT ('actor'=ANY(m.roles)) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
        AND m.grants && ARRAY['runtime:world-observe','runtime:world-command']
        AND (cut.parent_timeline_id IS NULL OR (
          facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
          AND facts->'categories' ? 'public_scene' AND NOT pinned.revoked
          AND (('runtime:world-observe'=ANY(m.grants) AND facts->'grants' ? 'runtime:world-observe')
            OR ('runtime:world-command'=ANY(m.grants) AND facts->'grants' ? 'runtime:world-command'))))
      FOR SHARE OF m
    ), named AS (
      SELECT principal_id FROM listeners
      WHERE EXISTS (
        SELECT FROM unnest(ARRAY[principal_id,persona_id]) AS name
        -- Opaque IDs can contain regular expression punctuation.
        WHERE length(name) BETWEEN 1 AND length(NEW.payload->>'text')
          AND (NEW.payload->>'text') ~ ('(?i)(^|[^[:alnum:]_])' ||
            regexp_replace(name,'([\\.^$|?*+(){}\[\]])','\\\1','g') || '($|[^[:alnum:]_])'))
    )
    SELECT ARRAY(SELECT principal_id FROM named
      UNION SELECT principal_id FROM listeners WHERE NOT EXISTS (SELECT FROM named)
      ORDER BY principal_id) INTO targets;
  END IF;

  -- Take the counter lock after recipient membership locks, in the same
  -- order as removal. A mute remains effective after recording is disabled.
  IF opts.terms IS NOT NULL THEN
    UPDATE clockgrove.visitor_moderation_settings SET last_id=last_id+1
      WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id RETURNING last_id INTO opts.last_id;
  END IF;
  IF EXISTS (SELECT FROM clockgrove.visitor_moderator_actions
    WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id AND speaker=NEW.principal_id AND action='mute')
  THEN RAISE EXCEPTION 'visitor speech refused' USING ERRCODE='CG151'; END IF;
  IF opts.terms IS NULL THEN RETURN NEW; END IF;
  SELECT EXISTS (SELECT FROM unnest(opts.terms) term
    -- PostgreSQL's q option quotes the entire remaining pattern, i folds case.
    WHERE (NEW.payload->>'text') ~ ('(?iq)' || term)) INTO flagged;
  INSERT INTO clockgrove.visitor_reviews
    VALUES(NEW.tenant_id, NEW.world_id, opts.last_id, NEW.event_id, NEW.principal_id, targets, flagged);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.brought_media_words(t text, w text, tl text, played_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT kept.words
    FROM clockgrove.events AS played
    JOIN clockgrove.media_desk_items AS kept
      ON (kept.tenant_id, kept.world_id, kept.item_id) = (played.tenant_id, played.world_id, played.payload ->> 'mediaId')
    LEFT JOIN LATERAL clockgrove.public_graph_fork_cut(t, w, tl) AS cut ON cut.partition_id = played.partition_id
   WHERE (played.tenant_id, played.world_id, played.timeline_id, played.event_id) = (t, w, tl, played_event)
     AND played.event_type = 'visitor.media' AND played.privacy_class = 'public_scene'
     AND clockgrove.runtime_can_access(t, 'public_scene')
     AND clockgrove.runtime_space_caller(t, w, tl, played.space_id)
     AND played.payload ->> 'spaceId' = coalesce((
       SELECT CASE WHEN visit.payload ->> 'kind' = 'left' THEN NULL ELSE visit.payload ->> 'spaceId' END
         FROM clockgrove.events AS visit
         JOIN clockgrove.world_memberships AS m
           ON (m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.principal_id, m.membership_id, m.persona_id)
            = (t, w, coalesce(cut.parent_timeline_id, tl), played.space_id, visit.principal_id,
               visit.attribution ->> 'worldMembershipId', visit.attribution ->> 'personaId')
          AND clockgrove.membership_in_force(m)
        WHERE (visit.tenant_id, visit.world_id, visit.partition_id, visit.space_id, visit.principal_id)
            = (t, w, played.partition_id, played.space_id, clockgrove.runtime_principal_id())
          AND visit.event_type = 'VisitorTransition' AND visit.privacy_class = 'public_scene'
          AND visit.partition_sequence < played.partition_sequence
          AND (visit.timeline_id = tl
            OR (visit.timeline_id = cut.parent_timeline_id AND visit.partition_sequence <= cut.head_sequence))
        ORDER BY visit.partition_sequence DESC LIMIT 1), played.space_id)
$$;
