-- The UUID is generated here, never taken from the request. It names both the
-- intake and its possible clean object. Checked words live on the player's item.
CREATE TABLE clockgrove.player_media_checks (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  job uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender text NOT NULL CHECK (sender <> ''),
  kind text NOT NULL CHECK (kind IN ('photo','sound')),
  mode text NOT NULL CHECK (mode IN ('open','invited')),
  budget_world text NOT NULL,
  ceiling bigint NOT NULL CHECK (ceiling BETWEEN 1 AND 9007199254740991),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','file','words','refused')),
  -- Fixed factory refusal categories keep counters bounded and content-free.
  category text CHECK (category IN ('ticket','too-large','unsupported-type','photos-off',
    'not-accepted','sexual-content','bank-card','id-document','personal-text','child','words',
    'no-words','violence','hate','bad-language','edited','check-failed','timeout','budget','busy','matched')),
  appeal text CHECK (appeal IN ('open','upheld','overturned')),
  appealed_at timestamptz,
  -- Same deadline as begin_world_media, including startup and settlement.
  expires_at timestamptz DEFAULT clock_timestamp() + interval '5 minutes',
  CHECK ((state='refused') = (category IS NOT NULL)),
  CHECK (appeal IS NULL OR state='refused'),
  CHECK ((appeal IS NULL) = (appealed_at IS NULL)),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.player_media_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_media_checks FORCE ROW LEVEL SECURITY;
CREATE INDEX player_media_world ON clockgrove.player_media_checks (tenant_id,world_id);
CREATE INDEX player_media_due ON clockgrove.player_media_checks (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX player_media_appeals ON clockgrove.player_media_checks (tenant_id,world_id,appealed_at)
  WHERE appeal IS NOT NULL;

CREATE TABLE clockgrove.player_media_counts (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  outcome text NOT NULL,
  total bigint NOT NULL,
  PRIMARY KEY (tenant_id,world_id,outcome),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds
);
ALTER TABLE clockgrove.player_media_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_media_counts FORCE ROW LEVEL SECURITY;

-- Survives world retirement. No sender, file, words or storage credentials.
CREATE TABLE clockgrove.player_media_removals (
  tenant_id text NOT NULL,
  digest text NOT NULL,
  job uuid PRIMARY KEY,
  next_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  attempts bigint NOT NULL DEFAULT 0
);
ALTER TABLE clockgrove.player_media_removals ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.player_media_removals FORCE ROW LEVEL SECURITY;
CREATE INDEX player_media_retry ON clockgrove.player_media_removals (next_at);
CREATE INDEX player_media_backlog ON clockgrove.player_media_removals (tenant_id,digest);

CREATE FUNCTION clockgrove.require_media_account(t text,w text) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM 'system:world:' || w THEN
    RAISE EXCEPTION 'world media refused' USING ERRCODE='42501';
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.require_media_account(text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.begin_player_media(t text,w text,player text,medium text,policy text,
  allowance bigint,reserve bigint) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE town text := clockgrove.governing_world(t,w); id uuid;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  IF clockgrove.world_is_ready(t,w) IS NOT TRUE THEN RETURN NULL; END IF;
  -- Serialize with pictures and sound, including in worlds governed by a town.
  INSERT INTO clockgrove.rerun_budgets(tenant_id,world_id,purpose,limit_microusd)
    VALUES(t,town,'media',allowance)
    ON CONFLICT (tenant_id,world_id,purpose) DO UPDATE SET limit_microusd=excluded.limit_microusd;
  UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd+reserve
    WHERE tenant_id=t AND world_id=town AND purpose='media'
      AND reserve>0 AND reserve<=limit_microusd-charged_microusd;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.player_media_checks(tenant_id,world_id,sender,kind,mode,budget_world,ceiling)
    VALUES(t,w,player,medium,policy,town,reserve) RETURNING job INTO id;
  INSERT INTO clockgrove.player_media_counts VALUES(t,w,'held',1)
    ON CONFLICT (tenant_id,world_id,outcome) DO UPDATE SET total=player_media_counts.total+1;
  RETURN id;
END $$;

-- Lock just this intake before writing the clean object. The caller commits
-- finish and the player's record together. A rollback leaves a pending job.
CREATE FUNCTION clockgrove.lock_player_media(t text,w text,id uuid,player text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  PERFORM FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w AND job=id
    AND sender=player AND state='pending' AND expires_at>clock_timestamp() FOR UPDATE;
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.finish_player_media(t text,w text,id uuid,player text,cost bigint,
  result text,reason text,appealable boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE held bigint; town text;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  IF result NOT IN ('file','words','refused') THEN RETURN false; END IF;
  UPDATE clockgrove.player_media_checks SET state=result,category=reason,
    expires_at=CASE WHEN result='refused' THEN clock_timestamp()+interval '30 days' END
    WHERE tenant_id=t AND world_id=w AND job=id AND sender=player AND state='pending'
      AND expires_at>clock_timestamp()
    RETURNING ceiling,budget_world INTO held,town;
  IF NOT FOUND THEN RETURN false; END IF;
  IF cost BETWEEN 0 AND held THEN
    UPDATE clockgrove.rerun_budgets SET charged_microusd=charged_microusd-(held-cost)
      WHERE tenant_id=t AND world_id=town AND purpose='media';
  END IF;
  INSERT INTO clockgrove.player_media_counts VALUES(t,w,coalesce(reason,'passed'),1)
    ON CONFLICT (tenant_id,world_id,outcome) DO UPDATE SET total=player_media_counts.total+1;
  IF result='refused' AND (appealable IS NOT TRUE OR reason IN ('matched','budget')) THEN
    DELETE FROM clockgrove.player_media_checks WHERE job=id;
  END IF;
  RETURN true;
END $$;

CREATE FUNCTION clockgrove.drop_player_media(t text,w text,id uuid,player text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  DELETE FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w
    AND job=id AND sender=player AND state IN ('file','words');
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.queue_player_media_removal() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  INSERT INTO clockgrove.player_media_removals(tenant_id,digest,job)
    VALUES(OLD.tenant_id,clockgrove.media_world_digest(OLD.tenant_id,OLD.world_id),OLD.job);
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION clockgrove.queue_player_media_removal() FROM PUBLIC;
CREATE TRIGGER player_media_removal AFTER DELETE ON clockgrove.player_media_checks
  FOR EACH ROW WHEN (OLD.state IN ('pending','file')) EXECUTE FUNCTION clockgrove.queue_player_media_removal();

-- Same page and retry interval as claim_expired_media. An unanswered check
-- keeps its full charge. Never hold a database lock while erasing an object.
CREATE FUNCTION clockgrove.claim_player_media_removals() RETURNS TABLE(id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  DELETE FROM clockgrove.player_media_checks WHERE job IN (
    SELECT job FROM clockgrove.player_media_checks WHERE expires_at<=statement_timestamp()
    ORDER BY expires_at LIMIT 20 FOR UPDATE SKIP LOCKED);
  RETURN QUERY WITH due AS (
    SELECT job FROM clockgrove.player_media_removals WHERE next_at<=statement_timestamp()
      ORDER BY next_at LIMIT 20 FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.player_media_removals r SET next_at=statement_timestamp()+interval '5 minutes',
    attempts=attempts+1 FROM due WHERE r.job=due.job RETURNING r.job;
END $$;

CREATE FUNCTION clockgrove.confirm_player_media_removal(id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove.player_media_removals WHERE job=id AND attempts>0
$$;

CREATE FUNCTION clockgrove.player_media_appeal(t text,w text,id uuid,player text,submit boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE answer text;
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  IF submit THEN
    -- Serialize trimming against other submissions. Preserve the existing
    -- 1,000 appeal review limit, retiring decided appeals first.
    PERFORM FROM clockgrove.player_media_counts WHERE tenant_id=t AND world_id=w AND outcome='held' FOR UPDATE;
    UPDATE clockgrove.player_media_checks SET appeal='open',appealed_at=clock_timestamp(),expires_at=NULL
      WHERE tenant_id=t AND world_id=w AND job=id AND sender=player AND state='refused'
        AND appeal IS NULL AND expires_at>clock_timestamp();
    IF FOUND THEN
      DELETE FROM clockgrove.player_media_checks WHERE job IN (
        SELECT job FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w AND appeal IS NOT NULL
          ORDER BY (appeal='open') DESC,appealed_at DESC,job OFFSET 1000);
    END IF;
  END IF;
  SELECT appeal INTO answer FROM clockgrove.player_media_checks
    WHERE tenant_id=t AND world_id=w AND job=id AND sender=player;
  RETURN answer;
END $$;

CREATE FUNCTION clockgrove.decide_player_media(t text,w text,id uuid,decision text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  UPDATE clockgrove.player_media_checks SET appeal=decision
    WHERE tenant_id=t AND world_id=w AND job=id AND appeal='open' AND decision IN ('upheld','overturned');
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.player_media_report(t text,w text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  RETURN jsonb_build_object(
    'counts',coalesce((SELECT jsonb_object_agg(outcome,total) FROM clockgrove.player_media_counts
      WHERE tenant_id=t AND world_id=w),'{}'),
    'chargedMicrousd',coalesce((SELECT charged_microusd FROM clockgrove.rerun_budgets
      WHERE tenant_id=t AND world_id=clockgrove.governing_world(t,w) AND purpose='media'),0),
    'appeals',coalesce((SELECT jsonb_agg(jsonb_build_object('id',job,'sender',sender,'category',category,
      'mode',mode,'at',appealed_at,'status',appeal) ORDER BY appealed_at DESC,job)
      FROM clockgrove.player_media_checks WHERE tenant_id=t AND world_id=w AND appeal IS NOT NULL),'[]'),
    'removals',coalesce((SELECT jsonb_agg(page) FROM (
      SELECT job,attempts,next_at FROM clockgrove.player_media_removals
        WHERE tenant_id=t AND digest=clockgrove.media_world_digest(t,w)
        ORDER BY next_at,job LIMIT 20) page),'[]'));
END $$;

REVOKE ALL ON FUNCTION
  clockgrove.begin_player_media(text,text,text,text,text,bigint,bigint),
  clockgrove.lock_player_media(text,text,uuid,text),
  clockgrove.finish_player_media(text,text,uuid,text,bigint,text,text,boolean),
  clockgrove.drop_player_media(text,text,uuid,text),
  clockgrove.claim_player_media_removals(),
  clockgrove.confirm_player_media_removal(uuid),
  clockgrove.player_media_appeal(text,text,uuid,text,boolean),
  clockgrove.decide_player_media(text,text,uuid,text),
  clockgrove.player_media_report(text,text)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  clockgrove.begin_player_media(text,text,text,text,text,bigint,bigint),
  clockgrove.lock_player_media(text,text,uuid,text),
  clockgrove.finish_player_media(text,text,uuid,text,bigint,text,text,boolean),
  clockgrove.drop_player_media(text,text,uuid,text),
  clockgrove.claim_player_media_removals(),
  clockgrove.confirm_player_media_removal(uuid),
  clockgrove.player_media_appeal(text,text,uuid,text,boolean),
  clockgrove.decide_player_media(text,text,uuid,text),
  clockgrove.player_media_report(text,text)
TO clockgrove_runtime;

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
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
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
  d78 AS (DELETE FROM clockgrove.media_desk_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_desk_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_desk_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_desk_tickets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  -- Sibling deletes share this statement's snapshot, so both source tables are still visible.
  expired_media AS (
    INSERT INTO clockgrove_birth.expired_media (tenant_id,digest,sender,upload,subject)
      SELECT t, clockgrove.media_world_digest(t,world_id), principal_id, false, item_id
        FROM clockgrove.media_desk_items WHERE tenant_id = t AND world_id = ANY (doomed) AND state <> 'erased'
      UNION ALL
      SELECT t, clockgrove.media_world_digest(t,world_id), principal_id, item_id IS NULL, coalesce(item_id,ticket_id)
        FROM clockgrove.media_desk_tickets WHERE tenant_id = t AND world_id = ANY (doomed)
      ON CONFLICT DO NOTHING
  ),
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
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;
