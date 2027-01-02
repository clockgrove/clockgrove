-- The old final checkpoint already committed both messages, the run and the delivery.
UPDATE clockgrove.conversation_turn_fibers
   SET phase='completed', lease_holder=NULL
 WHERE phase='finalizing';

CREATE OR REPLACE FUNCTION clockgrove.guard_delivery_record() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$ DECLARE units bigint; BEGIN
  IF TG_OP='UPDATE' AND (NEW.retry_count,NEW.last_retry_at) IS DISTINCT FROM (OLD.retry_count,OLD.last_retry_at)
    OR TG_OP='UPDATE' AND NEW.retry_count=9007199254740991 AND NEW IS NOT DISTINCT FROM OLD THEN
    IF (to_jsonb(NEW)-'retry_count'-'last_retry_at') IS DISTINCT FROM (to_jsonb(OLD)-'retry_count'-'last_retry_at')
      OR NEW.retry_count<>LEAST(OLD.retry_count+1,9007199254740991)
      OR NEW.last_retry_at IS NULL THEN
      RAISE EXCEPTION 'retry evidence cannot change delivery decision'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' AND (to_jsonb(NEW)-'receipt'-'status') IS DISTINCT FROM (to_jsonb(OLD)-'receipt'-'status') THEN
    RAISE EXCEPTION 'delivery request and reservation are immutable'; END IF;
  IF TG_OP='UPDATE' AND NOT (OLD.status='reserved' AND NEW.status IN ('approved','delayed','downgraded','rejected')
    OR OLD.status='delayed' AND NEW.status IN ('approved','downgraded','rejected')) THEN
    RAISE EXCEPTION 'delivery decision is terminal or still waiting'; END IF;
  IF NOT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions cs
    JOIN clockgrove.channel_bindings cb ON cb.tenant_id=cs.tenant_id
      AND cb.session_id=COALESCE(cs.wake_of,cs.session_id)
    JOIN clockgrove.artifact_references ar ON ar.tenant_id=cs.tenant_id AND ar.artifact_id=NEW.content_artifact_id
    WHERE cs.tenant_id=NEW.tenant_id AND cs.world_id=NEW.world_id AND cs.timeline_id=NEW.timeline_id
      AND cs.space_id=NEW.space_id AND cs.actor_id=NEW.actor_id AND cs.session_id=NEW.session_id
      AND cs.state<>'deleted' AND cb.principal_id=NEW.principal_id
      AND cb.channel=NEW.request->'channelBinding'->>'channel'
      AND cb.thread_id=NEW.request->'channelBinding'->>'threadId'
      AND ar.world_id=NEW.world_id AND ar.timeline_id=NEW.timeline_id AND ar.space_id=NEW.space_id
      AND ar.privacy_class='conversation' AND ar.encryption='aes-256-gcm-v1'
      AND EXISTS (SELECT 1 FROM clockgrove.conversation_messages cm WHERE cm.tenant_id=NEW.tenant_id
        AND cm.session_id=NEW.session_id AND cm.role='actor' AND cm.author_id=NEW.actor_id
        AND cm.content_artifact_id=NEW.content_artifact_id)) THEN
    RAISE EXCEPTION 'delivery target or encrypted content invalid'; END IF;
  IF NEW.request->'reason'->>'kind'='response' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.conversation_messages input
    JOIN clockgrove.conversation_messages reply ON reply.tenant_id=input.tenant_id
      AND reply.session_id=input.session_id AND reply.sequence=input.sequence+1
    JOIN clockgrove.conversation_turns ct ON ct.tenant_id=input.tenant_id
      AND ct.session_id=input.session_id AND ct.input_sequence=input.sequence
      AND ct.output_sequence=reply.sequence AND ct.principal_id=input.principal_id
    JOIN clockgrove.conversation_turn_fibers f ON f.tenant_id=input.tenant_id
      AND f.session_id=input.session_id AND f.message_id=input.message_id
    WHERE input.tenant_id=NEW.tenant_id AND input.session_id=NEW.session_id
      AND input.message_id=NEW.request->'reason'->>'id' AND input.role='caretaker'
      AND input.principal_id=NEW.principal_id AND reply.role='actor'
      AND reply.author_id=NEW.actor_id AND reply.content_artifact_id=NEW.content_artifact_id
      AND reply.message_id=input.message_id||':reply' AND ct.state='completed'
      AND f.principal_id=NEW.principal_id AND f.phase IN ('committing','completed')
      AND NOT EXISTS (SELECT 1 FROM clockgrove.actor_activations aa
        WHERE aa.tenant_id=input.tenant_id AND aa.session_id=input.session_id
          AND aa.message_id=input.message_id)
      AND NEW.dedupe_key='response:'||encode(sha256(convert_to(
        octet_length(NEW.session_id)::text||':'||NEW.session_id||input.message_id,'UTF8')),'hex')
      AND NEW.reservation_id=NEW.dedupe_key
      AND NEW.request->'budgetReservation'->>'units'='1'
      AND NEW.request->>'consentVersion'='0'
      AND NEW.request->>'urgency'='normal' AND NEW.request->>'quietHoursBehavior'='reject'
      AND NEW.request->>'policyVersion'='delivery-policy-v1'
  ) THEN RAISE EXCEPTION 'response requires committed solicited turn'; END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.status<>'reserved' OR NEW.reserved_units<>0 THEN RAISE EXCEPTION 'delivery must reserve first'; END IF;
    units:=(NEW.request->'budgetReservation'->>'units')::bigint;
    IF units IS NULL OR units<=0 OR units>9007199254740991 THEN RAISE EXCEPTION 'invalid reservation units'; END IF;
    IF NEW.request->'reason'->>'kind'='response' THEN
      -- Each committed Talk pair authorizes exactly one unit. The canonical dedupe key and
      -- session's existing message cap bound spending without enabling proactive consent.
      NEW.reserved_units:=1;
    ELSE
    UPDATE clockgrove.delivery_consent SET reserved_units=reserved_units+units
      WHERE tenant_id=NEW.tenant_id AND world_id=NEW.world_id AND timeline_id=NEW.timeline_id
        AND actor_id=NEW.actor_id AND principal_id=NEW.principal_id AND reserved_units<=budget_limit-units;
    IF FOUND THEN NEW.reserved_units:=units; END IF;
    END IF;
    NEW.receipt:=jsonb_set(NEW.receipt,'{reservedUnits}',to_jsonb(NEW.reserved_units));
  END IF;
  IF NEW.status NOT IN ('rejected','reserved') AND NEW.reserved_units<=0 THEN
    RAISE EXCEPTION 'delivery requires budget reservation'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.guard_turn_fiber() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  phases constant text[] := ARRAY[
    'accepted', 'model_running', 'proposal_validating',
    'committing', 'completed'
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

ALTER TABLE clockgrove.conversation_turn_fibers
  DROP CONSTRAINT conversation_turn_fibers_phase_check,
  ADD CONSTRAINT conversation_turn_fibers_phase_check CHECK ((phase = ANY (ARRAY['accepted'::text, 'model_running'::text, 'proposal_validating'::text, 'approval_waiting'::text, 'tool_waiting'::text, 'tool_completed'::text, 'committing'::text, 'completed'::text, 'rejected'::text, 'cancelled'::text, 'failed'::text, 'abandoned'::text])));

CREATE OR REPLACE FUNCTION clockgrove.end_forgotten_runs(t text, runs text[], late boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  turn record;
  run text;
BEGIN
  FOR turn IN
    SELECT f.session_id, f.message_id, f.run_id FROM clockgrove.conversation_turn_fibers AS f
     WHERE f.tenant_id = t AND f.run_id = ANY (runs)
       AND f.phase NOT IN ('completed', 'rejected', 'cancelled', 'failed', 'abandoned')
       AND (late OR f.phase <> 'committing' OR f.proposal_artifact_id IS NULL
         OR NOT starts_with(f.proposal_artifact_id, f.session_id || ':command:'))
     ORDER BY f.session_id, f.message_id FOR UPDATE
  LOOP
    UPDATE clockgrove.run_steps AS step SET status = 'failed', outcome_code = 'interrupted',
           summary = 'Policy shadow interrupted; provider call not repeated'
     WHERE step.tenant_id = t AND step.run_id = turn.run_id AND step.kind = 'policy_shadow' AND step.status = 'running';
    UPDATE clockgrove.agent_runs AS r SET status = 'cancelled', outcome_code = 'media_forgotten'
     WHERE r.tenant_id = t AND r.run_id = turn.run_id AND r.status = 'running';
    UPDATE clockgrove.conversation_turn_fibers AS f
       SET phase = 'cancelled', outcome_code = 'media_forgotten', lease_holder = NULL
     WHERE f.tenant_id = t AND f.session_id = turn.session_id AND f.message_id = turn.message_id;
  END LOOP;
  FOREACH run IN ARRAY runs LOOP
    PERFORM clockgrove.scrub_run_media(t, run);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION clockgrove.scrub_forgotten_turn() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  attempt text;
BEGIN
  IF NEW.run_id <> OLD.run_id AND NEW.reply_artifact_id IS NOT NULL THEN
    INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
      SELECT f.tenant_id, f.world_id, NEW.run_id, f.object_id, clock_timestamp() FROM clockgrove.media_forgotten_runs AS f
       WHERE f.tenant_id = OLD.tenant_id AND f.run_id = OLD.run_id ON CONFLICT DO NOTHING;
  END IF;
  IF OLD.phase = 'committing' AND NEW.phase IN ('completed', 'rejected', 'cancelled', 'failed', 'abandoned') THEN
    FOR attempt IN SELECT r.run_id FROM clockgrove.agent_runs AS r
      WHERE (r.tenant_id, r.session_id, r.input_message_id) = (NEW.tenant_id, NEW.session_id, NEW.message_id)
        AND EXISTS (SELECT 1 FROM clockgrove.media_forgotten_runs AS f
          WHERE f.tenant_id = r.tenant_id AND f.run_id = r.run_id)
    LOOP
      PERFORM clockgrove.scrub_run_media(NEW.tenant_id, attempt);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
