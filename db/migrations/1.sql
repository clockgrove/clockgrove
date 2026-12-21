-- Issue 1754: one `scene.reference` decision per talk turn, kept with the turn's fiber and
-- metered as its own `scene_reference` usage. Existing turns keep their rows: the new columns
-- start empty (unsettled `false`), as a turn that never claimed the decision has them.

ALTER TABLE clockgrove.conversation_turn_fibers
  ADD COLUMN scene_reference jsonb,
  ADD COLUMN scene_reference_reserved_microusd bigint,
  ADD COLUMN scene_reference_dispatch jsonb,
  ADD COLUMN scene_reference_settled boolean DEFAULT false NOT NULL,
  ADD CONSTRAINT conversation_turn_fibers_scene_reference_reserved_check CHECK ((scene_reference_reserved_microusd >= 0)),
  ADD CONSTRAINT conversation_turn_fibers_scene_reference_dispatch_check CHECK (((scene_reference_dispatch IS NULL) = (scene_reference_reserved_microusd IS NULL)
      AND (scene_reference_dispatch IS NULL OR (jsonb_typeof(scene_reference_dispatch) = 'object'::text
        AND octet_length(scene_reference_dispatch::text) <= 4096)))),
  ADD CONSTRAINT conversation_turn_fibers_scene_reference_check CHECK ((scene_reference IS NULL
      OR (jsonb_typeof(scene_reference) = 'array'::text AND jsonb_array_length(scene_reference) <= 8
        AND octet_length(scene_reference::text) <= 4096)));

ALTER TABLE clockgrove.usage_events DROP CONSTRAINT usage_events_source_check,
  ADD CONSTRAINT usage_events_source_check CHECK ((source = ANY (ARRAY['run_step'::text, 'delivery_receipt'::text, 'wake_triage'::text, 'moderation_shadow'::text, 'offer_presentation'::text, 'actor_reply_shadow'::text, 'scene_reference'::text])));

ALTER TABLE clockgrove.usage_reservations DROP CONSTRAINT usage_reservations_source_check,
  ADD CONSTRAINT usage_reservations_source_check CHECK ((source = ANY (ARRAY['run_step'::text, 'wake_triage'::text, 'moderation_shadow'::text, 'scene_reference'::text])));

