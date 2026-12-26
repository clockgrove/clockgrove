ALTER TABLE clockgrove.conversation_turn_fibers ADD COLUMN stance_hearing jsonb CONSTRAINT conversation_turn_fibers_hearing_check CHECK (octet_length(stance_hearing::text)<=131072);

-- Only a spoken turn before its first claim may spend on hearing. A pending call already
-- owns the slot. Its replacement uses authored wording if no choice was recorded.
CREATE FUNCTION clockgrove.reserve_stance_hearing(t text,s text,m text,epoch bigint,max_steps integer,max_cost bigint,ceiling_cost bigint,reply_cost bigint) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR ceiling_cost IS NULL OR ceiling_cost<=0 OR reply_cost IS NULL OR reply_cost<0
     OR (max_steps IS NULL)<>(max_cost IS NULL) THEN
    RAISE EXCEPTION 'hearing refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF NOT FOUND OR f.lease_epoch IS DISTINCT FROM epoch OR f.preview_fixture_run_key IS NOT NULL THEN RETURN NULL; END IF;
  IF f.stance_hearing IS NOT NULL THEN RETURN f.stance_hearing->'picked'; END IF;
  IF f.phase<>'accepted' OR f.research_model_steps<>0 OR max_steps<2
     OR ceiling_cost+reply_cost>max_cost THEN RETURN NULL; END IF;
  UPDATE clockgrove.conversation_turn_fibers
    SET stance_hearing=jsonb_build_object('reserved',ceiling_cost),
        research_max_model_steps=max_steps, research_max_cost_microusd=max_cost,
        research_model_steps=1, research_reserved_microusd=ceiling_cost
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  RETURN 'true'::jsonb;
END $$;

