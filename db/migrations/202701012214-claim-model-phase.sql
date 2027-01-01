-- Both checkpoints already have a durable run. Preserve its snapshot and lease.
UPDATE clockgrove.conversation_turn_fibers f
   SET phase = 'model_running',
       input_revision = coalesce(f.input_revision, (
         SELECT r.input_revision FROM clockgrove.agent_runs r
          WHERE r.tenant_id = f.tenant_id AND r.run_id = f.run_id))
 WHERE f.phase IN ('context_pending', 'context_ready');

ALTER TABLE clockgrove.conversation_turn_fibers
  DROP CONSTRAINT conversation_turn_fibers_phase_check,
  ADD CONSTRAINT conversation_turn_fibers_phase_check CHECK ((phase = ANY (ARRAY['accepted'::text, 'model_running'::text, 'proposal_validating'::text, 'approval_waiting'::text, 'tool_waiting'::text, 'tool_completed'::text, 'committing'::text, 'finalizing'::text, 'completed'::text, 'rejected'::text, 'cancelled'::text, 'failed'::text, 'abandoned'::text])));

CREATE OR REPLACE FUNCTION clockgrove.guard_turn_fiber() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  phases constant text[] := ARRAY[
    'accepted', 'model_running', 'proposal_validating',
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