CREATE OR REPLACE FUNCTION clockgrove.guard_turn_fiber() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  phases constant text[] := ARRAY[
    'accepted', 'context_pending', 'context_ready', 'model_running', 'proposal_validating',
    'committing', 'finalizing', 'completed'
  ];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.preview_fixture_run_key IS NOT NULL THEN
      PERFORM clockgrove.require_paired_fixture(NEW.tenant_id,NEW.world_id,NEW.timeline_id,
        NEW.session_id,NEW.actor_id,NEW.principal_id,NEW.preview_fixture_run_key);
    END IF;
    IF NEW.preview_fixture_admission IS NOT NULL OR NEW.phase <> 'accepted' OR NEW.attempt <> 0 OR NEW.lease_epoch <> 0
       OR NEW.run_id IS NOT NULL OR NEW.reply_artifact_id IS NOT NULL
       OR NEW.proposal_artifact_id IS NOT NULL OR NEW.research_artifact_id IS NOT NULL
       OR NEW.research_model_steps<>0 OR NEW.research_model_answers<>0
       OR NEW.research_reserved_microusd<>0 OR NEW.research_known_cost_microusd<>0
       OR NEW.research_unknown_cost_count<>0 OR NEW.research_max_model_steps IS NOT NULL
       OR NEW.research_max_cost_microusd IS NOT NULL OR NEW.referral_checked OR NEW.referral IS NOT NULL
       OR NEW.referral_dispatched OR NEW.scene_reference IS NOT NULL
       OR NEW.scene_reference_reserved_microusd IS NOT NULL OR NEW.scene_reference_dispatch IS NOT NULL
       OR NEW.scene_reference_settled THEN
      RAISE EXCEPTION 'a turn starts accepted' USING ERRCODE = 'CG020';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('turn-fibers:' || NEW.tenant_id || ':' || NEW.session_id));
    IF (SELECT count(*) FROM clockgrove.conversation_turn_fibers
         WHERE tenant_id = NEW.tenant_id AND session_id = NEW.session_id) >= 1000 THEN
      RAISE EXCEPTION 'session turn limit reached' USING ERRCODE = 'CG021';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.preview_fixture_run_key IS DISTINCT FROM OLD.preview_fixture_run_key
     OR (OLD.preview_fixture_admission IS NOT NULL AND NEW.preview_fixture_admission IS DISTINCT FROM OLD.preview_fixture_admission) THEN
    RAISE EXCEPTION 'paired turn origin and decision are immutable' USING ERRCODE='CG020';
  END IF;
  IF OLD.referral_checked AND (NOT NEW.referral_checked OR NEW.referral IS DISTINCT FROM OLD.referral) THEN
    RAISE EXCEPTION 'a turn records its referral decision once' USING ERRCODE='CG020';
  END IF;
  IF OLD.scene_reference IS NOT NULL AND NEW.scene_reference IS DISTINCT FROM OLD.scene_reference THEN
    RAISE EXCEPTION 'a turn records its scene reference once' USING ERRCODE='CG020';
  END IF;
  IF OLD.scene_reference_reserved_microusd IS NOT NULL
     AND NEW.scene_reference_reserved_microusd IS DISTINCT FROM OLD.scene_reference_reserved_microusd THEN
    RAISE EXCEPTION 'a turn dispatches its scene reference decision once' USING ERRCODE='CG020';
  END IF;
  IF OLD.scene_reference_dispatch IS NOT NULL
     AND NEW.scene_reference_dispatch IS DISTINCT FROM OLD.scene_reference_dispatch
     OR OLD.scene_reference_settled AND NOT NEW.scene_reference_settled THEN
    RAISE EXCEPTION 'a turn settles its scene reference decision once' USING ERRCODE='CG020';
  END IF;
  IF OLD.referral_dispatched AND NOT NEW.referral_dispatched THEN
    RAISE EXCEPTION 'a turn dispatches its referral judgement once' USING ERRCODE='CG020';
  END IF;
  IF OLD.phase IN ('completed', 'rejected', 'cancelled', 'failed', 'abandoned') THEN
    RAISE EXCEPTION 'a finished turn never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.lease_epoch < OLD.lease_epoch
     OR (NEW.lease_epoch = OLD.lease_epoch AND NEW.attempt <> OLD.attempt)
     OR NEW.attempt < OLD.attempt THEN
    RAISE EXCEPTION 'a turn lease only moves forward' USING ERRCODE = 'CG020';
  END IF;
  IF NOT (OLD.phase = 'tool_completed' AND NEW.phase = 'model_running')
     AND NEW.phase = ANY (phases)
     AND array_position(phases, NEW.phase) < array_position(phases, OLD.phase) THEN
    RAISE EXCEPTION 'a turn phase only moves forward' USING ERRCODE = 'CG020';
  END IF;
  IF NOT (OLD.phase = 'tool_completed' AND NEW.phase = 'model_running' AND NEW.reply_artifact_id IS NULL AND NEW.proposal_artifact_id IS NULL OR OLD.phase='proposal_validating' AND NEW.phase='committing' AND NEW.proposal_artifact_id IS NULL AND NEW.outcome_code IN ('model_unavailable','model_steps_exhausted','cost_budget_exhausted','tool_calls_exhausted'))
     AND OLD.reply_artifact_id IS NOT NULL
     AND NEW.reply_artifact_id IS DISTINCT FROM OLD.reply_artifact_id THEN
    RAISE EXCEPTION 'a checkpointed answer never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NOT (OLD.phase = 'tool_completed' AND NEW.phase = 'model_running'
          AND NEW.reply_artifact_id IS NULL AND NEW.proposal_artifact_id IS NULL)
     AND OLD.reply_artifact_id IS NOT NULL
     AND NEW.answer_grounding IS DISTINCT FROM OLD.answer_grounding THEN
    RAISE EXCEPTION 'a checkpointed answer never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NOT (OLD.phase = 'tool_completed' AND NEW.phase = 'model_running' AND NEW.reply_artifact_id IS NULL AND NEW.proposal_artifact_id IS NULL OR OLD.phase='proposal_validating' AND NEW.phase='committing' AND NEW.proposal_artifact_id IS NULL AND NEW.outcome_code IN ('model_unavailable','model_steps_exhausted','cost_budget_exhausted','tool_calls_exhausted'))
     AND NEW.proposal_artifact_id IS DISTINCT FROM OLD.proposal_artifact_id
     AND (OLD.reply_artifact_id IS NOT NULL OR NEW.reply_artifact_id IS NULL) THEN
    RAISE EXCEPTION 'a proposal is checkpointed only with its answer' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.phase IN ('tool_waiting','approval_waiting','tool_completed') AND NOT (
      OLD.phase='proposal_validating' AND NEW.phase='tool_waiting' OR
      OLD.phase='tool_waiting' AND NEW.phase IN ('approval_waiting','tool_completed') OR
      OLD.phase='approval_waiting' AND NEW.phase IN ('tool_waiting','tool_completed') OR OLD.phase=NEW.phase) THEN
    RAISE EXCEPTION 'invalid tool checkpoint' USING ERRCODE='CG020';
  END IF;
  IF OLD.phase IN ('tool_waiting','approval_waiting','tool_completed') AND NEW.phase NOT IN
      (OLD.phase,'tool_completed','cancelled','failed','abandoned')
      AND NOT (OLD.phase='tool_waiting' AND NEW.phase='approval_waiting' OR OLD.phase='approval_waiting' AND NEW.phase='tool_waiting')
      AND NOT (OLD.phase='tool_completed' AND NEW.phase='model_running') THEN
    RAISE EXCEPTION 'tool result required before resume' USING ERRCODE='CG020';
  END IF;
  IF OLD.research_max_model_steps IS NOT NULL AND NEW.research_max_model_steps IS DISTINCT FROM OLD.research_max_model_steps
     OR OLD.research_max_cost_microusd IS NOT NULL AND NEW.research_max_cost_microusd IS DISTINCT FROM OLD.research_max_cost_microusd THEN
    RAISE EXCEPTION 'initial research envelope is immutable' USING ERRCODE='CG020';
  END IF;
  IF NEW.research_model_answers < OLD.research_model_answers
     OR NEW.research_model_steps < OLD.research_model_steps
     OR NEW.research_reserved_microusd < OLD.research_reserved_microusd
     OR NEW.research_known_cost_microusd < OLD.research_known_cost_microusd
     OR NEW.research_unknown_cost_count < OLD.research_unknown_cost_count THEN
    RAISE EXCEPTION 'research accounting never decreases' USING ERRCODE='CG020';
  END IF;
  -- A turn never finishes with its scene reference decision unaccounted for (issue 1754): one
  -- claimed but never recorded is metered when the turn ends, as one call of unknown tokens.
  IF NEW.phase IN ('completed', 'rejected', 'cancelled', 'failed', 'abandoned')
     AND NEW.scene_reference_dispatch IS NOT NULL AND NOT NEW.scene_reference_settled THEN
    NEW.scene_reference_settled := true;
    PERFORM clockgrove.meter_turn_scene_reference(NEW.tenant_id, NEW.session_id, NEW.message_id, NULL, 'unsettled');
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION clockgrove.admit_usage(t text, sess text, msg text, cat text, res text, src text, preview_provider_withheld boolean DEFAULT false, audit_paired_provider boolean DEFAULT false) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, world_id text, timeline_id text, space_id text, principal_id text, persona_id text, actor_id text, run_id text, resource text, preview_model boolean, budget_snapshots jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  sp text;
  b record;
  y clockgrove.usage_tallies%ROWTYPE;
  used bigint;
  unknown_at timestamptz;
  held bigint;
  subject text;
  why text := NULL;
  hook clockgrove.usage_admission_hooks%ROWTYPE;
  qualified boolean;
  md text;
  reservation bigint;