CREATE FUNCTION clockgrove.meter_stance_hearing(t text,s text,m text,q jsonb,st text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; sp text;
BEGIN
  SELECT * INTO STRICT f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  SELECT space_id INTO STRICT sp FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=s;
  PERFORM clockgrove.usage_feed_lock(t,f.world_id,f.timeline_id);
  INSERT INTO clockgrove.usage_events (
    tenant_id,event_id,world_id,timeline_id,space_id,category,source,resource,status,
    principal_id,persona_id,actor_id,session_id,quantities,occurred_at,world_time
  ) VALUES (
    t,'stance_hearing:' || encode(sha256(convert_to(jsonb_build_array(s,m)::text,'UTF8')),'hex'),
    f.world_id,f.timeline_id,sp,'model_call','run_step','stance.hearing',st,
    f.principal_id,f.persona_id,f.actor_id,s,q,statement_timestamp(),
    clockgrove.usage_world_time(t,f.world_id,f.timeline_id,sp)
  );
END $$;

CREATE FUNCTION clockgrove.settle_stance_hearing(t text,s text,m text,epoch bigint,picked jsonb,usage jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; q jsonb; cost bigint; held bigint;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR (picked IS NOT NULL AND jsonb_typeof(picked)<>'object') THEN
    RAISE EXCEPTION 'hearing settlement refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF NOT FOUND OR f.lease_epoch IS DISTINCT FROM epoch OR f.phase<>'accepted'
     OR f.stance_hearing->'reserved' IS NULL THEN RETURN; END IF;
  held:=(f.stance_hearing->>'reserved')::bigint;
  q:=clockgrove.shadow_usage_quantities(jsonb_build_object('usage',usage));
  cost:=CASE WHEN q->'calls'='0'::jsonb THEN 0
    WHEN (usage->>'costMicrousd') ~ '^[0-9]+$' THEN least((usage->>'costMicrousd')::numeric,held)::bigint END;
  UPDATE clockgrove.conversation_turn_fibers
    SET stance_hearing=jsonb_build_object('picked',picked),
        research_model_answers=1,
        research_known_cost_microusd=coalesce(cost,0),
        research_unknown_cost_count=CASE WHEN cost IS NULL THEN 1 ELSE 0 END,
        research_released_microusd=coalesce(held-cost,0)
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  PERFORM clockgrove.meter_stance_hearing(t,s,m,q,CASE WHEN picked IS NULL THEN 'failed' ELSE 'succeeded' END);
END $$;

REVOKE ALL ON FUNCTION clockgrove.meter_stance_hearing(text,text,text,jsonb,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION clockgrove.reserve_stance_hearing(text,text,text,bigint,integer,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reserve_stance_hearing(text,text,text,bigint,integer,bigint,bigint,bigint) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.settle_stance_hearing(text,text,text,bigint,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_stance_hearing(text,text,text,bigint,jsonb,jsonb) TO clockgrove_runtime;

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
       OR NEW.scene_reference_settled OR NEW.memory_selection IS NOT NULL OR NEW.stance_hearing IS NOT NULL THEN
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
  IF OLD.memory_selection ? 'selected' AND NEW.memory_selection IS DISTINCT FROM OLD.memory_selection THEN
    RAISE EXCEPTION 'a turn settles its memory selection once' USING ERRCODE='CG020';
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
  IF OLD.stance_hearing ? 'reserved' AND (NEW.lease_epoch<>OLD.lease_epoch OR NEW.phase<>'accepted') THEN
    NEW.stance_hearing := '{"picked":null}'::jsonb;
    NEW.research_model_answers := 1;
    NEW.research_unknown_cost_count := OLD.research_unknown_cost_count+1;
    PERFORM clockgrove.meter_stance_hearing(OLD.tenant_id,OLD.session_id,OLD.message_id,
      clockgrove.shadow_usage_quantities('{"usage":{"calls":1}}'::jsonb),'unsettled');
  END IF;
  -- The manifest takes over at claim. A cancelled turn also drops its private candidate.
  IF OLD.phase='accepted' AND NEW.phase<>'accepted' AND OLD.memory_selection->'selected'='true'::jsonb THEN
    DELETE FROM clockgrove.turn_memory_selections
      WHERE tenant_id=OLD.tenant_id AND session_id=OLD.session_id AND message_id=OLD.message_id;
  END IF;
  -- Claim advances the first lease only after retrieval. A pending selector at that boundary
  -- lost its owner. Settle it before the reply can reuse the run_step admission.
  IF OLD.memory_selection IS NOT NULL AND NOT (OLD.memory_selection ? 'selected')
     AND (NEW.lease_epoch<>OLD.lease_epoch OR NEW.phase<>'accepted') THEN
    NEW.memory_selection := jsonb_build_object('callId',OLD.memory_selection->'callId','selected',false);
    NEW.research_model_answers := OLD.research_model_answers+1;
    IF OLD.memory_selection ? 'dispatched' THEN
      NEW.research_unknown_cost_count := OLD.research_unknown_cost_count+1;
    ELSE
      NEW.research_released_microusd := OLD.research_released_microusd+OLD.research_step_reserved_microusd;
    END IF;
    NEW.research_step_reserved_microusd := 0;
    PERFORM clockgrove.meter_memory_selection(OLD.tenant_id,OLD.session_id,OLD.message_id,
      clockgrove.shadow_usage_quantities(jsonb_build_object('usage',
        CASE WHEN OLD.memory_selection ? 'dispatched' THEN '{"calls":1}'::jsonb
          ELSE '{"calls":0,"inputTokens":0,"outputTokens":0}'::jsonb END)), 'unsettled');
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

CREATE OR REPLACE FUNCTION clockgrove.reserve_memory_selection(t text,s text,m text,epoch bigint,max_steps integer,max_cost bigint,ceiling_cost bigint,reply_cost bigint,call_id text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR call_id IS NULL OR octet_length(call_id) NOT BETWEEN 1 AND 256
     OR ceiling_cost IS NULL OR ceiling_cost<=0 OR reply_cost IS NULL OR reply_cost<0
     OR (max_steps IS NULL)<>(max_cost IS NULL) THEN
    RAISE EXCEPTION 'memory selection reservation refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF NOT FOUND OR f.lease_epoch IS DISTINCT FROM epoch OR f.phase<>'accepted'
     OR f.preview_fixture_run_key IS NOT NULL OR f.memory_selection IS NOT NULL
     OR f.research_model_steps<>f.research_model_answers THEN RETURN false; END IF;
  max_steps:=least(max_steps,f.research_max_model_steps);
  max_cost:=least(max_cost,f.research_max_cost_microusd);
  IF max_steps<f.research_model_steps+2 OR ceiling_cost+reply_cost>max_cost-(f.research_reserved_microusd-f.research_released_microusd)
     THEN RETURN false; END IF;
  UPDATE clockgrove.conversation_turn_fibers
    SET memory_selection=jsonb_build_object('callId',call_id),
        research_max_model_steps=coalesce(research_max_model_steps,max_steps),
        research_max_cost_microusd=coalesce(research_max_cost_microusd,max_cost),
        research_model_steps=research_model_steps+1,
        research_reserved_microusd=research_reserved_microusd+ceiling_cost,
        research_step_reserved_microusd=ceiling_cost
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.settle_memory_selection(t text,s text,m text,epoch bigint,usage jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; q jsonb; cost bigint; picked text;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR jsonb_typeof(usage->'selected') NOT IN ('null','string')
     OR jsonb_typeof(usage) IS DISTINCT FROM 'object' OR coalesce(usage->>'status','') NOT IN ('succeeded','failed') THEN
    RAISE EXCEPTION 'memory selection settlement refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF f.memory_selection ? 'selected' THEN RETURN; END IF;
  IF NOT FOUND OR f.lease_epoch IS DISTINCT FROM epoch OR f.phase<>'accepted'
     OR f.memory_selection IS NULL OR f.research_model_steps<>f.research_model_answers+1 OR f.research_step_reserved_microusd=0 THEN
    RAISE EXCEPTION 'memory selection reservation required' USING ERRCODE='42501';
  END IF;
  q:=clockgrove.shadow_usage_quantities(jsonb_build_object('usage',usage));
  IF q->'calls' IS DISTINCT FROM '0'::jsonb AND NOT (f.memory_selection ? 'dispatched') THEN
    RAISE EXCEPTION 'memory selection was not admitted' USING ERRCODE='42501';
  END IF;
  cost:=CASE WHEN q->'calls'='0'::jsonb THEN 0
    WHEN jsonb_typeof(usage->'costMicrousd')='number' AND (usage->>'costMicrousd') ~ '^[0-9]+$'
    THEN least((usage->>'costMicrousd')::numeric, f.research_step_reserved_microusd)::bigint END;
  IF usage->>'status'='succeeded' AND q->'calls'='1'::jsonb THEN picked:=usage->>'selected'; END IF;
  IF picked IS NOT NULL THEN
    INSERT INTO clockgrove.turn_memory_selections(tenant_id,session_id,message_id,candidate)
      VALUES (t,s,m,picked);
  END IF;
  UPDATE clockgrove.conversation_turn_fibers
    SET memory_selection=jsonb_build_object('callId',f.memory_selection->'callId','selected',picked IS NOT NULL),
        research_model_answers=research_model_answers+1,
        research_known_cost_microusd=research_known_cost_microusd+coalesce(cost,0),
        research_unknown_cost_count=research_unknown_cost_count+CASE WHEN cost IS NULL THEN 1 ELSE 0 END,
        research_released_microusd=research_released_microusd+coalesce(research_step_reserved_microusd-cost,0),
        research_step_reserved_microusd=0
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  PERFORM clockgrove.meter_memory_selection(t,s,m,q,usage->>'status');
END $$;
