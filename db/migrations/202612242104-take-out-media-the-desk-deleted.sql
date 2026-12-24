-- Items the media desk no longer keeps (issue 1930): the desk's message says so, or the world finds out by
-- comparing its own ids with the desk's. Either way the item is queued until nothing of it is left.

-- `compared_at`: when the desk was last asked about a kept item; `missing`: it said then that it has
-- none. One such answer may only mean that the world is erasing the item itself just now.
ALTER TABLE clockgrove.media_desk_items ADD COLUMN compared_at timestamptz,
  ADD COLUMN missing boolean NOT NULL DEFAULT false;
CREATE INDEX media_desk_items_compare_idx ON clockgrove.media_desk_items
  (missing DESC, (coalesce(compared_at, recorded_at))) WHERE state = 'kept';
CREATE INDEX media_desk_items_kept_idx ON clockgrove.media_desk_items (item_id) WHERE state = 'kept';

CREATE TABLE clockgrove.media_desk_gone (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  item_id text NOT NULL,
  principal_id text NOT NULL,
  tries integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, world_id, item_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_desk_gone ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_desk_gone FORCE ROW LEVEL SECURITY;
CREATE INDEX media_desk_gone_next_idx ON clockgrove.media_desk_gone (next_at);

-- The desk's verified message, which names the world by its digest (worldIssuer) and the item by its
-- sender: queues the item and answers with its world; nothing for an item that isn't kept there.
CREATE FUNCTION clockgrove.media_desk_told(digest text, sender text, item text)
RETURNS TABLE(tenant_id text, world_id text)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.media_desk_gone AS gone (tenant_id, world_id, item_id, principal_id)
    SELECT kept.tenant_id, kept.world_id, kept.item_id, kept.principal_id FROM clockgrove.media_desk_items AS kept
     WHERE kept.item_id = item AND kept.state = 'kept' AND kept.principal_id = sender
       AND digest = encode(sha256(convert_to(kept.tenant_id, 'UTF8') || '\x00'::bytea || convert_to(kept.world_id, 'UTF8')), 'hex')
    ON CONFLICT ON CONSTRAINT media_desk_gone_pkey DO UPDATE SET next_at = least(gone.next_at, statement_timestamp())
    RETURNING gone.tenant_id, gone.world_id
$$;
REVOKE ALL ON FUNCTION clockgrove.media_desk_told(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_desk_told(text,text,text) TO clockgrove_runtime;

-- Takes up to `most` kept items due to be compared, of any world: an hour after the last time, or ten
-- minutes after the desk first said an item is missing. Taking one counts as asking, so an item whose
-- desk didn't answer waits its turn again.
CREATE FUNCTION clockgrove.media_desk_compare_due(most integer) RETURNS TABLE(tenant_id text, world_id text, item_id text)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT kept.tenant_id, kept.world_id, kept.item_id FROM clockgrove.media_desk_items AS kept
     WHERE kept.state = 'kept' AND coalesce(kept.compared_at, kept.recorded_at)
       <= statement_timestamp() - CASE WHEN kept.missing THEN interval '10 minutes' ELSE interval '1 hour' END
     ORDER BY kept.missing DESC, coalesce(kept.compared_at, kept.recorded_at) LIMIT most FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.media_desk_items AS kept SET compared_at = statement_timestamp() FROM due
   WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (due.tenant_id, due.world_id, due.item_id)
  RETURNING kept.tenant_id, kept.world_id, kept.item_id
$$;
REVOKE ALL ON FUNCTION clockgrove.media_desk_compare_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_desk_compare_due(integer) TO clockgrove_runtime;

-- Records the desk's answer about a world's `asked` items, `gone` being those it doesn't keep: one
-- missing for the second time is queued.
CREATE FUNCTION clockgrove.media_desk_compared(t text, w text, asked text[], gone text[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.media_desk_gone (tenant_id, world_id, item_id, principal_id)
    SELECT kept.tenant_id, kept.world_id, kept.item_id, kept.principal_id FROM clockgrove.media_desk_items AS kept
     WHERE kept.tenant_id = t AND kept.world_id = w AND kept.item_id = ANY (asked) AND kept.item_id = ANY (gone)
       AND kept.state = 'kept' AND kept.missing
    ON CONFLICT DO NOTHING;
  UPDATE clockgrove.media_desk_items AS kept SET missing = kept.item_id = ANY (gone)
   WHERE kept.tenant_id = t AND kept.world_id = w AND kept.item_id = ANY (asked) AND kept.state = 'kept'
     AND kept.missing <> (kept.item_id = ANY (gone));
$$;
REVOKE ALL ON FUNCTION clockgrove.media_desk_compared(text,text,text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_desk_compared(text,text,text[],text[]) TO clockgrove_runtime;

-- Takes up to `most` queued items to finish, of any world, or the one named: the next try comes after a
-- wait that grows from two minutes to a day. `held`: its words are still kept.
CREATE FUNCTION clockgrove.media_desk_gone_due(most integer, named text)
RETURNS TABLE(tenant_id text, world_id text, item_id text, principal_id text, held boolean)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT gone.tenant_id, gone.world_id, gone.item_id FROM clockgrove.media_desk_gone AS gone
     WHERE gone.next_at <= statement_timestamp() AND (named IS NULL OR gone.item_id = named)
     ORDER BY gone.next_at LIMIT most FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.media_desk_gone AS gone SET tries = gone.tries + 1,
      next_at = statement_timestamp() + least(interval '1 day', interval '2 minutes' * (gone.tries + 1) * (gone.tries + 1))
    FROM due WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (due.tenant_id, due.world_id, due.item_id)
  RETURNING gone.tenant_id, gone.world_id, gone.item_id, gone.principal_id, EXISTS (
    SELECT 1 FROM clockgrove.media_desk_items AS kept
     WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (gone.tenant_id, gone.world_id, gone.item_id)
       AND kept.state <> 'erased')
$$;
REVOKE ALL ON FUNCTION clockgrove.media_desk_gone_due(integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_desk_gone_due(integer,text) TO clockgrove_runtime;

-- Forgets a queued item as whoever brought it would (forget_media_thing), whether or not it became a
-- thing. The caller holds the item's lock.
CREATE FUNCTION clockgrove.forget_gone_media(t text, w text, item text) RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  thing text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM clockgrove.media_desk_gone AS gone
    WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)) THEN
    RAISE EXCEPTION 'media item not gone' USING ERRCODE = '42501';
  END IF;
  SELECT e.payload ->> 'objectId' INTO thing FROM clockgrove.events AS e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item LIMIT 1;
  IF thing IS NOT NULL THEN
    RETURN QUERY SELECT erased.storage_key FROM clockgrove.forget_media_thing(t, w, item, thing) AS erased;
  ELSE
    UPDATE clockgrove.media_desk_items AS kept SET state = 'erased', words = NULL, recorded_at = statement_timestamp()
     WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased';
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_gone_media(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forget_gone_media(text,text,text) TO clockgrove_runtime;

-- Where the thing a queued item became still stands: the places it was brought to, in timelines still
-- running. An archived one takes no command: its reads leave the thing out (forgotten_on_archive). A
-- branch shows nothing its parent has withdrawn.
CREATE FUNCTION clockgrove.gone_media_places(t text, w text, item text)
RETURNS TABLE(thing text, timeline_id text, space_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.payload ->> 'objectId', e.timeline_id, e.space_id FROM clockgrove.events AS e
    JOIN clockgrove.media_desk_gone AS gone ON (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)
    JOIN clockgrove.timelines AS line ON (line.tenant_id, line.world_id, line.timeline_id) = (t, w, e.timeline_id)
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item
     AND line.state = 'active'
     AND NOT EXISTS (SELECT 1 FROM clockgrove.events AS out WHERE out.tenant_id = t AND out.world_id = w
       AND out.timeline_id = e.timeline_id AND out.event_type = 'visitor.withdrawn'
       AND out.payload ->> 'objectId' = e.payload ->> 'objectId')
$$;
REVOKE ALL ON FUNCTION clockgrove.gone_media_places(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.gone_media_places(text,text,text) TO clockgrove_runtime;

-- Takes an item off the queue once its words are forgotten and nothing of it stands.
CREATE FUNCTION clockgrove.gone_media_done(t text, w text, item text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.media_desk_gone AS gone WHERE (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, item)
    AND NOT EXISTS (SELECT 1 FROM clockgrove.gone_media_places(t, w, item))
    AND NOT EXISTS (SELECT 1 FROM clockgrove.media_desk_items AS kept
      WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased');
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.gone_media_done(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.gone_media_done(text,text,text) TO clockgrove_runtime;

-- Whether the world itself, by its system principal, may take a thing out: its item is queued as gone
-- from the desk, and its words are forgotten.
CREATE FUNCTION clockgrove.desk_withdraws(t text, w text, thing text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.has_runtime_context(t) AND clockgrove.runtime_principal_id() = 'system:world:' || w
    AND NOT clockgrove.brought_media_held(t, w, thing)
    AND EXISTS (SELECT 1 FROM clockgrove.events AS e JOIN clockgrove.media_desk_gone AS gone
        ON (gone.tenant_id, gone.world_id, gone.item_id) = (t, w, e.payload ->> 'mediaId')
      WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'objectId' = thing)
$$;
REVOKE ALL ON FUNCTION clockgrove.desk_withdraws(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.desk_withdraws(text,text,text) TO clockgrove_runtime;

-- The forgotten things an archived branch never records as withdrawn: it takes no more commands, yet its
-- history can still be read. Nothing for any other timeline, whose own withdrawals say what left it.
CREATE FUNCTION clockgrove.forgotten_on_archive(t text, w text, tl text) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT f.object_id FROM clockgrove.media_forgettings AS f
    JOIN clockgrove.timelines AS line ON (line.tenant_id, line.world_id, line.timeline_id) = (t, w, tl)
   WHERE clockgrove.has_runtime_context(t) AND f.tenant_id = t AND f.world_id = w AND line.state = 'archived'
$$;
REVOKE ALL ON FUNCTION clockgrove.forgotten_on_archive(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forgotten_on_archive(text,text,text) TO clockgrove_runtime;

-- A kept world that expires takes its queued items with it.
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
  d79_gone AS (DELETE FROM clockgrove.media_desk_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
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