BEGIN
  IF cat NOT IN ('model_call', 'tool_call')
     OR src NOT IN ('run_step', 'wake_triage', 'moderation_shadow', 'actor_reply_shadow',
       'scene_reference')
     OR (src <> 'run_step' AND cat <> 'model_call')
     OR NOT clockgrove.runtime_can_access(t, 'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t, sess) THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
   WHERE x.tenant_id = t AND x.session_id = sess AND x.message_id = msg;
  IF NOT FOUND OR f.principal_id IS DISTINCT FROM clockgrove.runtime_principal_id() THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  SELECT c.space_id INTO STRICT sp FROM clockgrove.conversation_sessions c
   WHERE c.tenant_id = t AND c.session_id = sess;
  IF res IS NULL AND cat = 'model_call' AND src = 'run_step' THEN
    SELECT r.model INTO res FROM clockgrove.agent_runs r
     WHERE r.tenant_id = t AND r.run_id = f.run_id;
  END IF;
  IF f.preview_fixture_run_key IS NOT NULL THEN
    PERFORM clockgrove.require_paired_fixture(t,f.world_id,f.timeline_id,sess,f.actor_id,f.principal_id,f.preview_fixture_run_key);
    IF cat <> 'model_call' OR src <> 'run_step' OR res IS DISTINCT FROM 'scripted.paired-greeting-v1' THEN
      RAISE EXCEPTION 'paired turn admits only its declared fixture' USING ERRCODE='42501';
    END IF;
    SELECT * INTO STRICT f FROM clockgrove.conversation_turn_fibers x
      WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg FOR UPDATE;
    IF f.preview_fixture_admission IS NOT NULL THEN
      -- A retry reuses this reservation, subject to the current branch activity gate.
      IF NOT clockgrove.admit_preview_activity(t,f.world_id,f.timeline_id) THEN
        RETURN QUERY SELECT 'refused'::text,'branch_stopped'::text,NULL::text,NULL::text,f.world_id,
          f.timeline_id,sp,f.principal_id,f.persona_id,f.actor_id,f.run_id,res,true,NULL::jsonb;
        RETURN;
      END IF;
      RETURN QUERY SELECT CASE WHEN f.preview_fixture_admission='admitted' THEN 'admitted' ELSE 'refused' END,
        nullif(f.preview_fixture_admission,'admitted'), NULL::text,NULL::text,f.world_id,f.timeline_id,sp,
        f.principal_id,f.persona_id,f.actor_id,f.run_id,res,true,NULL::jsonb;
      RETURN;
    END IF;
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, f.world_id);
  -- A restricted or paused space spends nothing: refused before any budget or the hook is asked.
  SELECT m.mode INTO md FROM clockgrove.world_modes m
   WHERE m.tenant_id = t AND m.world_id = f.world_id AND m.timeline_id = f.timeline_id
     AND m.space_id = sp;
  IF md IN ('restricted', 'paused') THEN why := 'world_mode_' || md; END IF;
  IF cat = 'model_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id = t AND tl.world_id = f.world_id
      AND tl.timeline_id = f.timeline_id AND tl.kind = 'live'
  ) THEN
    -- Hold the same world gate as physical branch activity until this reservation commits.
    IF why IS NULL AND NOT clockgrove.admit_preview_activity(t, f.world_id, f.timeline_id) THEN
      why := 'branch_stopped';
    END IF;
    IF why IS NULL THEN
      -- Reserve one dispatch before invoking the model. An interrupted attempt stays charged.
      UPDATE clockgrove.timelines tl SET model_calls_admitted = tl.model_calls_admitted + 1
        FROM clockgrove.fork_manifests fm
       WHERE tl.tenant_id = t AND tl.world_id = f.world_id AND tl.timeline_id = f.timeline_id
         AND tl.kind = 'branch' AND tl.state = 'active'
         AND fm.tenant_id = tl.tenant_id AND fm.world_id = tl.world_id
         AND fm.branch_timeline_id = tl.timeline_id
         AND tl.model_calls_admitted < coalesce((fm.manifest->>'modelCallLimit')::bigint, 0)
       RETURNING tl.model_calls_admitted INTO reservation;
      IF NOT FOUND THEN
        why := 'preview_model_budget_exhausted';
      ELSIF preview_provider_withheld AND src='run_step' THEN
        INSERT INTO clockgrove.preview_model_binding_denials
          (tenant_id,world_id,timeline_id,reservation_ordinal,space_id,principal_id,actor_id,session_id,message_id,run_id)
          VALUES (t,f.world_id,f.timeline_id,reservation,sp,f.principal_id,f.actor_id,sess,msg,f.run_id);
        PERFORM clockgrove.record_inspector_access(f.world_id,f.timeline_id,sp,NULL,'deny',
          'preview_credential_denied','model-provider-credential',NULL);
      END IF;
    END IF;
    IF f.preview_fixture_run_key IS NOT NULL AND (why IS NULL OR why='preview_model_budget_exhausted') THEN
      -- Recovery returns the saved result above, so this audit and its funded reservation happen once.
      IF why IS NULL AND audit_paired_provider THEN
        PERFORM clockgrove.record_inspector_access(f.world_id,f.timeline_id,sp,NULL,'deny',
          'preview_credential_denied','model-provider-credential',NULL);
      END IF;
      UPDATE clockgrove.conversation_turn_fibers x SET preview_fixture_admission=coalesce(why,'admitted')
        WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg;
    END IF;
    RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
      NULL::text, NULL::text, f.world_id, f.timeline_id, sp, f.principal_id, f.persona_id,
      f.actor_id, f.run_id, res, true, NULL::jsonb;
    RETURN;
  END IF;
  IF cat = 'tool_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id=t AND tl.world_id=f.world_id
      AND tl.timeline_id=f.timeline_id AND tl.kind='live'
  ) AND why IS NULL AND NOT clockgrove.admit_preview_activity(t,f.world_id,f.timeline_id) THEN
    why := 'branch_stopped';
  END IF;
  budget_snapshots := CASE WHEN why IS NULL
    THEN clockgrove.usage_budget_snapshots(t, f.world_id, cat) ELSE '[]'::jsonb END;
  FOR b IN
    SELECT u.scope, u.quantity, u.period, u.max_quantity, u.acknowledged_at
      FROM clockgrove.usage_budgets u
     WHERE u.tenant_id = t AND u.world_id = f.world_id AND u.timeline_id = f.timeline_id
       AND u.space_id = sp AND u.category = cat AND u.max_quantity IS NOT NULL
       AND why IS NULL
     ORDER BY u.scope, u.quantity, u.period
  LOOP
    subject := CASE b.scope WHEN 'world' THEN '' WHEN 'player' THEN f.principal_id ELSE sess END;
    used := 0;
    unknown_at := NULL;
    SELECT * INTO y FROM clockgrove.usage_tallies x
     WHERE x.tenant_id = t AND x.world_id = f.world_id AND x.scope = b.scope
       AND x.subject_id = subject AND x.category = cat AND x.period = b.period
       AND x.period_start = CASE b.period WHEN 'day'
         THEN (statement_timestamp() AT TIME ZONE 'UTC')::date ELSE DATE '1970-01-01' END;
    IF FOUND THEN
      used := CASE b.quantity WHEN 'calls' THEN y.calls WHEN 'inputTokens' THEN y.input_tokens
        ELSE y.output_tokens END;
      unknown_at := CASE b.quantity WHEN 'calls' THEN y.calls_unknown_at
        WHEN 'inputTokens' THEN y.input_tokens_unknown_at ELSE y.output_tokens_unknown_at END;
    END IF;
    IF unknown_at > b.acknowledged_at THEN
      why := 'usage_budget_unknown';
      EXIT;
    END IF;
    held := 0;
    IF b.quantity = 'calls' THEN
      SELECT count(*) INTO held FROM clockgrove.usage_reservations v
       WHERE v.tenant_id = t AND v.world_id = f.world_id AND v.category = cat
         AND v.expires_at > statement_timestamp()
         AND NOT (v.session_id = sess AND v.source = src)
         AND CASE b.scope WHEN 'world' THEN true
           WHEN 'player' THEN v.principal_id = f.principal_id ELSE v.session_id = sess END;
    END IF;
    IF used + held + 1 > b.max_quantity THEN why := 'usage_budget_exhausted'; EXIT; END IF;
  END LOOP;
  SELECT h.* INTO hook FROM clockgrove.usage_admission_hooks h
   WHERE h.tenant_id = t AND h.world_id = f.world_id AND h.timeline_id = f.timeline_id
     AND h.space_id = sp AND h.url IS NOT NULL
     AND EXISTS (SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id=t
       AND tl.world_id=f.world_id AND tl.timeline_id=f.timeline_id AND tl.kind='live');
  IF FOUND AND why IS NULL THEN
    qualified := EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id = hook.tenant_id AND m.world_id = hook.world_id
         AND m.timeline_id = hook.timeline_id AND m.space_id = hook.space_id
         AND m.principal_id = hook.principal_id AND clockgrove.membership_in_force(m)
         AND 'runtime:world-inspect' = ANY(m.grants)
         AND clockgrove.usage_webhook_authority(m.roles, m.grants, m.principal_id)
         AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence');
    -- A hook is a limit on spend: one whose registrar lost the authority is not asked, and its
    -- space refuses rather than lose the limit.
    IF NOT qualified THEN
      why := coalesce(why, 'usage_admission_unavailable');
      hook := NULL;
    END IF;
  END IF;
  IF why IS NULL AND src <> 'actor_reply_shadow' THEN
    INSERT INTO clockgrove.usage_reservations AS v (tenant_id, session_id, category, source,
      world_id, timeline_id, space_id, principal_id, expires_at)
    VALUES (t, sess, cat, src, f.world_id, f.timeline_id, sp, f.principal_id,
      statement_timestamp() + interval '300 seconds')
    ON CONFLICT (tenant_id, session_id, category, source)
    DO UPDATE SET world_id = EXCLUDED.world_id, timeline_id = EXCLUDED.timeline_id,
      space_id = EXCLUDED.space_id, principal_id = EXCLUDED.principal_id,
      expires_at = EXCLUDED.expires_at;
  END IF;
  IF why IS NOT NULL THEN hook := NULL; END IF;
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, f.world_id, f.timeline_id, sp, f.principal_id, f.persona_id,
    f.actor_id, f.run_id, res, false, budget_snapshots;
END $$;

CREATE FUNCTION clockgrove.claim_turn_scene_reference(t text, s text, m text, epoch bigint, max_cost bigint, reserve_cost bigint, res text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; tool_cost bigint; held bigint := 0;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR max_cost<=0 OR reserve_cost IS NULL OR reserve_cost<=0
     OR res IS NULL OR octet_length(res) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'scene reference claim refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF NOT FOUND OR f.lease_epoch<>epoch OR f.phase<>'model_running' THEN RETURN 'fenced'; END IF;
  -- One decision per turn (issue 1754): claimed before its call, so no owner ever sends a second.
  IF f.scene_reference IS NOT NULL OR f.scene_reference_reserved_microusd IS NOT NULL THEN
    RETURN 'taken';
  END IF;
  -- A research turn reserves the decision's ceiling against its cost cap before the call.
  IF max_cost IS NOT NULL THEN
    max_cost:=least(max_cost,coalesce(f.research_max_cost_microusd,max_cost));
    SELECT coalesce(sum(i.reserved_microusd),0) INTO tool_cost
      FROM clockgrove.mcp_read_admissions a JOIN clockgrove.effect_intents i
        USING(tenant_id,world_id,timeline_id,effect_id)
      WHERE a.tenant_id=t AND a.world_id=f.world_id AND a.timeline_id=f.timeline_id
        AND a.identity->>'sessionId'=s AND a.identity->>'turnId'=m AND a.admitted;
    IF reserve_cost>max_cost-(f.research_reserved_microusd-f.research_released_microusd)-tool_cost THEN
      RETURN 'cost_budget_exhausted';
    END IF;
    held:=reserve_cost;
  END IF;
  -- The dispatch identity (the claiming lease, its run and the model) settles the decision even
  -- after another owner takes the turn over.
  UPDATE clockgrove.conversation_turn_fibers
    SET scene_reference_reserved_microusd=held,
        scene_reference_dispatch=jsonb_build_object('epoch',epoch,'runId',f.run_id,'resource',res),
        research_reserved_microusd=research_reserved_microusd+held
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  RETURN 'claimed';
END $$;

CREATE FUNCTION clockgrove.meter_turn_scene_reference(t text, s text, m text, q jsonb, st text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; sp text; run text;
BEGIN
  SELECT * INTO STRICT f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  SELECT c.space_id INTO STRICT sp FROM clockgrove.conversation_sessions c
    WHERE c.tenant_id=t AND c.session_id=s;
  run:=f.scene_reference_dispatch->>'runId';
  -- Unsettled: an admitted call (its reservation held) may have been sent, its tokens unknown;
  -- with no admission none was.
  IF q IS NULL THEN
    q:=clockgrove.shadow_usage_quantities(jsonb_build_object('usage',
      CASE WHEN EXISTS (SELECT 1 FROM clockgrove.usage_reservations r WHERE r.tenant_id=t
        AND r.session_id=s AND r.category='model_call' AND r.source='scene_reference')
      THEN '{"calls":1}'::jsonb ELSE '{"calls":0,"inputTokens":0,"outputTokens":0}'::jsonb END));
  END IF;
  PERFORM clockgrove.usage_feed_lock(t, f.world_id, f.timeline_id);
  -- Its own usage event settles its own `scene_reference` admission (`capture_usage_admission`).
  INSERT INTO clockgrove.usage_events (
    tenant_id, event_id, world_id, timeline_id, space_id, category, source, resource, status,
    principal_id, persona_id, actor_id, session_id, run_id, root_run_id, quantities,
    occurred_at, world_time
  ) VALUES (
    t, 'scene_reference:' || encode(sha256(convert_to(jsonb_build_array(s, m)::text, 'UTF8')), 'hex'),
    f.world_id, f.timeline_id, sp, 'model_call', 'scene_reference',
    f.scene_reference_dispatch->>'resource', st,
    f.principal_id, f.persona_id, f.actor_id, s, run,
    (SELECT r.root_run_id FROM clockgrove.agent_runs r WHERE r.tenant_id=t AND r.run_id=run),
    q, statement_timestamp(), clockgrove.usage_world_time(t, f.world_id, f.timeline_id, sp)
  ) ON CONFLICT (tenant_id, event_id) DO NOTHING;
END $$;

CREATE FUNCTION clockgrove.record_turn_scene_reference(t text, s text, m text, epoch bigint, picks jsonb, usage jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  q jsonb;
  cost bigint;
  st text := coalesce(usage->>'status', 'failed');
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR jsonb_typeof(picks)<>'array' OR jsonb_typeof(usage) IS DISTINCT FROM 'object'
     OR st NOT IN ('succeeded','failed') THEN
    RAISE EXCEPTION 'scene reference record refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  -- Only the lease that claimed the decision records it.
  IF NOT FOUND OR f.scene_reference_dispatch IS NULL
     OR (f.scene_reference_dispatch->>'epoch')::bigint<>epoch THEN
    RAISE EXCEPTION 'scene reference record refused' USING ERRCODE='42501';
  END IF;
  IF f.scene_reference_settled THEN RETURN f.scene_reference; END IF;
  -- One decision is one call at most, its tokens bounded as every shadow decision's are.
  q:=clockgrove.shadow_usage_quantities(jsonb_build_object('usage',usage));
  -- Any reported usage, a call, tokens or a cost, is bound to its admission: the
  -- `scene_reference` reservation it holds. Without one only a report of nothing (no call, no
  -- tokens, no positive cost) settles.
  IF (q->'calls' IS DISTINCT FROM '0'::jsonb OR q->'inputTokens' IS DISTINCT FROM '0'::jsonb
      OR q->'outputTokens' IS DISTINCT FROM '0'::jsonb
      OR (jsonb_typeof(usage->'costMicrousd')='number' AND (usage->>'costMicrousd')::numeric>0))
      AND NOT EXISTS (
    SELECT 1 FROM clockgrove.usage_reservations r WHERE r.tenant_id=t AND r.session_id=s
      AND r.category='model_call' AND r.source='scene_reference') THEN
    RAISE EXCEPTION 'scene reference usage was not admitted' USING ERRCODE='42501';
  END IF;
  cost:=CASE WHEN jsonb_typeof(usage->'costMicrousd')='number' AND (usage->>'costMicrousd') ~ '^[0-9]+$'
    THEN least((usage->>'costMicrousd')::numeric, f.scene_reference_reserved_microusd)::bigint END;
  -- A lease the turn moved past (another owner's claim, or a phase it left) settles the usage of
  -- the call it sent, under its own dispatch identity, and writes nothing else to the turn.
  IF f.lease_epoch=epoch AND f.phase='model_running' THEN
    UPDATE clockgrove.conversation_turn_fibers
      SET scene_reference=picks,
          research_released_microusd=research_released_microusd+CASE
            WHEN q->'calls'='0'::jsonb THEN f.scene_reference_reserved_microusd
            WHEN cost IS NULL THEN 0
            ELSE f.scene_reference_reserved_microusd-cost END,
          research_known_cost_microusd=research_known_cost_microusd+CASE
            WHEN f.scene_reference_reserved_microusd>0 THEN coalesce(cost,0) ELSE 0 END,
          research_unknown_cost_count=research_unknown_cost_count+CASE
            WHEN f.scene_reference_reserved_microusd>0 AND q->'calls'<>'0'::jsonb AND cost IS NULL
            THEN 1 ELSE 0 END,
          scene_reference_settled=true
      WHERE tenant_id=t AND session_id=s AND message_id=m;
  ELSE
    UPDATE clockgrove.conversation_turn_fibers SET scene_reference_settled=true
      WHERE tenant_id=t AND session_id=s AND message_id=m
        AND phase NOT IN ('completed','rejected','cancelled','failed','abandoned');
  END IF;
  -- Every claimed decision, sent or not, settles its admission with its own usage event.
  PERFORM clockgrove.meter_turn_scene_reference(t, s, m, q, st);
  RETURN (SELECT x.scene_reference FROM clockgrove.conversation_turn_fibers x
    WHERE x.tenant_id=t AND x.session_id=s AND x.message_id=m);
END $$;

REVOKE ALL ON FUNCTION clockgrove.claim_turn_scene_reference(t text, s text, m text, epoch bigint, max_cost bigint, reserve_cost bigint, res text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.claim_turn_scene_reference(t text, s text, m text, epoch bigint, max_cost bigint, reserve_cost bigint, res text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.meter_turn_scene_reference(t text, s text, m text, q jsonb, st text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.record_turn_scene_reference(t text, s text, m text, epoch bigint, picks jsonb, usage jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_turn_scene_reference(t text, s text, m text, epoch bigint, picks jsonb, usage jsonb) TO clockgrove_runtime;

-- Release 1 (issue 1761): guest admission to a world's shared space, as db/schema/02_authority.sql declares it.
CREATE FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) RETURNS TABLE(admitted_principal_id text, admitted_persona_id text)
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

GRANT USAGE ON SCHEMA clockgrove_management TO clockgrove_guest_admission;

REVOKE ALL ON FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove_management.admit_world_guest(guest_issuer text, guest_subject text, guest_tenant_id text, guest_world_id text, guest_timeline_id text) TO clockgrove_guest_admission;
