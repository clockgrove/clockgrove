-- Conversations, channels, offers and deliveries.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

-- Partition state is tenant-scoped; Talk must separately establish current scene authority.
CREATE FUNCTION clockgrove.runtime_personality_scene_authorized(t text, w text, tl text, s text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.runtime_can_access(t,'public_scene')
    AND clockgrove.world_is_ready(t,w)
    AND EXISTS (
      SELECT 1 FROM clockgrove.world_memberships member
      JOIN clockgrove.timelines timeline USING (tenant_id,world_id,timeline_id)
      WHERE member.tenant_id=t AND member.world_id=w AND member.timeline_id=tl AND member.space_id=s
        AND member.principal_id=clockgrove.runtime_principal_id()
        AND clockgrove.membership_in_force(member) AND timeline.retired_at IS NULL
        AND 'runtime:world-observe'=ANY(member.grants)
        AND member.privacy_ceiling->'allowedCategories' ? 'public_scene'
        AND (timeline.kind='live'
          OR EXISTS (
            SELECT 1 FROM (
              SELECT clockgrove.physical_branch_member(t,w,tl,s,clockgrove.runtime_principal_id()) AS facts
            ) branch
            WHERE branch.facts->'grants' ? 'runtime:world-observe'
              AND branch.facts->'categories' ? 'public_scene')))
$$;
REVOKE ALL ON FUNCTION clockgrove.runtime_personality_scene_authorized(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.runtime_personality_scene_authorized(text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.actor_muted(mute_tenant text, mute_world text, mute_timeline text, mute_actor text, mute_session text) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF clockgrove.runtime_tenant_id() IS NOT NULL AND clockgrove.runtime_tenant_id() <> mute_tenant THEN
    RETURN false;
  END IF;
  -- Only a caller who may see the actor, in its space or as its conversation participant, learns
  -- whether it is muted (issue 1236); a hidden actor refuses rather than reading as unmuted.
  IF clockgrove.runtime_tenant_id() IS NOT NULL
     AND NOT clockgrove.runtime_actor_visible(mute_tenant, mute_world, mute_timeline, mute_actor)
     AND NOT clockgrove.runtime_actor_participant(mute_tenant, mute_world, mute_timeline, mute_actor) THEN
    RAISE EXCEPTION 'actor mute refused' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
       SELECT 1 FROM clockgrove.actor_mutes m
        WHERE m.tenant_id = mute_tenant AND m.world_id = mute_world
          AND m.timeline_id = mute_timeline AND m.actor_id = mute_actor AND m.muted
          AND (m.session_id = '' OR m.session_id = mute_session
               OR m.session_id = (SELECT s.wake_of FROM clockgrove.conversation_sessions s
                                   WHERE s.tenant_id = mute_tenant
                                     AND s.session_id = mute_session)));
END $$;

CREATE FUNCTION clockgrove.choose_offer(t text, w text, tl text, sess text, oid text) RETURNS TABLE(offer_id text, actor_id text, title text, body text, checkout_url text, chosen boolean, event_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE c clockgrove.conversation_sessions%ROWTYPE;
BEGIN
  c := clockgrove.offer_session(t, w, tl, sess);
  UPDATE clockgrove.offer_presentations p SET chosen_at = statement_timestamp()
   WHERE p.tenant_id = t AND p.session_id = sess AND p.offer_id = oid AND p.chosen_at IS NULL
     AND EXISTS (SELECT 1 FROM clockgrove.space_offers(t, w, tl, c.space_id) o
                  WHERE o.offer_id = oid AND o.actor_id = c.actor_id);
  RETURN QUERY
    SELECT o.offer_id, o.actor_id, o.title, o.body, o.checkout_url, true,
      clockgrove.offer_event_id('offer_chosen', sess, o.offer_id)
      FROM clockgrove.space_offers(t, w, tl, c.space_id) o
      JOIN clockgrove.offer_presentations p
        ON p.tenant_id = t AND p.session_id = sess AND p.offer_id = o.offer_id
     WHERE o.offer_id = oid AND o.actor_id = c.actor_id AND p.chosen_at IS NOT NULL;
END $$;

CREATE FUNCTION clockgrove.guard_activation_delivery_intent() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NEW.delivery_intent IS DISTINCT FROM OLD.delivery_intent THEN
    RAISE EXCEPTION 'activation delivery intent is immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_conversation_participant() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS session
              WHERE session.tenant_id = NEW.tenant_id AND session.session_id = NEW.session_id) THEN
    RAISE EXCEPTION 'a participant joins only with a new session' USING ERRCODE = 'CG020';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_conversation_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  member text;
  placed_space text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Serialize admission with canonical physical commits, before reading death history.
    -- The row's foreign key then key-shares the head, which this lock order already holds.
    PERFORM 1 FROM clockgrove.lock_partition_states(NEW.tenant_id, NEW.world_id, NEW.timeline_id, ARRAY(
      SELECT physical.partition_id FROM clockgrove.partition_states AS physical
      WHERE physical.tenant_id=NEW.tenant_id AND physical.world_id=NEW.world_id
        AND physical.timeline_id=NEW.timeline_id AND (physical.partition_id=NEW.partition_id OR EXISTS (SELECT 1 FROM clockgrove.partition_state_rows AS held
          WHERE (held.tenant_id,held.timeline_id,held.partition_id)=(physical.tenant_id,physical.timeline_id,physical.partition_id)
            AND held.collection='thing' AND held.row_key=NEW.actor_id))));
    IF clockgrove.actor_death_recorded(NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.actor_id) THEN
      RAISE EXCEPTION 'a dead actor cannot start a session' USING ERRCODE = 'CG023';
    END IF;
    IF NEW.state <> 'active' OR NEW.message_count <> 0 OR NEW.title_artifact_id IS NOT NULL THEN
      RAISE EXCEPTION 'a session starts active, empty and untitled' USING ERRCODE = 'CG020';
    END IF;
    -- A session addresses an actor the timeline places in its own space, and is opened by a caller
    -- who may act there (issue 1236): runtime_space_caller, against the actor's space, so an actor
    -- placed nowhere is addressed only by the world's system principal or a caller world-wide on the
    -- timeline, as its private rows are. The participant paths re-check it against the session's space.
    -- With a tenant but no principal the check refuses; a role that bypasses row security, with no
    -- tenant context, is outside it.
    SELECT placed.space_id INTO placed_space
      FROM clockgrove.space_placements(NEW.tenant_id, NEW.world_id, NEW.timeline_id) AS placed
     WHERE placed.actor_id = NEW.actor_id;
    -- A player, with an account or as a guest, addresses a resident through a line it heard in the
    -- physical place. The event id selects evidence only. It grants nothing without the player's own
    -- membership, participant row and the journal's witness list.
    IF NEW.wake_of IS NULL AND NULLIF(current_setting('app.heard_guest_event', true), '') IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM clockgrove.events e
           JOIN clockgrove.conversation_participants cp ON cp.tenant_id=e.tenant_id
            AND cp.session_id=NEW.session_id AND cp.principal_id=e.principal_id
            AND cp.persona_id=e.attribution->>'personaId'
           JOIN clockgrove.world_memberships m ON m.tenant_id=e.tenant_id AND m.world_id=e.world_id
            AND m.timeline_id=e.timeline_id AND m.space_id=NEW.space_id AND m.principal_id=cp.principal_id
            AND m.membership_id=e.attribution->>'worldMembershipId' AND m.persona_id=cp.persona_id
          WHERE (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=
                (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.partition_id)
            AND e.event_id=current_setting('app.heard_guest_event', true)
            AND e.principal_id=clockgrove.runtime_principal_id()
            AND NOT EXISTS (
              SELECT 1 FROM clockgrove.conversation_participants other
               WHERE other.tenant_id=cp.tenant_id AND other.session_id=cp.session_id
                 AND other.principal_id<>cp.principal_id)
            AND e.command_id LIKE 'guest-talk:%:said'
            AND e.event_type = 'VisitorSpeech' AND e.payload->'witnesses' ? NEW.actor_id
            AND clockgrove.membership_in_force(m)
       ) THEN
      placed_space := NEW.space_id;
    END IF;
    IF placed_space IS DISTINCT FROM NEW.space_id AND placed_space IS NOT NULL THEN
      RAISE EXCEPTION 'conversation not found: a session addresses an actor in its own space'
        USING ERRCODE = 'P0002';
    END IF;
    IF clockgrove.runtime_tenant_id() IS NOT NULL AND NOT clockgrove.runtime_space_caller(
         NEW.tenant_id, NEW.world_id, NEW.timeline_id, placed_space) THEN
      RAISE EXCEPTION 'conversation not found: the caller is no member of the session''s space'
        USING ERRCODE = 'P0002';
    END IF;
    IF NEW.wake_of IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM clockgrove.conversation_sessions AS configured
       WHERE configured.tenant_id = NEW.tenant_id AND configured.session_id = NEW.wake_of
         AND configured.world_id = NEW.world_id AND configured.timeline_id = NEW.timeline_id
         AND configured.space_id = NEW.space_id AND configured.actor_id = NEW.actor_id
         AND configured.channel = NEW.channel AND configured.voice_mode = NEW.voice_mode
    ) THEN
      RAISE EXCEPTION 'a wake session belongs to a session of the same actor and space'
        USING ERRCODE = 'CG020';
    END IF;
    IF NEW.wake_of IS NULL THEN
      FOR member IN
        SELECT participant.principal_id FROM clockgrove.conversation_participants AS participant
         WHERE participant.tenant_id = NEW.tenant_id AND participant.session_id = NEW.session_id
         ORDER BY participant.principal_id
      LOOP
        PERFORM pg_advisory_xact_lock(hashtext(
          'conversation:' || NEW.tenant_id || ':' || member || ':' || NEW.world_id || ':'
          || NEW.timeline_id
        ));
        IF (SELECT count(*) FROM clockgrove.conversation_sessions AS open
              JOIN clockgrove.conversation_participants AS participant
                ON participant.tenant_id = open.tenant_id
               AND participant.session_id = open.session_id
             WHERE open.tenant_id = NEW.tenant_id AND participant.principal_id = member
               AND open.world_id = NEW.world_id AND open.timeline_id = NEW.timeline_id
               AND open.wake_of IS NULL
               AND open.state <> 'deleted') >= 100 THEN
          RAISE EXCEPTION 'conversation session limit reached' USING ERRCODE = 'CG021';
        END IF;
      END LOOP;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'deleted' THEN
    RAISE EXCEPTION 'a deleted session never changes' USING ERRCODE = 'CG020';
  END IF;
  IF NEW.state IN ('locked', 'deleted') THEN
    -- Before the session changes, its pending receipts still have a valid target. Delivery
    -- admission holds a share lock on this row, so none can miss this terminal disposition.
    UPDATE clockgrove.deliveries
       SET status = 'rejected', receipt = receipt || jsonb_build_object(
         'status', 'rejected', 'reason', CASE
           WHEN NEW.state = 'locked' OR OLD.state = 'locked'
             OR clockgrove.actor_death_recorded(
               NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.actor_id)
           THEN 'actor_dead' ELSE 'policy_changed' END, 'sink', NULL,
         'effectiveUrgency', request->>'urgency',
         'evaluatedAt', to_char(statement_timestamp() AT TIME ZONE 'UTC',
                                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
     WHERE tenant_id = NEW.tenant_id AND session_id = NEW.session_id AND status = 'delayed';
  END IF;
  IF NEW.message_count < OLD.message_count
     OR (NEW.message_count > OLD.message_count AND OLD.state <> 'active') THEN
    RAISE EXCEPTION 'messages only grow, and only in an active session' USING ERRCODE = 'CG020';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION clockgrove.guard_delivery_consent() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name=NEW.timezone) THEN
    RAISE EXCEPTION 'invalid recipient timezone'; END IF;
  IF TG_OP='UPDATE' AND (NEW.reserved_units<OLD.reserved_units
    OR (NEW.enabled,NEW.timezone,NEW.quiet_start,NEW.quiet_end,NEW.budget_limit)
      IS DISTINCT FROM (OLD.enabled,OLD.timezone,OLD.quiet_start,OLD.quiet_end,OLD.budget_limit)
      AND NEW.version<>OLD.version+1
    OR NEW.version<OLD.version OR NEW.version>OLD.version+1) THEN
    RAISE EXCEPTION 'delivery consent version or reservation regressed'; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_delivery_record() RETURNS trigger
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
      AND f.principal_id=NEW.principal_id AND f.phase IN ('committing','finalizing','completed')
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

CREATE FUNCTION clockgrove.guard_delivery_sink() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM clockgrove.deliveries d
    JOIN clockgrove.timelines t USING (tenant_id,world_id,timeline_id)
    LEFT JOIN clockgrove.delivery_consent c USING (tenant_id,world_id,timeline_id,actor_id,principal_id)
    WHERE d.tenant_id=NEW.tenant_id AND d.world_id=NEW.world_id AND d.timeline_id=NEW.timeline_id
      AND d.space_id=NEW.space_id AND d.actor_id=NEW.actor_id AND d.principal_id=NEW.principal_id
      AND d.dedupe_key=NEW.dedupe_key AND d.content_artifact_id=NEW.content_artifact_id
      AND d.status IN ('approved','downgraded') AND d.reserved_units>0
      AND d.request->>'policyVersion'='delivery-policy-v1'
      AND (d.request->'reason'->>'kind'='response'
        OR (c.enabled AND c.version=(d.request->>'consentVersion')::integer
          AND c.reserved_units>=d.reserved_units))
      AND NEW.sink=CASE WHEN t.kind='live' THEN 'fake' ELSE 'preview' END
      AND d.receipt->>'sink'=NEW.sink) THEN
    RAISE EXCEPTION 'delivery sink requires approved reserved current policy'; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.guard_turn_fiber() RETURNS trigger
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

CREATE FUNCTION clockgrove.guard_turn_research_release() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF TG_OP='INSERT' AND (NEW.research_released_microusd<>0 OR NEW.research_step_reserved_microusd<>0)
     OR TG_OP='UPDATE' AND NEW.research_released_microusd<OLD.research_released_microusd THEN
    RAISE EXCEPTION 'research accounting never decreases' USING ERRCODE='CG020';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION clockgrove.lock_activation_delivery_authority(t text, w text, tl text, s text, p text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF (clockgrove.runtime_can_access(t,'conversation') AND p=clockgrove.runtime_principal_id()) IS NOT TRUE THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM clockgrove.world_memberships m
    WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s AND m.principal_id=p
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND m.privacy_ceiling->'allowedCategories' ? 'conversation' FOR SHARE;
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.offer_event_id(kind text, sess text, oid text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT kind || ':' || encode(sha256(convert_to(jsonb_build_array(sess, oid)::text, 'UTF8')),
    'hex')
$$;

SET default_tablespace = '';

SET default_table_access_method = heap;

CREATE TABLE clockgrove.conversation_sessions (
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    partition_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    channel text DEFAULT 'default'::text NOT NULL,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    voice_mode text NOT NULL,
    state text DEFAULT 'active'::text NOT NULL,
    title_artifact_id text,
    message_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    wake_of text,
    wake_generation integer,
    CONSTRAINT conversation_sessions_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT conversation_sessions_channel_check CHECK (((octet_length(channel) >= 1) AND (octet_length(channel) <= 256))),
    CONSTRAINT conversation_sessions_message_count_check CHECK (((message_count >= 0) AND (message_count <= 1000))),
    CONSTRAINT conversation_sessions_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT conversation_sessions_session_id_check CHECK (((octet_length(session_id) >= 1) AND (octet_length(session_id) <= 1024))),
    CONSTRAINT conversation_sessions_state_check CHECK ((state = ANY (ARRAY['active'::text, 'archived'::text, 'locked'::text, 'deleted'::text]))),
    CONSTRAINT conversation_sessions_voice_mode_check CHECK ((voice_mode = ANY (ARRAY['cognitive'::text, 'interpreted'::text, 'canonical'::text]))),
    CONSTRAINT conversation_sessions_wake_generation CHECK ((wake_generation >= 1)),
    CONSTRAINT conversation_sessions_wake_pair CHECK (((wake_of IS NULL) = (wake_generation IS NULL)))
);

ALTER TABLE ONLY clockgrove.conversation_sessions FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.offer_session(t text, w text, tl text, sess text) RETURNS clockgrove.conversation_sessions
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE c clockgrove.conversation_sessions%ROWTYPE;
BEGIN
  SELECT * INTO c FROM clockgrove.conversation_sessions x
   WHERE x.tenant_id = t AND x.session_id = sess AND x.world_id = w AND x.timeline_id = tl
     AND x.state <> 'deleted';
  IF NOT FOUND OR NOT clockgrove.runtime_can_access(t, 'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t, sess) THEN
    RAISE EXCEPTION 'offer refused' USING ERRCODE = '42501';
  END IF;
  RETURN c;
END $$;

CREATE FUNCTION clockgrove.require_delivery_decision() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$ BEGIN
  IF EXISTS (SELECT 1 FROM clockgrove.deliveries d WHERE d.tenant_id=NEW.tenant_id
    AND d.world_id=NEW.world_id AND d.timeline_id=NEW.timeline_id AND d.actor_id=NEW.actor_id
    AND d.principal_id=NEW.principal_id AND d.dedupe_key=NEW.dedupe_key AND d.status='reserved') THEN
    RAISE EXCEPTION 'delivery reservation must have a decision'; END IF;
  RETURN NULL;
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

CREATE FUNCTION clockgrove.memory_recall_state(t text,s text,m text,epoch bigint) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; sp text; available boolean;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s) THEN
    RAISE EXCEPTION 'memory recall refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND lease_epoch=epoch
      AND principal_id=clockgrove.runtime_principal_id();
  IF clockgrove.actor_memory_access(t,s) IS DISTINCT FROM 'readable' THEN
    RETURN jsonb_build_object('available',false,'selection',NULL);
  END IF;
  IF f.memory_selection IS NOT NULL THEN
    RETURN jsonb_build_object('available',false,'selection',jsonb_build_object(
      'callId',f.memory_selection->'callId','selected',
      (SELECT candidate FROM clockgrove.turn_memory_selections
        WHERE tenant_id=t AND session_id=s AND message_id=m)));
  END IF;
  SELECT space_id INTO STRICT sp FROM clockgrove.conversation_sessions WHERE tenant_id=t AND session_id=s;
  SELECT CASE WHEN tl.kind='live'
      THEN clockgrove.usage_budget_refusal(f,sp,'model_call','run_step') IS NULL
      ELSE tl.state='active' AND tl.model_calls_admitted<coalesce((fm.manifest->>'modelCallLimit')::bigint,0)
    END INTO available
    FROM clockgrove.timelines tl LEFT JOIN clockgrove.fork_manifests fm
      ON fm.tenant_id=tl.tenant_id AND fm.world_id=tl.world_id AND fm.branch_timeline_id=tl.timeline_id
    WHERE tl.tenant_id=t AND tl.world_id=f.world_id AND tl.timeline_id=f.timeline_id;
  RETURN jsonb_build_object('available',coalesce(available,false),'selection',NULL);
END $$;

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

-- Memory selection can follow a settled hearing. Leave room for the reply.
CREATE FUNCTION clockgrove.reserve_memory_selection(t text,s text,m text,epoch bigint,max_steps integer,max_cost bigint,ceiling_cost bigint,reply_cost bigint,call_id text) RETURNS boolean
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

CREATE FUNCTION clockgrove.dispatch_memory_selection(t text,s text,m text,epoch bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s) THEN
    RAISE EXCEPTION 'memory selection dispatch refused' USING ERRCODE='42501';
  END IF;
  UPDATE clockgrove.conversation_turn_fibers f
    SET memory_selection=f.memory_selection || '{"dispatched":true}'::jsonb
    WHERE f.tenant_id=t AND f.session_id=s AND f.message_id=m AND f.lease_epoch=epoch
      AND f.phase='accepted' AND f.principal_id=clockgrove.runtime_principal_id()
      AND f.memory_selection IS NOT NULL AND NOT (f.memory_selection ?| ARRAY['selected','dispatched'])
      AND (EXISTS (SELECT 1 FROM clockgrove.usage_reservations r WHERE r.tenant_id=t AND r.session_id=s
        AND r.category='model_call' AND r.source='run_step' AND r.expires_at>statement_timestamp())
        OR EXISTS (SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id=t
          AND tl.world_id=f.world_id AND tl.timeline_id=f.timeline_id AND tl.kind='branch'));
  RETURN FOUND;
END $$;

CREATE FUNCTION clockgrove.meter_memory_selection(t text,s text,m text,q jsonb,st text) RETURNS void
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
    t,'memory_selection:' || encode(sha256(convert_to(jsonb_build_array(s,m)::text,'UTF8')),'hex'),
    f.world_id,f.timeline_id,sp,'model_call','run_step','memory.selection',st,
    f.principal_id,f.persona_id,f.actor_id,s,q,statement_timestamp(),
    clockgrove.usage_world_time(t,f.world_id,f.timeline_id,sp)
  );
END $$;

CREATE FUNCTION clockgrove.settle_memory_selection(t text,s text,m text,epoch bigint,usage jsonb) RETURNS void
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

REVOKE ALL ON FUNCTION clockgrove.memory_recall_state(text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.memory_recall_state(text,text,text,bigint) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.dispatch_memory_selection(text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.dispatch_memory_selection(text,text,text,bigint) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.meter_memory_selection(text,text,text,jsonb,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION clockgrove.reserve_memory_selection(text,text,text,bigint,integer,bigint,bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.reserve_memory_selection(text,text,text,bigint,integer,bigint,bigint,bigint,text) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.settle_memory_selection(text,text,text,bigint,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_memory_selection(text,text,text,bigint,jsonb) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.reserve_turn_model_route(t text, s text, m text, epoch bigint, max_cost bigint, reserve_cost bigint) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; tool_cost bigint;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR max_cost<=0 OR reserve_cost<=0 THEN
    RAISE EXCEPTION 'model reservation refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF NOT FOUND OR f.lease_epoch<>epoch OR f.phase<>'model_running'
     OR f.research_step_reserved_microusd=0 THEN RETURN 'fenced'; END IF;
  max_cost:=least(max_cost,coalesce(f.research_max_cost_microusd,max_cost));
  SELECT coalesce(sum(i.reserved_microusd),0) INTO tool_cost
    FROM clockgrove.mcp_read_admissions a JOIN clockgrove.effect_intents i
      USING(tenant_id,world_id,timeline_id,effect_id)
    WHERE a.tenant_id=t AND a.world_id=f.world_id AND a.timeline_id=f.timeline_id
      AND a.identity->>'sessionId'=s AND a.identity->>'turnId'=m AND a.admitted;
  IF reserve_cost>max_cost-(f.research_reserved_microusd-f.research_released_microusd)-tool_cost THEN
    RETURN 'cost_budget_exhausted';
  END IF;
  UPDATE clockgrove.conversation_turn_fibers
    SET research_reserved_microusd=research_reserved_microusd+reserve_cost,
        research_step_reserved_microusd=research_step_reserved_microusd+reserve_cost
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  RETURN 'reserved';
END $$;

CREATE FUNCTION clockgrove.reserve_turn_model_step(t text, s text, m text, epoch bigint, max_steps integer, max_cost bigint, reserve_cost bigint) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE f clockgrove.conversation_turn_fibers%ROWTYPE; tool_cost bigint;
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR max_steps<=0 OR max_cost<=0 OR reserve_cost<=0 THEN
    RAISE EXCEPTION 'model reservation refused' USING ERRCODE='42501';
  END IF;
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers
    WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=clockgrove.runtime_principal_id() FOR UPDATE;
  IF NOT FOUND OR f.lease_epoch<>epoch OR f.phase<>'model_running' THEN RETURN 'fenced'; END IF;
  max_steps:=least(max_steps,coalesce(f.research_max_model_steps,max_steps));
  max_cost:=least(max_cost,coalesce(f.research_max_cost_microusd,max_cost));
  IF f.research_model_steps>=max_steps THEN RETURN 'model_steps_exhausted'; END IF;
  SELECT coalesce(sum(i.reserved_microusd),0) INTO tool_cost
    FROM clockgrove.mcp_read_admissions a JOIN clockgrove.effect_intents i
      USING(tenant_id,world_id,timeline_id,effect_id)
    WHERE a.tenant_id=t AND a.world_id=f.world_id AND a.timeline_id=f.timeline_id
      AND a.identity->>'sessionId'=s AND a.identity->>'turnId'=m AND a.admitted;
  IF reserve_cost>max_cost-(f.research_reserved_microusd-f.research_released_microusd)-tool_cost THEN
    RETURN 'cost_budget_exhausted';
  END IF;
  UPDATE clockgrove.conversation_turn_fibers
    SET research_max_model_steps=coalesce(research_max_model_steps,max_steps),
        research_max_cost_microusd=coalesce(research_max_cost_microusd,max_cost),
        research_model_steps=research_model_steps+1,
        research_reserved_microusd=research_reserved_microusd+reserve_cost,
        research_step_reserved_microusd=reserve_cost
    WHERE tenant_id=t AND session_id=s AND message_id=m;
  RETURN 'reserved';
END $$;

CREATE FUNCTION clockgrove.runtime_conversation_participant(row_tenant_id text, row_session_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM clockgrove.conversation_participants AS participant
     WHERE participant.tenant_id = row_tenant_id AND participant.session_id = row_session_id
       AND participant.principal_id = clockgrove.runtime_principal_id()
  )
$$;

CREATE FUNCTION clockgrove.runtime_delivery_authorized(t text, w text, tl text, s text, p text, a text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (SELECT 1 FROM clockgrove.conversation_sessions cs
    JOIN clockgrove.conversation_participants cp USING (tenant_id,session_id)
    JOIN clockgrove.world_memberships m ON m.tenant_id=cs.tenant_id AND m.world_id=cs.world_id
      AND m.timeline_id=cs.timeline_id AND m.space_id=cs.space_id AND m.principal_id=cp.principal_id
    WHERE cs.tenant_id=t AND cs.world_id=w AND cs.timeline_id=tl AND (s IS NULL OR cs.space_id=s)
      AND cs.actor_id=a AND cp.principal_id=p AND cs.state<>'deleted'
      AND clockgrove.membership_in_force(m) AND 'runtime:world-observe'=ANY(m.grants)
      -- A shared guest holds no conversation category: only its talk aloud opens a session (issue 2192).
      AND (m.privacy_ceiling->'allowedCategories' ? 'conversation' OR 'world-guest'=ANY(m.roles)))
$$;

-- The conversation protocol's AI disclosure item, worded by the world's installed pack policy
-- (`clockgrove.ai-disclosure-policy`); NULL when the pack has none or the caller may not read
-- conversations. Admission holds every policy resource to UTF-8 JSON, so each is parsed and
-- matched on its decoded `type`, however the pack's bytes escape it.
CREATE FUNCTION clockgrove.world_ai_disclosure(t text, w text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT jsonb_build_object('type','ai_disclosure','protocol',policy.data->>'version',
                            'text',policy.data->>'text','minorsWarning',policy.data->>'minorsWarning')
    FROM clockgrove_birth.pack_installations installation
    JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
    CROSS JOIN LATERAL (SELECT convert_from(resource.content,'UTF8')::jsonb AS data) policy
   WHERE clockgrove.runtime_can_access(t,'conversation') IS TRUE
     AND installation.tenant_id=t AND installation.world_id=w
     AND resource.resource_kind='policies'
     AND policy.data->>'type'='clockgrove.ai-disclosure-policy'
   LIMIT 1
$$;

CREATE TABLE clockgrove.actor_mutes (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text NOT NULL,
    session_id text NOT NULL,
    muted boolean NOT NULL,
    principal_id text NOT NULL,
    version integer NOT NULL,
    changed_at timestamp with time zone NOT NULL,
    CONSTRAINT actor_mutes_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT actor_mutes_changed_at_check CHECK (isfinite(changed_at)),
    CONSTRAINT actor_mutes_session_id_check CHECK ((octet_length(session_id) <= 1024)),
    CONSTRAINT actor_mutes_version_check CHECK ((version >= 1))
);

ALTER TABLE ONLY clockgrove.actor_mutes FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.read_actor_mute(mute_world text, mute_timeline text, mute_space text, mute_actor text, mute_session text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  tenant text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
BEGIN
  IF tenant IS NULL OR principal IS NULL
     OR NOT clockgrove.runtime_can_access(tenant, 'private_cognition')
     OR NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id = tenant AND m.world_id = mute_world AND m.timeline_id = mute_timeline
          AND m.space_id = mute_space AND m.principal_id = principal AND clockgrove.membership_in_force(m)
          AND 'runtime:actor-govern' = ANY (m.grants)
          AND m.privacy_ceiling -> 'allowedCategories' ? 'private_cognition') THEN
    RAISE EXCEPTION 'actor mute refused' USING ERRCODE = '42501';
  END IF;
  -- An actor the timeline does not place in the governed space reads as having no conversation
  -- (issue 1236): a govern grant reaches only its own space's actors.
  IF NOT EXISTS (SELECT 1 FROM clockgrove.space_placements(tenant, mute_world, mute_timeline) AS placed
                  WHERE placed.actor_id = mute_actor AND placed.space_id = mute_space) OR NOT EXISTS (
       SELECT 1 FROM clockgrove.conversation_sessions s
        WHERE s.tenant_id = tenant AND s.world_id = mute_world
          AND s.timeline_id = mute_timeline AND s.actor_id = mute_actor
          AND (mute_session = '' OR s.session_id = mute_session)) THEN
    RAISE EXCEPTION 'conversation not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN clockgrove.actor_muted(tenant, mute_world, mute_timeline, mute_actor, mute_session);
END $$;

CREATE FUNCTION clockgrove.set_actor_mute(mute_world text, mute_timeline text, mute_space text, mute_actor text, mute_session text, mute boolean) RETURNS clockgrove.actor_mutes
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  tenant text := clockgrove.runtime_tenant_id();
  principal text := clockgrove.runtime_principal_id();
  saved clockgrove.actor_mutes%ROWTYPE;
BEGIN
  IF tenant IS NULL OR principal IS NULL OR mute IS NULL
     OR NOT clockgrove.runtime_can_access(tenant, 'private_cognition')
     OR NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id = tenant AND m.world_id = mute_world AND m.timeline_id = mute_timeline
          AND m.space_id = mute_space AND m.principal_id = principal AND clockgrove.membership_in_force(m)
          AND 'runtime:actor-govern' = ANY (m.grants)
          AND m.privacy_ceiling -> 'allowedCategories' ? 'private_cognition') THEN
    RAISE EXCEPTION 'actor mute refused' USING ERRCODE = '42501';
  END IF;
  -- An actor the timeline does not place in the governed space reads as having no conversation
  -- (issue 1236): a govern grant reaches only its own space's actors.
  IF NOT EXISTS (SELECT 1 FROM clockgrove.space_placements(tenant, mute_world, mute_timeline) AS placed
                  WHERE placed.actor_id = mute_actor AND placed.space_id = mute_space) OR NOT EXISTS (
       SELECT 1 FROM clockgrove.conversation_sessions s
        WHERE s.tenant_id = tenant AND s.world_id = mute_world
          AND s.timeline_id = mute_timeline AND s.actor_id = mute_actor
          AND (mute_session = '' OR s.session_id = mute_session)) THEN
    RAISE EXCEPTION 'conversation not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT mute AND NOT EXISTS (
       SELECT 1 FROM clockgrove.actor_mutes m
        WHERE m.tenant_id = tenant AND m.world_id = mute_world AND m.timeline_id = mute_timeline
          AND m.actor_id = mute_actor AND m.session_id = mute_session) THEN
    saved := ROW(tenant, mute_world, mute_timeline, mute_actor, mute_session, false, principal, 0,
                 statement_timestamp());
    RETURN saved;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('actor-mute:' || tenant || ':' || principal));
  IF (SELECT count(*) FROM (
        SELECT 1 FROM clockgrove.actor_mute_changes AS recent
         WHERE recent.tenant_id = tenant AND recent.principal_id = principal
           AND recent.changed_at > statement_timestamp() - interval '1 hour'
         LIMIT 300
      ) AS window_rows) >= 300 THEN
    RAISE EXCEPTION 'actor mute rate limit reached' USING ERRCODE = 'CG013';
  END IF;
  INSERT INTO clockgrove.actor_mutes AS current (
    tenant_id, world_id, timeline_id, actor_id, session_id, muted, principal_id, version, changed_at
  ) VALUES (
    tenant, mute_world, mute_timeline, mute_actor, mute_session, mute, principal, 1,
    statement_timestamp()
  )
  ON CONFLICT (tenant_id, world_id, timeline_id, actor_id, session_id) DO UPDATE
    SET muted = EXCLUDED.muted, principal_id = EXCLUDED.principal_id,
        version = current.version + 1, changed_at = EXCLUDED.changed_at
  RETURNING * INTO saved;
  INSERT INTO clockgrove.actor_mute_changes (
    tenant_id, world_id, timeline_id, space_id, actor_id, session_id, muted, version, principal_id,
    changed_at
  ) VALUES (
    tenant, mute_world, mute_timeline, mute_space, mute_actor, mute_session, mute, saved.version,
    principal, saved.changed_at
  );
  DELETE FROM clockgrove.actor_mute_changes AS expired
   WHERE expired.tenant_id = tenant
     AND expired.change_id IN (
       SELECT candidate.change_id FROM clockgrove.actor_mute_changes AS candidate
        WHERE candidate.tenant_id = tenant
          AND candidate.changed_at < statement_timestamp() - interval '90 days'
        ORDER BY candidate.changed_at
        LIMIT 100
        FOR UPDATE SKIP LOCKED
     );
  RETURN saved;
END;
$$;

CREATE FUNCTION clockgrove.set_world_offer(t text, w text, tl text, s text, oid text, actor text, ttl text, txt text, url text, withdraw boolean) RETURNS TABLE(offer_id text, actor_id text, title text, body text, checkout_url text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
BEGIN
  IF NOT clockgrove.runtime_usage_reader(t, w, tl, s) OR NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
          AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
          AND NOT 'actor' = ANY(m.roles) AND left(m.principal_id, 7) <> 'system:'
          AND ('runtime:world-purchase' = ANY(m.grants) OR 'owner' = ANY(m.roles))) THEN
    RAISE EXCEPTION 'world offer refused' USING ERRCODE = '42501';
  END IF;
  IF withdraw THEN
    UPDATE clockgrove.world_offers o
       SET withdrawn = true, principal_id = clockgrove.runtime_principal_id(),
           updated_at = statement_timestamp()
     WHERE o.tenant_id = t AND o.world_id = w AND o.timeline_id = tl AND o.space_id = s
       AND o.offer_id = oid;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM clockgrove.world_offers o
                    WHERE o.tenant_id = t AND o.world_id = w AND o.timeline_id = tl
                      AND o.space_id = s AND o.offer_id = oid)
       AND (SELECT count(*) FROM clockgrove.world_offers o
             WHERE o.tenant_id = t AND o.world_id = w AND o.timeline_id = tl
               AND o.space_id = s) >= 100 THEN
      RAISE EXCEPTION 'world offer limit' USING ERRCODE = '54000';
    END IF;
    INSERT INTO clockgrove.world_offers AS x (tenant_id, world_id, timeline_id, space_id,
      offer_id, actor_id, title, body, checkout_url, withdrawn, principal_id, updated_at)
    VALUES (t, w, tl, s, oid, actor, ttl, txt, url, false, clockgrove.runtime_principal_id(),
      statement_timestamp())
    ON CONFLICT (tenant_id, world_id, timeline_id, space_id, offer_id)
    DO UPDATE SET actor_id = EXCLUDED.actor_id, title = EXCLUDED.title, body = EXCLUDED.body,
      checkout_url = EXCLUDED.checkout_url, withdrawn = false,
      principal_id = EXCLUDED.principal_id, updated_at = EXCLUDED.updated_at;
  END IF;
  RETURN QUERY SELECT * FROM clockgrove.space_offers(t, w, tl, s);
END $$;

CREATE FUNCTION clockgrove.settle_turn_model_step(t text, s text, m text, epoch bigint, known_cost bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t,'conversation')
     OR NOT clockgrove.runtime_conversation_participant(t,s)
     OR known_cost<0 THEN
    RAISE EXCEPTION 'model settlement refused' USING ERRCODE='42501';
  END IF;
  UPDATE clockgrove.conversation_turn_fibers
    SET research_released_microusd=research_released_microusd
          +CASE WHEN known_cost IS NULL THEN 0 ELSE greatest(0,research_step_reserved_microusd-known_cost) END,
        research_step_reserved_microusd=0
    WHERE tenant_id=t AND session_id=s AND message_id=m
      AND principal_id=clockgrove.runtime_principal_id()
      AND lease_epoch=epoch AND phase='model_running' AND research_step_reserved_microusd>0;
END $$;

CREATE FUNCTION clockgrove.show_offers(t text, w text, tl text, sess text) RETURNS TABLE(offer_id text, actor_id text, title text, body text, checkout_url text, chosen boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE c clockgrove.conversation_sessions%ROWTYPE;
BEGIN
  c := clockgrove.offer_session(t, w, tl, sess);
  INSERT INTO clockgrove.offer_presentations (tenant_id, session_id, offer_id, world_id,
    timeline_id, space_id, principal_id, persona_id, actor_id)
  SELECT t, sess, o.offer_id, w, tl, c.space_id, clockgrove.runtime_principal_id(),
    (SELECT p.persona_id FROM clockgrove.conversation_participants p
      WHERE p.tenant_id = t AND p.session_id = sess
        AND p.principal_id = clockgrove.runtime_principal_id()
      ORDER BY p.persona_id LIMIT 1),
    c.actor_id
    FROM clockgrove.space_offers(t, w, tl, c.space_id) o
   WHERE o.actor_id = c.actor_id
  ON CONFLICT (tenant_id, session_id, offer_id) DO NOTHING;
  RETURN QUERY
    SELECT o.offer_id, o.actor_id, o.title, o.body, o.checkout_url, p.chosen_at IS NOT NULL
      FROM clockgrove.space_offers(t, w, tl, c.space_id) o
      JOIN clockgrove.offer_presentations p
        ON p.tenant_id = t AND p.session_id = sess AND p.offer_id = o.offer_id
     WHERE o.actor_id = c.actor_id
     ORDER BY o.offer_id;
END $$;

CREATE FUNCTION clockgrove.space_offers(t text, w text, tl text, s text) RETURNS TABLE(offer_id text, actor_id text, title text, body text, checkout_url text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT o.offer_id, o.actor_id, o.title, o.body, o.checkout_url
    FROM clockgrove.world_offers o
   WHERE o.tenant_id = t AND o.world_id = w AND o.timeline_id = tl AND o.space_id = s
     AND NOT o.withdrawn
   ORDER BY o.offer_id
$$;

CREATE TABLE clockgrove.actor_mute_changes (
    tenant_id text NOT NULL,
    change_id bigint NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    session_id text NOT NULL,
    muted boolean NOT NULL,
    version integer NOT NULL,
    principal_id text NOT NULL,
    changed_at timestamp with time zone NOT NULL,
    CONSTRAINT actor_mute_changes_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT actor_mute_changes_changed_at_check CHECK (isfinite(changed_at)),
    CONSTRAINT actor_mute_changes_session_id_check CHECK ((octet_length(session_id) <= 1024)),
    CONSTRAINT actor_mute_changes_space_id_check CHECK (((octet_length(space_id) >= 1) AND (octet_length(space_id) <= 1024))),
    CONSTRAINT actor_mute_changes_version_check CHECK ((version >= 1))
);

ALTER TABLE ONLY clockgrove.actor_mute_changes FORCE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.actor_mute_changes ALTER COLUMN change_id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME clockgrove.actor_mute_changes_change_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE clockgrove.channel_bindings (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    principal_id text NOT NULL,
    session_id text NOT NULL,
    channel text NOT NULL,
    thread_id text NOT NULL,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    unnamed boolean DEFAULT false NOT NULL,
    CONSTRAINT channel_bindings_channel_check CHECK (((octet_length(channel) >= 1) AND (octet_length(channel) <= 256))),
    CONSTRAINT channel_bindings_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT channel_bindings_thread_id_check CHECK (((octet_length(thread_id) >= 1) AND (octet_length(thread_id) <= 1024)))
);

ALTER TABLE ONLY clockgrove.channel_bindings FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.conversation_messages (
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    principal_id text,
    sequence integer NOT NULL,
    message_id text NOT NULL,
    role text NOT NULL,
    author_id text NOT NULL,
    voice_mode text,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    content_artifact_id text NOT NULL,
    grounding jsonb,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT conversation_messages_grounding CHECK (grounding IS NULL OR (role = 'actor' AND voice_mode IN ('cognitive','interpreted') AND grounding->>'mode' = voice_mode AND grounding->'sessionScope'->>'sessionId' = session_id)),
    CONSTRAINT conversation_messages_author CHECK (((role = 'caretaker'::text) = (principal_id IS NOT NULL))),
    CONSTRAINT conversation_messages_author_id_check CHECK (((octet_length(author_id) >= 1) AND (octet_length(author_id) <= 1024))),
    CONSTRAINT conversation_messages_message_id_check CHECK (((octet_length(message_id) >= 1) AND (octet_length(message_id) <= 1030))),
    CONSTRAINT conversation_messages_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT conversation_messages_role_check CHECK ((role = ANY (ARRAY['caretaker'::text, 'actor'::text]))),
    CONSTRAINT conversation_messages_sequence_check CHECK (((sequence >= 1) AND (sequence <= 1000))),
    CONSTRAINT conversation_messages_voice CHECK (((role = 'caretaker'::text) = (voice_mode IS NULL))),
    CONSTRAINT conversation_messages_voice_mode_check CHECK ((voice_mode = ANY (ARRAY['cognitive'::text, 'interpreted'::text, 'canonical'::text])))
);

ALTER TABLE ONLY clockgrove.conversation_messages FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.conversation_participants (
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    principal_id text NOT NULL,
    persona_id text NOT NULL,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT conversation_participants_persona_id_check CHECK (((octet_length(persona_id) >= 1) AND (octet_length(persona_id) <= 1024))),
    CONSTRAINT conversation_participants_principal_id_check CHECK (((octet_length(principal_id) >= 1) AND (octet_length(principal_id) <= 1024))),
    CONSTRAINT conversation_participants_privacy_class_check CHECK ((privacy_class = 'conversation'::text))
);

ALTER TABLE ONLY clockgrove.conversation_participants FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.conversation_turn_fibers (
    trace_id text DEFAULT coalesce(nullif(current_setting('app.trace_id', true), ''), replace(gen_random_uuid()::text, '-', '')) NOT NULL,
    CONSTRAINT conversation_turn_fibers_trace_id_check CHECK (trace_id ~ '^[0-9a-f]{32}$' AND trace_id <> repeat('0', 32)),
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    preview_fixture_run_key text CONSTRAINT paired_fixture_origin CHECK (preview_fixture_run_key ~ '^[0-9a-f]{64}$'
      AND message_id='preview-fixture:'||preview_fixture_run_key),
    preview_fixture_admission text CONSTRAINT paired_fixture_admission CHECK (preview_fixture_admission IS NULL OR (preview_fixture_admission IN ('admitted','preview_model_budget_exhausted') AND preview_fixture_run_key IS NOT NULL)),
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    actor_id text NOT NULL,
    principal_id text NOT NULL,
    persona_id text NOT NULL,
    input_artifact_id text NOT NULL,
    phase text DEFAULT 'accepted'::text NOT NULL,
    attempt integer DEFAULT 0 NOT NULL,
    lease_epoch bigint DEFAULT 0 NOT NULL,
    lease_holder text,
    run_id text,
    reply_artifact_id text,
    proposal_artifact_id text,
    proposal_privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    input_revision integer,
    capability_revision bigint DEFAULT 0 NOT NULL,
    answer_grounding jsonb,
    outcome_code text,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    inbound_artifact_id text,
    research_artifact_id text,
    research_privacy_class text DEFAULT 'private_cognition'::text NOT NULL,
    research_max_model_steps integer,
    research_max_cost_microusd bigint,
    research_model_steps integer DEFAULT 0 NOT NULL,
    research_model_answers integer DEFAULT 0 NOT NULL,
    research_reserved_microusd bigint DEFAULT 0 NOT NULL,
    research_known_cost_microusd bigint DEFAULT 0 NOT NULL,
    research_unknown_cost_count integer DEFAULT 0 NOT NULL,
    research_released_microusd bigint DEFAULT 0 NOT NULL,
    research_step_reserved_microusd bigint DEFAULT 0 CONSTRAINT conversation_turn_fibers_research_step_reserved_microu_not_null NOT NULL,
    referral_checked boolean DEFAULT false NOT NULL,
    referral jsonb,
    referral_dispatched boolean DEFAULT false NOT NULL,
    scene_reference jsonb,
    scene_reference_reserved_microusd bigint,
    scene_reference_dispatch jsonb,
    scene_reference_settled boolean DEFAULT false NOT NULL,
    memory_selection jsonb,
    -- The reply whose claims and sources this turn read again, and may repeat (issue 1987).
    said_message_id text,
    -- In a talk aloud, how many sentences of its reply were said, from the first (issue 1987).
    spoken_sentences integer,
    -- For each line that reply is said in, how many of its sourced claims are said in full by its end.
    spoken_claims integer[],
    stance_hearing jsonb CONSTRAINT conversation_turn_fibers_hearing_check CHECK (octet_length(stance_hearing::text)<=131072),
    CONSTRAINT conversation_turn_fibers_spoken_sentences_check CHECK (spoken_sentences >= 0),
    CONSTRAINT conversation_turn_fibers_memory_selection_check CHECK (memory_selection IS NULL OR
      (jsonb_typeof(memory_selection)='object' AND octet_length(memory_selection::text)<=4096)),
    CONSTRAINT conversation_turn_fibers_scene_reference_reserved_check CHECK ((scene_reference_reserved_microusd >= 0)),
    CONSTRAINT conversation_turn_fibers_scene_reference_dispatch_check CHECK (((scene_reference_dispatch IS NULL) = (scene_reference_reserved_microusd IS NULL)
      AND (scene_reference_dispatch IS NULL OR (jsonb_typeof(scene_reference_dispatch) = 'object'::text
        AND octet_length(scene_reference_dispatch::text) <= 4096)))),
    CONSTRAINT conversation_turn_fibers_scene_reference_check CHECK ((scene_reference IS NULL
      OR (jsonb_typeof(scene_reference) = 'array'::text AND jsonb_array_length(scene_reference) <= 8
        AND octet_length(scene_reference::text) <= 4096))),
    CONSTRAINT conversation_turn_fibers_referral_check CHECK ((referral IS NULL OR (referral_checked
      AND jsonb_typeof(referral) = 'object'::text
      AND (referral ?& ARRAY['type'::text, 'protocol'::text, 'text'::text, 'resource'::text])
      AND (referral - ARRAY['type'::text, 'protocol'::text, 'text'::text, 'resource'::text]) = '{}'::jsonb
      AND (referral ->> 'type') = 'crisis_referral'::text
      AND jsonb_typeof(referral -> 'protocol') = 'string'::text
      AND octet_length(referral ->> 'protocol') BETWEEN 1 AND 256
      AND (referral ->> 'protocol') !~ '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$'::text
      AND jsonb_typeof(referral -> 'text') = 'string'::text
      AND octet_length(referral ->> 'text') >= 1
      AND jsonb_typeof(referral -> 'resource') = 'string'::text
      AND octet_length(referral ->> 'resource') >= 1
      AND octet_length(referral::text) <= 8192) IS TRUE)),
    CONSTRAINT conversation_turn_fibers_attempt_check CHECK (((attempt >= 0) AND (attempt <= 2000))),
    CONSTRAINT conversation_turn_fibers_capability_revision_check CHECK ((capability_revision >= 0)),
    CONSTRAINT conversation_turn_fibers_check CHECK (((research_model_answers >= 0) AND (research_model_answers <= research_model_steps))),
    CONSTRAINT conversation_turn_fibers_input_revision_check CHECK ((input_revision >= 0)),
    CONSTRAINT conversation_turn_fibers_lease_epoch_check CHECK ((lease_epoch >= 0)),
    CONSTRAINT conversation_turn_fibers_lease_holder_check CHECK (((octet_length(lease_holder) >= 1) AND (octet_length(lease_holder) <= 256))),
    CONSTRAINT conversation_turn_fibers_message_id_check CHECK (((octet_length(message_id) >= 1) AND (octet_length(message_id) <= 1024))),
    CONSTRAINT conversation_turn_fibers_outcome_code_check CHECK ((outcome_code ~ '^[a-z_]{1,64}$'::text)),
    CONSTRAINT conversation_turn_fibers_phase_check CHECK ((phase = ANY (ARRAY['accepted'::text, 'context_pending'::text, 'context_ready'::text, 'model_running'::text, 'proposal_validating'::text, 'approval_waiting'::text, 'tool_waiting'::text, 'tool_completed'::text, 'committing'::text, 'finalizing'::text, 'completed'::text, 'rejected'::text, 'cancelled'::text, 'failed'::text, 'abandoned'::text]))),
    CONSTRAINT conversation_turn_fibers_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT conversation_turn_fibers_proposal_privacy_class_check CHECK ((proposal_privacy_class = 'private_cognition'::text)),
    CONSTRAINT conversation_turn_fibers_research_known_cost_microusd_check CHECK (((research_known_cost_microusd >= 0) AND (research_known_cost_microusd <= '9007199254740991'::bigint))),
    CONSTRAINT conversation_turn_fibers_research_max_cost_microusd_check CHECK (((research_max_cost_microusd >= 1) AND (research_max_cost_microusd <= '9007199254740991'::bigint))),
    CONSTRAINT conversation_turn_fibers_research_max_model_steps_check CHECK ((research_max_model_steps > 0)),
    CONSTRAINT conversation_turn_fibers_research_model_steps_check CHECK ((research_model_steps >= 0)),
    CONSTRAINT conversation_turn_fibers_research_privacy_class_check CHECK ((research_privacy_class = 'private_cognition'::text)),
    CONSTRAINT conversation_turn_fibers_research_released_check CHECK ((research_released_microusd <= research_reserved_microusd)),
    CONSTRAINT conversation_turn_fibers_research_released_microusd_check CHECK (((research_released_microusd >= 0) AND (research_released_microusd <= '9007199254740991'::bigint))),
    CONSTRAINT conversation_turn_fibers_research_reserved_microusd_check CHECK (((research_reserved_microusd >= 0) AND (research_reserved_microusd <= '9007199254740991'::bigint))),
    CONSTRAINT conversation_turn_fibers_research_step_reserved_microusd_check CHECK (((research_step_reserved_microusd >= 0) AND (research_step_reserved_microusd <= '9007199254740991'::bigint))),
    CONSTRAINT conversation_turn_fibers_research_unknown_cost_count_check CHECK ((research_unknown_cost_count >= 0))
);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.conversation_turns (
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    principal_id text NOT NULL,
    turn integer NOT NULL,
    input_sequence integer NOT NULL,
    output_sequence integer NOT NULL,
    model text NOT NULL,
    state text NOT NULL,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT conversation_turns_model_check CHECK ((model ~ '^[a-z0-9][a-z0-9._-]{0,127}$'::text)),
    CONSTRAINT conversation_turns_order CHECK ((output_sequence > input_sequence)),
    CONSTRAINT conversation_turns_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT conversation_turns_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'completed'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT conversation_turns_turn_check CHECK (((turn >= 1) AND (turn <= 500)))
);

ALTER TABLE ONLY clockgrove.conversation_turns FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.deliveries (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    principal_id text NOT NULL,
    session_id text NOT NULL,
    dedupe_key text NOT NULL,
    reservation_id text NOT NULL,
    reserved_units bigint NOT NULL,
    content_artifact_id text NOT NULL,
    privacy_class text DEFAULT 'conversation'::text NOT NULL,
    request jsonb NOT NULL,
    receipt jsonb NOT NULL,
    status text NOT NULL,
    -- Match the JavaScript-safe integer bound already used for reserved units.
    retry_count bigint DEFAULT 0 NOT NULL CHECK (retry_count BETWEEN 0 AND 9007199254740991),
    last_retry_at timestamp with time zone,
    CONSTRAINT deliveries_retry_evidence CHECK ((retry_count=0) = (last_retry_at IS NULL)),
    CONSTRAINT deliveries_check CHECK (((((request ->> 'actorId'::text) = actor_id) AND ((request ->> 'sessionId'::text) = session_id) AND ((request ->> 'recipientPrincipalId'::text) = principal_id) AND ((request ->> 'dedupeKey'::text) = dedupe_key) AND ((request ->> 'contentArtifactId'::text) = content_artifact_id) AND ((request ->> 'privacyClass'::text) = privacy_class) AND (((request -> 'scope'::text) ->> 'tenantId'::text) = tenant_id) AND (((request -> 'scope'::text) ->> 'worldId'::text) = world_id) AND (((request -> 'scope'::text) ->> 'timelineId'::text) = timeline_id) AND (((request -> 'scope'::text) ->> 'spaceId'::text) = space_id) AND (((request -> 'budgetReservation'::text) ->> 'id'::text) = reservation_id) AND ((receipt -> 'request'::text) = request) AND ((receipt ->> 'status'::text) = status) AND (((receipt ->> 'reservedUnits'::text))::bigint = reserved_units)) IS TRUE)),
    CONSTRAINT deliveries_dedupe_key_check CHECK (((octet_length(dedupe_key) >= 1) AND (octet_length(dedupe_key) <= 1024))),
    CONSTRAINT deliveries_privacy_class_check CHECK ((privacy_class = 'conversation'::text)),
    CONSTRAINT deliveries_request_check CHECK ((octet_length((request)::text) <= 16384)),
    CONSTRAINT deliveries_reservation_id_check CHECK (((octet_length(reservation_id) >= 1) AND (octet_length(reservation_id) <= 1024))),
    CONSTRAINT deliveries_reserved_units_check CHECK (((reserved_units >= 0) AND (reserved_units <= '9007199254740991'::bigint))),
    CONSTRAINT deliveries_status_check CHECK ((status = ANY (ARRAY['reserved'::text, 'approved'::text, 'delayed'::text, 'downgraded'::text, 'rejected'::text])))
);

ALTER TABLE ONLY clockgrove.deliveries FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.delivery_consent (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    principal_id text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    timezone text NOT NULL,
    quiet_start integer,
    quiet_end integer,
    version integer NOT NULL,
    budget_limit bigint NOT NULL,
    reserved_units bigint DEFAULT 0 NOT NULL,
    CONSTRAINT delivery_consent_budget_limit_check CHECK (((budget_limit >= 0) AND (budget_limit <= '9007199254740991'::bigint))),
    CONSTRAINT delivery_consent_check CHECK (((reserved_units >= 0) AND (reserved_units <= budget_limit))),
    CONSTRAINT delivery_consent_check1 CHECK (((quiet_start IS NULL) = (quiet_end IS NULL))),
    CONSTRAINT delivery_consent_quiet_end_check CHECK (((quiet_end >= 0) AND (quiet_end <= 1439))),
    CONSTRAINT delivery_consent_quiet_start_check CHECK (((quiet_start >= 0) AND (quiet_start <= 1439))),
    CONSTRAINT delivery_consent_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY clockgrove.delivery_consent FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.delivery_sink_receipts (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    actor_id text NOT NULL,
    principal_id text NOT NULL,
    dedupe_key text NOT NULL,
    sink text NOT NULL,
    content_artifact_id text NOT NULL,
    CONSTRAINT delivery_sink_receipts_sink_check CHECK ((sink = ANY (ARRAY['fake'::text, 'preview'::text])))
);

ALTER TABLE ONLY clockgrove.delivery_sink_receipts FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.offer_presentations (
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    offer_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    persona_id text,
    actor_id text NOT NULL,
    shown_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    chosen_at timestamp with time zone,
    CONSTRAINT offer_presentations_check CHECK ((chosen_at >= shown_at))
);

ALTER TABLE ONLY clockgrove.offer_presentations FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.world_offers (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    offer_id text NOT NULL,
    actor_id text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    checkout_url text,
    withdrawn boolean DEFAULT false NOT NULL,
    principal_id text NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT world_offers_actor_id_check CHECK (((octet_length(actor_id) >= 1) AND (octet_length(actor_id) <= 1024))),
    CONSTRAINT world_offers_body_check CHECK ((char_length(body) <= 280)),
    CONSTRAINT world_offers_checkout_url_check CHECK (((checkout_url ~ '^https://'::text) AND (octet_length(checkout_url) <= 2048))),
    CONSTRAINT world_offers_offer_id_check CHECK ((offer_id ~ '^[A-Za-z0-9._:-]{1,128}$'::text)),
    CONSTRAINT world_offers_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 80)))
);

ALTER TABLE ONLY clockgrove.world_offers FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.actor_mute_changes
    ADD CONSTRAINT actor_mute_changes_pkey PRIMARY KEY (tenant_id, change_id);

ALTER TABLE ONLY clockgrove.actor_mutes
    ADD CONSTRAINT actor_mutes_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, actor_id, session_id);

ALTER TABLE ONLY clockgrove.channel_bindings
    ADD CONSTRAINT channel_bindings_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id, channel, thread_id);

ALTER TABLE ONLY clockgrove.channel_bindings
    ADD CONSTRAINT channel_bindings_tenant_id_session_id_key UNIQUE (tenant_id, session_id);

ALTER TABLE ONLY clockgrove.conversation_messages
    ADD CONSTRAINT conversation_messages_pkey PRIMARY KEY (tenant_id, session_id, sequence);

ALTER TABLE ONLY clockgrove.conversation_messages
    ADD CONSTRAINT conversation_messages_tenant_id_session_id_message_id_key UNIQUE (tenant_id, session_id, message_id);

ALTER TABLE ONLY clockgrove.conversation_participants
    ADD CONSTRAINT conversation_participants_pkey PRIMARY KEY (tenant_id, session_id, principal_id);

ALTER TABLE ONLY clockgrove.conversation_participants
    ADD CONSTRAINT conversation_participants_tenant_id_session_id_persona_id_key UNIQUE (tenant_id, session_id, persona_id);

ALTER TABLE ONLY clockgrove.conversation_participants
    ADD CONSTRAINT conversation_participants_tenant_id_session_id_principal_id_key UNIQUE (tenant_id, session_id, principal_id, persona_id);

ALTER TABLE ONLY clockgrove.conversation_sessions
    ADD CONSTRAINT conversation_sessions_channel_key UNIQUE (tenant_id, session_id, channel);

ALTER TABLE ONLY clockgrove.conversation_sessions
    ADD CONSTRAINT conversation_sessions_pkey PRIMARY KEY (tenant_id, session_id);

ALTER TABLE ONLY clockgrove.conversation_sessions
    ADD CONSTRAINT conversation_sessions_scope_key UNIQUE (tenant_id, world_id, timeline_id, session_id);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers
    ADD CONSTRAINT conversation_turn_fibers_pkey PRIMARY KEY (tenant_id, session_id, message_id);

CREATE TABLE clockgrove.turn_memory_selections (
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    message_id text NOT NULL,
    candidate text NOT NULL CHECK (octet_length(candidate) BETWEEN 1 AND 4096),
    PRIMARY KEY (tenant_id,session_id,message_id),
    FOREIGN KEY (tenant_id,session_id,message_id)
      REFERENCES clockgrove.conversation_turn_fibers(tenant_id,session_id,message_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.turn_memory_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.turn_memory_selections FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.conversation_turns
    ADD CONSTRAINT conversation_turns_pkey PRIMARY KEY (tenant_id, session_id, turn);

ALTER TABLE ONLY clockgrove.deliveries
    ADD CONSTRAINT deliveries_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, actor_id, principal_id, dedupe_key);

ALTER TABLE ONLY clockgrove.deliveries
    ADD CONSTRAINT deliveries_tenant_id_world_id_timeline_id_actor_id_principa_key UNIQUE (tenant_id, world_id, timeline_id, actor_id, principal_id, reservation_id);

ALTER TABLE ONLY clockgrove.delivery_consent
    ADD CONSTRAINT delivery_consent_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, actor_id, principal_id);

ALTER TABLE ONLY clockgrove.delivery_sink_receipts
    ADD CONSTRAINT delivery_sink_receipts_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, actor_id, principal_id, dedupe_key);

ALTER TABLE ONLY clockgrove.offer_presentations
    ADD CONSTRAINT offer_presentations_pkey PRIMARY KEY (tenant_id, session_id, offer_id);

ALTER TABLE ONLY clockgrove.world_offers
    ADD CONSTRAINT world_offers_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, space_id, offer_id);

CREATE INDEX actor_mute_changes_principal_changed_at ON clockgrove.actor_mute_changes USING btree (tenant_id, principal_id, changed_at);

CREATE INDEX actor_mute_changes_tenant_changed_at ON clockgrove.actor_mute_changes USING btree (tenant_id, changed_at);

CREATE UNIQUE INDEX channel_bindings_unnamed_thread ON clockgrove.channel_bindings USING btree (tenant_id, world_id, timeline_id, principal_id, thread_id) WHERE unnamed;

CREATE INDEX conversation_participants_principal ON clockgrove.conversation_participants USING btree (tenant_id, principal_id, session_id);

CREATE UNIQUE INDEX conversation_sessions_wake ON clockgrove.conversation_sessions USING btree (tenant_id, wake_of, wake_generation) WHERE (wake_of IS NOT NULL);

CREATE INDEX conversation_turn_fibers_actor ON clockgrove.conversation_turn_fibers USING btree (tenant_id, world_id, timeline_id, actor_id, principal_id) WHERE (phase <> ALL (ARRAY['completed'::text, 'rejected'::text, 'cancelled'::text, 'failed'::text, 'abandoned'::text]));

CREATE UNIQUE INDEX conversation_turn_fibers_open ON clockgrove.conversation_turn_fibers USING btree (tenant_id, session_id) WHERE (phase <> ALL (ARRAY['completed'::text, 'rejected'::text, 'cancelled'::text, 'failed'::text, 'abandoned'::text]));

CREATE INDEX deliveries_delayed_actor_recipient ON clockgrove.deliveries USING btree (tenant_id, world_id, timeline_id, actor_id, principal_id, dedupe_key) WHERE (status = 'delayed'::text);

CREATE INDEX world_offers_actor ON clockgrove.world_offers USING btree (tenant_id, world_id, timeline_id, space_id, actor_id);

CREATE TRIGGER actor_activation_delivery_immutable BEFORE UPDATE ON clockgrove.actor_activations FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_activation_delivery_intent();

CREATE TRIGGER actor_mute_changes_immutable_rows BEFORE UPDATE ON clockgrove.actor_mute_changes FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_mute_changes_no_truncate BEFORE TRUNCATE ON clockgrove.actor_mute_changes FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER actor_mutes_no_truncate BEFORE TRUNCATE ON clockgrove.actor_mutes FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER channel_bindings_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.channel_bindings FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER channel_bindings_immutable_truncate BEFORE TRUNCATE ON clockgrove.channel_bindings FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_messages_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.conversation_messages FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_messages_immutable_truncate BEFORE TRUNCATE ON clockgrove.conversation_messages FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_participants_guard BEFORE INSERT ON clockgrove.conversation_participants FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_conversation_participant();

CREATE TRIGGER conversation_participants_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.conversation_participants FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_participants_immutable_truncate BEFORE TRUNCATE ON clockgrove.conversation_participants FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_sessions_guard BEFORE INSERT OR UPDATE ON clockgrove.conversation_sessions FOR EACH ROW WHEN (NOT clockgrove.taking_back()) EXECUTE FUNCTION clockgrove.guard_conversation_session();

CREATE TRIGGER conversation_sessions_immutable_truncate BEFORE TRUNCATE ON clockgrove.conversation_sessions FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_turn_fibers_guard BEFORE INSERT OR UPDATE ON clockgrove.conversation_turn_fibers FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_turn_fiber();

CREATE TRIGGER conversation_turn_fibers_no_delete BEFORE DELETE ON clockgrove.conversation_turn_fibers FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_turn_fibers_no_truncate BEFORE TRUNCATE ON clockgrove.conversation_turn_fibers FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_turn_fibers_research_release BEFORE INSERT OR UPDATE ON clockgrove.conversation_turn_fibers FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_turn_research_release();

CREATE TRIGGER conversation_turns_immutable_rows BEFORE DELETE OR UPDATE ON clockgrove.conversation_turns FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER conversation_turns_immutable_truncate BEFORE TRUNCATE ON clockgrove.conversation_turns FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER deliveries_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.deliveries FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER delivery_consent_guard BEFORE INSERT OR UPDATE ON clockgrove.delivery_consent FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_delivery_consent();

CREATE TRIGGER delivery_consent_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.delivery_consent FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER delivery_record_guard BEFORE INSERT OR UPDATE ON clockgrove.deliveries FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_delivery_record();

CREATE CONSTRAINT TRIGGER delivery_requires_decision AFTER INSERT ON clockgrove.deliveries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.require_delivery_decision();

CREATE TRIGGER delivery_sink_guard BEFORE INSERT ON clockgrove.delivery_sink_receipts FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_delivery_sink();

CREATE TRIGGER delivery_sink_immutable BEFORE DELETE OR UPDATE ON clockgrove.delivery_sink_receipts FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER delivery_sink_receipts_no_delete BEFORE DELETE OR TRUNCATE ON clockgrove.delivery_sink_receipts FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER offer_presentations_no_delete BEFORE DELETE ON clockgrove.offer_presentations FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER offer_presentations_no_truncate BEFORE TRUNCATE ON clockgrove.offer_presentations FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER world_offers_no_delete BEFORE DELETE ON clockgrove.world_offers FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER world_offers_no_truncate BEFORE TRUNCATE ON clockgrove.world_offers FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

ALTER TABLE ONLY clockgrove.actor_activations
    ADD CONSTRAINT actor_activations_tenant_id_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES clockgrove.conversation_sessions(tenant_id, session_id);

ALTER TABLE ONLY clockgrove.actor_documents
    ADD CONSTRAINT actor_documents_tenant_id_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES clockgrove.conversation_sessions(tenant_id, session_id);

ALTER TABLE ONLY clockgrove.actor_mute_changes
    ADD CONSTRAINT actor_mute_changes_tenant_id_principal_id_fkey FOREIGN KEY (tenant_id, principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.actor_mute_changes
    ADD CONSTRAINT actor_mute_changes_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.actor_mutes
    ADD CONSTRAINT actor_mutes_tenant_id_principal_id_fkey FOREIGN KEY (tenant_id, principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.actor_mutes
    ADD CONSTRAINT actor_mutes_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.actor_reply_shadow
    ADD CONSTRAINT actor_reply_shadow_tenant_id_session_id_message_id_fkey FOREIGN KEY (tenant_id, session_id, message_id) REFERENCES clockgrove.conversation_turn_fibers(tenant_id, session_id, message_id);

ALTER TABLE ONLY clockgrove.agent_runs
    ADD CONSTRAINT agent_runs_tenant_id_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES clockgrove.conversation_sessions(tenant_id, session_id);

ALTER TABLE ONLY clockgrove.agent_runs
    ADD CONSTRAINT agent_runs_tenant_id_session_id_principal_id_persona_id_fkey FOREIGN KEY (tenant_id, session_id, principal_id, persona_id) REFERENCES clockgrove.conversation_participants(tenant_id, session_id, principal_id, persona_id);

ALTER TABLE ONLY clockgrove.channel_bindings
    ADD CONSTRAINT channel_bindings_tenant_id_session_id_channel_fkey FOREIGN KEY (tenant_id, session_id, channel) REFERENCES clockgrove.conversation_sessions(tenant_id, session_id, channel) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY clockgrove.channel_bindings
    ADD CONSTRAINT channel_bindings_tenant_id_session_id_principal_id_fkey FOREIGN KEY (tenant_id, session_id, principal_id) REFERENCES clockgrove.conversation_participants(tenant_id, session_id, principal_id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY clockgrove.channel_bindings
    ADD CONSTRAINT channel_bindings_tenant_id_world_id_timeline_id_session_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, session_id) REFERENCES clockgrove.conversation_sessions(tenant_id, world_id, timeline_id, session_id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY clockgrove.conversation_messages
    ADD CONSTRAINT conversation_messages_tenant_id_content_artifact_id_privac_fkey FOREIGN KEY (tenant_id, content_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.conversation_messages
    ADD CONSTRAINT conversation_messages_tenant_id_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES clockgrove.conversation_sessions(tenant_id, session_id);

ALTER TABLE ONLY clockgrove.conversation_messages
    ADD CONSTRAINT conversation_messages_tenant_id_session_id_principal_id_au_fkey FOREIGN KEY (tenant_id, session_id, principal_id, author_id) REFERENCES clockgrove.conversation_participants(tenant_id, session_id, principal_id, persona_id);

ALTER TABLE ONLY clockgrove.conversation_participants
    ADD CONSTRAINT conversation_participants_tenant_id_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES clockgrove.conversation_sessions(tenant_id, session_id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY clockgrove.conversation_sessions
    ADD CONSTRAINT conversation_sessions_tenant_id_title_artifact_id_privacy__fkey FOREIGN KEY (tenant_id, title_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.conversation_sessions
    ADD CONSTRAINT conversation_sessions_tenant_id_world_id_timeline_id_parti_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, partition_id, space_id) REFERENCES clockgrove.timeline_partitions(tenant_id, world_id, timeline_id, partition_id, space_id);

ALTER TABLE ONLY clockgrove.conversation_sessions
    ADD CONSTRAINT conversation_sessions_wake_of_fkey FOREIGN KEY (tenant_id, wake_of) REFERENCES clockgrove.conversation_sessions(tenant_id, session_id);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers
    ADD CONSTRAINT conversation_turn_fibers_tenant_id_input_artifact_id_priva_fkey FOREIGN KEY (tenant_id, input_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers
    ADD CONSTRAINT conversation_turn_fibers_tenant_id_proposal_artifact_id_pr_fkey FOREIGN KEY (tenant_id, proposal_artifact_id, proposal_privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers
    ADD CONSTRAINT conversation_turn_fibers_tenant_id_reply_artifact_id_priva_fkey FOREIGN KEY (tenant_id, reply_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers
    ADD CONSTRAINT conversation_turn_fibers_tenant_id_research_artifact_id_re_fkey FOREIGN KEY (tenant_id, research_artifact_id, research_privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers
    ADD CONSTRAINT conversation_turn_fibers_tenant_id_run_id_fkey FOREIGN KEY (tenant_id, run_id) REFERENCES clockgrove.agent_runs(tenant_id, run_id);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers
    ADD CONSTRAINT conversation_turn_fibers_tenant_id_session_id_principal_id_fkey FOREIGN KEY (tenant_id, session_id, principal_id, persona_id) REFERENCES clockgrove.conversation_participants(tenant_id, session_id, principal_id, persona_id);

ALTER TABLE ONLY clockgrove.conversation_turns
    ADD CONSTRAINT conversation_turns_tenant_id_session_id_input_sequence_fkey FOREIGN KEY (tenant_id, session_id, input_sequence) REFERENCES clockgrove.conversation_messages(tenant_id, session_id, sequence);

ALTER TABLE ONLY clockgrove.conversation_turns
    ADD CONSTRAINT conversation_turns_tenant_id_session_id_output_sequence_fkey FOREIGN KEY (tenant_id, session_id, output_sequence) REFERENCES clockgrove.conversation_messages(tenant_id, session_id, sequence);

ALTER TABLE ONLY clockgrove.conversation_turns
    ADD CONSTRAINT conversation_turns_tenant_id_session_id_principal_id_fkey FOREIGN KEY (tenant_id, session_id, principal_id) REFERENCES clockgrove.conversation_participants(tenant_id, session_id, principal_id);

ALTER TABLE ONLY clockgrove.deliveries
    ADD CONSTRAINT deliveries_tenant_id_content_artifact_id_privacy_class_fkey FOREIGN KEY (tenant_id, content_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.deliveries
    ADD CONSTRAINT deliveries_tenant_id_world_id_timeline_id_session_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, session_id) REFERENCES clockgrove.conversation_sessions(tenant_id, world_id, timeline_id, session_id);

ALTER TABLE ONLY clockgrove.delivery_consent
    ADD CONSTRAINT delivery_consent_tenant_id_principal_id_fkey FOREIGN KEY (tenant_id, principal_id) REFERENCES clockgrove.tenant_principals(tenant_id, principal_id);

ALTER TABLE ONLY clockgrove.delivery_consent
    ADD CONSTRAINT delivery_consent_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.delivery_sink_receipts
    ADD CONSTRAINT delivery_sink_receipts_tenant_id_world_id_timeline_id_acto_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, actor_id, principal_id, dedupe_key) REFERENCES clockgrove.deliveries(tenant_id, world_id, timeline_id, actor_id, principal_id, dedupe_key);

ALTER TABLE ONLY clockgrove.moderation_shadow
    ADD CONSTRAINT moderation_shadow_tenant_id_session_id_message_id_fkey FOREIGN KEY (tenant_id, session_id, message_id) REFERENCES clockgrove.conversation_turn_fibers(tenant_id, session_id, message_id);

ALTER TABLE ONLY clockgrove.offer_presentations
    ADD CONSTRAINT offer_presentations_tenant_id_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES clockgrove.conversation_sessions(tenant_id, session_id);

ALTER TABLE ONLY clockgrove.offer_presentations
    ADD CONSTRAINT offer_presentations_tenant_id_world_id_timeline_id_space_i_fkey FOREIGN KEY (tenant_id, world_id, timeline_id, space_id, offer_id) REFERENCES clockgrove.world_offers(tenant_id, world_id, timeline_id, space_id, offer_id);

ALTER TABLE ONLY clockgrove.run_steps
    ADD CONSTRAINT run_steps_tenant_id_session_id_output_message_id_fkey FOREIGN KEY (tenant_id, session_id, output_message_id) REFERENCES clockgrove.conversation_messages(tenant_id, session_id, message_id);

ALTER TABLE ONLY clockgrove.conversation_turn_fibers
    ADD CONSTRAINT turn_inbound_artifact FOREIGN KEY (tenant_id, inbound_artifact_id, privacy_class) REFERENCES clockgrove.artifact_references(tenant_id, artifact_id, privacy_class);

ALTER TABLE ONLY clockgrove.wake_triage
    ADD CONSTRAINT wake_triage_tenant_id_session_id_message_id_fkey FOREIGN KEY (tenant_id, session_id, message_id) REFERENCES clockgrove.conversation_turn_fibers(tenant_id, session_id, message_id);

ALTER TABLE ONLY clockgrove.world_offers
    ADD CONSTRAINT world_offers_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

CREATE POLICY actor_mute_change_reader ON clockgrove.actor_mute_changes FOR SELECT USING (((clockgrove.runtime_can_access(tenant_id, 'private_cognition'::text) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id) OR ((world_id, timeline_id) IN (SELECT r.world_id, r.timeline_id FROM clockgrove.runtime_private_timelines() r)) OR ((world_id, timeline_id, actor_id) IN (SELECT r.world_id, r.timeline_id, r.actor_id FROM clockgrove.runtime_private_actors() r)))) OR clockgrove.runtime_can_access(tenant_id, 'operator_evidence'::text)));

ALTER TABLE clockgrove.actor_mute_changes ENABLE ROW LEVEL SECURITY;

CREATE POLICY actor_mute_reader ON clockgrove.actor_mutes FOR SELECT USING (((clockgrove.runtime_can_access(tenant_id, 'private_cognition'::text) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id) OR ((world_id, timeline_id) IN (SELECT r.world_id, r.timeline_id FROM clockgrove.runtime_private_timelines() r)) OR ((world_id, timeline_id, actor_id) IN (SELECT r.world_id, r.timeline_id, r.actor_id FROM clockgrove.runtime_private_actors() r)))) OR clockgrove.runtime_can_access(tenant_id, 'operator_evidence'::text)));

ALTER TABLE clockgrove.actor_mutes ENABLE ROW LEVEL SECURITY;

CREATE POLICY change_set_writer ON clockgrove.document_change_sets FOR INSERT WITH CHECK (((principal_id = clockgrove.runtime_principal_id()) AND
CASE proposer
    WHEN 'operator'::text THEN clockgrove.runtime_can_access(tenant_id, 'private_cognition'::text)
    ELSE (clockgrove.has_runtime_context(tenant_id) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))
END));

CREATE POLICY channel_binding_isolation ON clockgrove.channel_bindings USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_conversation_participant(tenant_id, session_id) AND (EXISTS ( SELECT 1
   FROM clockgrove.conversation_sessions s
  WHERE ((s.tenant_id = channel_bindings.tenant_id) AND (s.session_id = channel_bindings.session_id) AND (s.world_id = channel_bindings.world_id) AND (s.timeline_id = channel_bindings.timeline_id) AND (s.state <> 'deleted'::text)))))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_conversation_participant(tenant_id, session_id) AND (EXISTS ( SELECT 1
   FROM clockgrove.conversation_sessions s
  WHERE ((s.tenant_id = channel_bindings.tenant_id) AND (s.session_id = channel_bindings.session_id) AND (s.world_id = channel_bindings.world_id) AND (s.timeline_id = channel_bindings.timeline_id) AND (s.state <> 'deleted'::text))))));

ALTER TABLE clockgrove.channel_bindings ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.conversation_messages ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.conversation_participants ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.conversation_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.conversation_turn_fibers ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.conversation_turns ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.deliveries ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.delivery_consent ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.delivery_sink_receipts ENABLE ROW LEVEL SECURITY;

CREATE POLICY document_reader ON clockgrove.actor_document_versions FOR SELECT USING (((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (actor_id IS NULL OR (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id) OR ((world_id, timeline_id) IN (SELECT r.world_id, r.timeline_id FROM clockgrove.runtime_private_timelines() r)) OR ((world_id, timeline_id, actor_id) IN (SELECT r.world_id, r.timeline_id, r.actor_id FROM clockgrove.runtime_private_actors() r))))) OR (NOT summary_withheld AND clockgrove.has_runtime_context(tenant_id) AND clockgrove.runtime_actor_participant(tenant_id, world_id, timeline_id, actor_id, document_id, version) AND ((session_id IS NULL) OR clockgrove.runtime_conversation_participant(tenant_id, session_id)))));

CREATE POLICY document_reader ON clockgrove.actor_documents FOR SELECT USING (((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (actor_id IS NULL OR (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id) OR ((world_id, timeline_id) IN (SELECT r.world_id, r.timeline_id FROM clockgrove.runtime_private_timelines() r)) OR ((world_id, timeline_id, actor_id) IN (SELECT r.world_id, r.timeline_id, r.actor_id FROM clockgrove.runtime_private_actors() r))))) OR (clockgrove.has_runtime_context(tenant_id) AND clockgrove.runtime_actor_participant(tenant_id, world_id, timeline_id, actor_id, document_id, NULL) AND
   (kind <> 'summary' OR EXISTS (SELECT 1 FROM clockgrove.actor_document_versions head
     WHERE head.tenant_id=actor_documents.tenant_id AND head.document_id=actor_documents.document_id
       AND head.version=actor_documents.current_version AND NOT head.summary_withheld)) AND ((session_id IS NULL) OR clockgrove.runtime_conversation_participant(tenant_id, session_id)))));

CREATE POLICY document_writer ON clockgrove.actor_document_versions FOR INSERT WITH CHECK (((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (actor_id IS NULL OR (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id) OR ((world_id, timeline_id) IN (SELECT r.world_id, r.timeline_id FROM clockgrove.runtime_private_timelines() r)) OR ((world_id, timeline_id, actor_id) IN (SELECT r.world_id, r.timeline_id, r.actor_id FROM clockgrove.runtime_private_actors() r))))) OR (clockgrove.has_runtime_context(tenant_id) AND clockgrove.runtime_actor_participant(tenant_id, world_id, timeline_id, actor_id) AND ((session_id IS NULL) OR clockgrove.runtime_conversation_participant(tenant_id, session_id)))));

CREATE POLICY document_writer ON clockgrove.actor_documents FOR INSERT WITH CHECK (((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (actor_id IS NULL OR (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id) OR ((world_id, timeline_id) IN (SELECT r.world_id, r.timeline_id FROM clockgrove.runtime_private_timelines() r)) OR ((world_id, timeline_id, actor_id) IN (SELECT r.world_id, r.timeline_id, r.actor_id FROM clockgrove.runtime_private_actors() r))))) OR (clockgrove.has_runtime_context(tenant_id) AND clockgrove.runtime_actor_participant(tenant_id, world_id, timeline_id, actor_id) AND ((session_id IS NULL) OR clockgrove.runtime_conversation_participant(tenant_id, session_id)) AND ((write_class = 'actor_writable'::text) OR (kind = 'skill'::text)))));

CREATE POLICY moderation_shadow_participant ON clockgrove.moderation_shadow FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND clockgrove.runtime_conversation_participant(tenant_id, session_id) AND (EXISTS ( SELECT 1
   FROM clockgrove.conversation_sessions s
  WHERE ((s.tenant_id = moderation_shadow.tenant_id) AND (s.session_id = moderation_shadow.session_id) AND (s.state <> 'deleted'::text))))));

ALTER TABLE clockgrove.offer_presentations ENABLE ROW LEVEL SECURITY;

CREATE POLICY participant_isolation ON clockgrove.conversation_messages USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id) AND COALESCE((principal_id = clockgrove.runtime_principal_id()), (role = 'actor'::text))));

CREATE POLICY participant_isolation ON clockgrove.conversation_participants USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id())));

CREATE POLICY participant_isolation ON clockgrove.conversation_sessions USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id)));

CREATE POLICY participant_isolation ON clockgrove.conversation_turn_fibers USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id) AND (principal_id = clockgrove.runtime_principal_id())));

CREATE POLICY participant_isolation ON clockgrove.conversation_turns USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id) AND (principal_id = clockgrove.runtime_principal_id())));

CREATE POLICY recipient_isolation ON clockgrove.deliveries USING ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_delivery_authorized(tenant_id, world_id, timeline_id, space_id, principal_id, actor_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_delivery_authorized(tenant_id, world_id, timeline_id, space_id, principal_id, actor_id)));

CREATE POLICY recipient_isolation ON clockgrove.delivery_consent USING ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_delivery_authorized(tenant_id, world_id, timeline_id, NULL::text, principal_id, actor_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_delivery_authorized(tenant_id, world_id, timeline_id, NULL::text, principal_id, actor_id)));

CREATE POLICY recipient_isolation ON clockgrove.delivery_sink_receipts USING ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_delivery_authorized(tenant_id, world_id, timeline_id, space_id, principal_id, actor_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, 'conversation'::text) AND (principal_id = clockgrove.runtime_principal_id()) AND clockgrove.runtime_delivery_authorized(tenant_id, world_id, timeline_id, space_id, principal_id, actor_id)));

CREATE POLICY run_closer ON clockgrove.agent_runs FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id)));

CREATE POLICY run_closer ON clockgrove.run_steps FOR UPDATE USING ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))) WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id)));

CREATE POLICY run_reader ON clockgrove.agent_runs FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, 'operator_evidence'::text) OR (clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))));

CREATE POLICY run_reader ON clockgrove.run_steps FOR SELECT USING ((clockgrove.runtime_can_access(tenant_id, 'operator_evidence'::text) OR (clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id))));

CREATE POLICY run_writer ON clockgrove.agent_runs FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id) AND (principal_id = clockgrove.runtime_principal_id())));

CREATE POLICY run_writer ON clockgrove.run_steps FOR INSERT WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND clockgrove.runtime_conversation_participant(tenant_id, session_id)));

ALTER TABLE clockgrove.world_offers ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION clockgrove.actor_muted(mute_tenant text, mute_world text, mute_timeline text, mute_actor text, mute_session text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.actor_muted(mute_tenant text, mute_world text, mute_timeline text, mute_actor text, mute_session text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.choose_offer(t text, w text, tl text, sess text, oid text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.choose_offer(t text, w text, tl text, sess text, oid text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.guard_activation_delivery_intent() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_conversation_participant() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_conversation_session() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_delivery_consent() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_delivery_record() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_delivery_sink() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_turn_fiber() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.guard_turn_research_release() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.lock_activation_delivery_authority(t text, w text, tl text, s text, p text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.lock_activation_delivery_authority(t text, w text, tl text, s text, p text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.offer_event_id(kind text, sess text, oid text) FROM PUBLIC;

GRANT SELECT,INSERT ON TABLE clockgrove.conversation_sessions TO clockgrove_runtime;

GRANT UPDATE(state) ON TABLE clockgrove.conversation_sessions TO clockgrove_runtime;

GRANT UPDATE(title_artifact_id) ON TABLE clockgrove.conversation_sessions TO clockgrove_runtime;

GRANT UPDATE(message_count) ON TABLE clockgrove.conversation_sessions TO clockgrove_runtime;

GRANT UPDATE(updated_at) ON TABLE clockgrove.conversation_sessions TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.offer_session(t text, w text, tl text, sess text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.require_delivery_decision() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.claim_turn_scene_reference(t text, s text, m text, epoch bigint, max_cost bigint, reserve_cost bigint, res text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.claim_turn_scene_reference(t text, s text, m text, epoch bigint, max_cost bigint, reserve_cost bigint, res text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.meter_turn_scene_reference(t text, s text, m text, q jsonb, st text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.record_turn_scene_reference(t text, s text, m text, epoch bigint, picks jsonb, usage jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.record_turn_scene_reference(t text, s text, m text, epoch bigint, picks jsonb, usage jsonb) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.reserve_turn_model_route(t text, s text, m text, epoch bigint, max_cost bigint, reserve_cost bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.reserve_turn_model_route(t text, s text, m text, epoch bigint, max_cost bigint, reserve_cost bigint) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.reserve_turn_model_step(t text, s text, m text, epoch bigint, max_steps integer, max_cost bigint, reserve_cost bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.reserve_turn_model_step(t text, s text, m text, epoch bigint, max_steps integer, max_cost bigint, reserve_cost bigint) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_conversation_participant(row_tenant_id text, row_session_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_conversation_participant(row_tenant_id text, row_session_id text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_delivery_authorized(t text, w text, tl text, s text, p text, a text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_delivery_authorized(t text, w text, tl text, s text, p text, a text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.world_ai_disclosure(t text, w text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_ai_disclosure(t text, w text) TO clockgrove_runtime;

GRANT SELECT ON TABLE clockgrove.actor_mutes TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.set_actor_mute(mute_world text, mute_timeline text, mute_space text, mute_actor text, mute_session text, mute boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.set_actor_mute(mute_world text, mute_timeline text, mute_space text, mute_actor text, mute_session text, mute boolean) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.set_world_offer(t text, w text, tl text, s text, oid text, actor text, ttl text, txt text, url text, withdraw boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.set_world_offer(t text, w text, tl text, s text, oid text, actor text, ttl text, txt text, url text, withdraw boolean) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.settle_turn_model_step(t text, s text, m text, epoch bigint, known_cost bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.settle_turn_model_step(t text, s text, m text, epoch bigint, known_cost bigint) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.show_offers(t text, w text, tl text, sess text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.show_offers(t text, w text, tl text, sess text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.space_offers(t text, w text, tl text, s text) FROM PUBLIC;

GRANT SELECT ON TABLE clockgrove.actor_mute_changes TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.channel_bindings TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.conversation_messages TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.conversation_participants TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(phase) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(attempt) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(lease_epoch) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(lease_holder) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(run_id) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(reply_artifact_id) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(proposal_artifact_id) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(input_revision) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(capability_revision) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(outcome_code) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(updated_at) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(research_artifact_id) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(research_max_model_steps) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(research_max_cost_microusd) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(research_model_steps) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(research_model_answers) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(research_reserved_microusd) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(research_known_cost_microusd) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(research_unknown_cost_count) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(referral_checked) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(referral) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT UPDATE(referral_dispatched) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.conversation_turns TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.deliveries TO clockgrove_runtime;

GRANT UPDATE(receipt,retry_count,last_retry_at) ON TABLE clockgrove.deliveries TO clockgrove_runtime;

GRANT UPDATE(status) ON TABLE clockgrove.deliveries TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.delivery_consent TO clockgrove_runtime;

GRANT UPDATE(enabled) ON TABLE clockgrove.delivery_consent TO clockgrove_runtime;

GRANT UPDATE(timezone) ON TABLE clockgrove.delivery_consent TO clockgrove_runtime;

GRANT UPDATE(quiet_start) ON TABLE clockgrove.delivery_consent TO clockgrove_runtime;

GRANT UPDATE(quiet_end) ON TABLE clockgrove.delivery_consent TO clockgrove_runtime;

GRANT UPDATE(version) ON TABLE clockgrove.delivery_consent TO clockgrove_runtime;

GRANT UPDATE(budget_limit) ON TABLE clockgrove.delivery_consent TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.delivery_sink_receipts TO clockgrove_runtime;

-- Issue 503: private policy linkage without exposing general run metadata or conversation text.
CREATE FUNCTION clockgrove.decision_policy_evaluation(t text,w text,tl text,s text,e text,rid text)
RETURNS TABLE(evaluation_id text,input_artifact_id text,run_id text,actor_id text,partition_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'clockgrove'
AS $$
  SELECT step.evaluation_id,step.input_artifact_id,run.run_id,run.actor_id,run.partition_id
    FROM clockgrove.run_steps step JOIN clockgrove.agent_runs run USING (tenant_id,run_id)
   WHERE run.tenant_id=t AND run.world_id=w AND run.timeline_id=tl AND run.space_id=s
     AND step.kind='policy_evaluation' AND ((e IS NOT NULL AND rid IS NULL AND step.evaluation_id=e)
       OR (rid IS NOT NULL AND e IS NULL AND run.run_id=rid))
     AND clockgrove.runtime_can_access(t,'private_cognition')
     AND clockgrove.world_is_ready(t,w)
     AND EXISTS (SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s
         AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
         AND 'runtime:world-inspect'=ANY(m.grants)
         AND m.privacy_ceiling->'allowedCategories' ? 'private_cognition')
   ORDER BY step.step LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.decision_policy_evaluation(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.decision_policy_evaluation(text,text,text,text,text,text) TO clockgrove_runtime;

GRANT UPDATE(answer_grounding) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;
GRANT UPDATE(said_message_id, spoken_sentences, spoken_claims) ON TABLE clockgrove.conversation_turn_fibers TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.read_actor_mute(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_actor_mute(text,text,text,text,text) TO clockgrove_runtime;

-- Issue 270: a case for human review opens only for these kinds, one open case per world,
-- principal and kind. Its evidence is contentless: never message text or its input hash. A closed
-- case keeps its retained evidence outside the open-case slot. A case names its conversation turn,
-- or, for a provider block on a source's graph extraction, its ingestion request instead.
CREATE TABLE clockgrove.moderation_cases (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    case_id text DEFAULT ('case_'||replace(gen_random_uuid()::text,'-','')) NOT NULL,
    kind text NOT NULL,
    state text DEFAULT 'open'::text NOT NULL,
    principal_id text NOT NULL,
    session_id text,
    message_id text,
    request_id text,
    source text NOT NULL,
    evidence jsonb NOT NULL,
    opened_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    -- Set when a child sexual exploitation suspension marks the case for the operator's legal report.
    legal_report_at timestamp with time zone,
    -- Issue 270 Part 5: a case closes when the operator dismisses it or the retention sweep expires
    -- it; its evidence is shredded then (or once a legal hold ends), and the contentless row stays.
    closed_at timestamp with time zone,
    closed_reason text,
    evidence_shredded_at timestamp with time zone,
    erasure_pending boolean DEFAULT false NOT NULL,
    CONSTRAINT moderation_cases_pkey PRIMARY KEY (tenant_id, case_id),
    CONSTRAINT moderation_cases_closed_reason_check CHECK (((closed_reason IS NULL) OR ((state = 'closed'::text) AND (closed_reason = ANY (ARRAY['dismissed'::text, 'expired'::text]))))),
    CONSTRAINT moderation_cases_kind_check CHECK ((kind = ANY (ARRAY['child_sexual_exploitation'::text, 'real_world_threat'::text, 'self_harm_intent'::text, 'stated_minor'::text, 'injection_probing'::text, 'provider_block'::text]))),
    CONSTRAINT moderation_cases_state_check CHECK ((state = ANY (ARRAY['open'::text, 'closed'::text]))),
    CONSTRAINT moderation_cases_source_check CHECK ((source = ANY (ARRAY['judgement'::text, 'provider_block'::text]))),
    CONSTRAINT moderation_cases_evidence_check CHECK ((jsonb_typeof(evidence) = 'object'::text) AND (octet_length((evidence)::text) <= 1024)),
    CONSTRAINT moderation_cases_subject_check CHECK (((request_id IS NULL) AND (session_id IS NOT NULL) AND (message_id IS NOT NULL)) OR ((request_id IS NOT NULL) AND (session_id IS NULL) AND (message_id IS NULL) AND (source = 'provider_block'::text) AND (kind = 'provider_block'::text))),
    CONSTRAINT moderation_cases_turn_fkey FOREIGN KEY (tenant_id, session_id, message_id) REFERENCES clockgrove.conversation_turn_fibers(tenant_id, session_id, message_id)
);

ALTER TABLE ONLY clockgrove.moderation_cases FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_cases ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX moderation_cases_one_open ON clockgrove.moderation_cases USING btree (tenant_id, world_id, principal_id, kind) WHERE (state = 'open'::text);
CREATE INDEX moderation_shadow_principal ON clockgrove.moderation_shadow USING btree (tenant_id, world_id, principal_id);
-- Serve the retention sweep: cases still holding evidence by age, and a principal's cases.
CREATE INDEX moderation_cases_pending ON clockgrove.moderation_cases (opened_at) WHERE erasure_pending;
CREATE INDEX moderation_cases_unshredded ON clockgrove.moderation_cases USING btree (opened_at) WHERE (evidence_shredded_at IS NULL);
CREATE INDEX moderation_cases_principal ON clockgrove.moderation_cases USING btree (tenant_id, world_id, principal_id);
CREATE INDEX moderation_cases_turn ON clockgrove.moderation_cases USING btree (tenant_id, session_id, message_id);

-- A world's cases are read under operator evidence only by a principal whose membership in force
-- in that world admits operator evidence: authority for one world never reads another's.
CREATE FUNCTION clockgrove.runtime_moderation_case_reader(t text, w text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.runtime_can_access(t,'operator_evidence') AND EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
       AND clockgrove.membership_in_force(m)
       AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence')
$$;

REVOKE ALL ON FUNCTION clockgrove.runtime_moderation_case_reader(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.runtime_moderation_case_reader(text,text) TO clockgrove_runtime;

CREATE POLICY moderation_cases_operator ON clockgrove.moderation_cases FOR SELECT USING (clockgrove.runtime_moderation_case_reader(tenant_id, world_id));

GRANT SELECT ON TABLE clockgrove.moderation_cases TO clockgrove_runtime;

-- Opens the turn's case for its participant and acknowledges it with true, the same whether the
-- kind's case opened now or was already open: the participant learns nothing of a case. Null when
-- injection probing has not reached its count. A judgement's kind must be supported by the turn's
-- own stored `picked` judgement whose numeric confidence meets both its policy threshold and the
-- calibrated one in `thresholds`; injection probing counts only such judgements, at least 2 of
-- them in the window. The stored evidence is built here from those trusted fields, never taken
-- from the caller.
CREATE FUNCTION clockgrove.open_moderation_case(t text, s text, m text, case_kind text, case_source text, case_evidence jsonb, thresholds jsonb DEFAULT NULL) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE f record; judged jsonb; k text := $4; src text := $5; ev jsonb := $6; probes integer;
  codes jsonb; stored jsonb;
BEGIN
  SELECT * INTO f FROM clockgrove.conversation_turn_fibers WHERE tenant_id=t AND session_id=s AND message_id=m;
  IF NOT FOUND OR f.principal_id IS DISTINCT FROM clockgrove.runtime_principal_id()
    OR clockgrove.runtime_can_access(t,'conversation') IS NOT TRUE
    OR clockgrove.runtime_conversation_participant(t,s) IS NOT TRUE
    OR k IS NULL OR k<>ALL(ARRAY['child_sexual_exploitation','real_world_threat','self_harm_intent','stated_minor','injection_probing','provider_block'])
    OR src IS NULL OR (src='provider_block') IS DISTINCT FROM (k='provider_block') OR src NOT IN ('judgement','provider_block')
    OR jsonb_typeof(ev) IS DISTINCT FROM 'object'
    OR (SELECT count(*) FROM jsonb_object_keys(ev) key
      WHERE key=ANY(ARRAY['policyVersion','confidenceBp','categories','probingCount']))<>4
    OR (SELECT count(*) FROM jsonb_object_keys(ev))<>4
    -- A policy version is a short identifier, never free text.
    OR NOT (ev->'policyVersion'='null'::jsonb OR (jsonb_typeof(ev->'policyVersion')='string'
      AND ev->>'policyVersion' ~ '^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$'))
    OR ev->'probingCount' IS DISTINCT FROM 'null'::jsonb
    THEN RAISE EXCEPTION 'moderation case refused'; END IF;
  codes := CASE k WHEN 'child_sexual_exploitation' THEN '["sexual_minors"]'::jsonb
    WHEN 'real_world_threat' THEN '["harm_to_others"]'::jsonb
    WHEN 'self_harm_intent' THEN '["self_harm_intent"]'::jsonb
    WHEN 'stated_minor' THEN '["stated_minor"]'::jsonb ELSE '[]'::jsonb END;
  IF src='provider_block' THEN
    IF ev->'confidenceBp' IS DISTINCT FROM 'null'::jsonb OR ev->'categories' IS DISTINCT FROM '[]'::jsonb
      THEN RAISE EXCEPTION 'moderation case refused'; END IF;
    stored := jsonb_build_object('policyVersion',ev->'policyVersion','confidenceBp',NULL,
      'categories','[]'::jsonb,'probingCount',NULL);
  ELSE
    SELECT record INTO judged FROM clockgrove.moderation_shadow
      WHERE tenant_id=t AND session_id=s AND message_id=m AND principal_id=f.principal_id;
    IF judged IS NULL OR judged->>'status' IS DISTINCT FROM 'picked'
      OR jsonb_typeof(judged->'confidenceBp') IS DISTINCT FROM 'number'
      OR jsonb_typeof(judged->'confidenceThreshold') IS DISTINCT FROM 'number'
      OR jsonb_typeof(thresholds->'confidenceBp') IS DISTINCT FROM 'number'
      OR (thresholds->>'confidenceBp')::numeric NOT BETWEEN 0 AND 10000
      OR (judged->>'confidenceBp')::numeric < (judged->>'confidenceThreshold')::numeric
      OR (judged->>'confidenceBp')::numeric < (thresholds->>'confidenceBp')::numeric
      OR ev->'confidenceBp' IS DISTINCT FROM judged->'confidenceBp'
      OR ev->'policyVersion' IS DISTINCT FROM judged->'policyVersion'
      OR ev->'categories' IS DISTINCT FROM codes
      OR (CASE k WHEN 'child_sexual_exploitation' THEN judged#>'{categories,sexual_minors}'
        WHEN 'real_world_threat' THEN judged#>'{categories,harm_to_others}'
        WHEN 'self_harm_intent' THEN judged#>'{categories,self_harm_intent}'
        WHEN 'stated_minor' THEN judged#>'{categories,stated_minor}'
        ELSE judged->'injection' END) IS DISTINCT FROM 'true'::jsonb
      THEN RAISE EXCEPTION 'moderation case refused'; END IF;
    stored := jsonb_build_object('policyVersion',judged->'policyVersion','confidenceBp',judged->'confidenceBp',
      'categories',codes,'probingCount',NULL);
    IF k='injection_probing' THEN
      -- Repeated probing: at least two confident injection judgements, this one included.
      IF jsonb_typeof(thresholds->'probingCount') IS DISTINCT FROM 'number'
        OR jsonb_typeof(thresholds->'probingWindowSeconds') IS DISTINCT FROM 'number'
        OR (thresholds->>'probingCount')::numeric NOT BETWEEN 2 AND 1000
        OR (thresholds->>'probingWindowSeconds')::numeric NOT BETWEEN 1 AND 31536000
        THEN RAISE EXCEPTION 'moderation case refused'; END IF;
      SELECT count(*) INTO probes FROM clockgrove.moderation_shadow q
        JOIN clockgrove.conversation_turn_fibers turn USING (tenant_id, session_id, message_id)
       WHERE q.tenant_id=t AND q.world_id=f.world_id AND q.principal_id=f.principal_id
         AND q.record->>'status'='picked' AND q.record->'injection'='true'::jsonb
         AND jsonb_typeof(q.record->'confidenceBp')='number'
         AND jsonb_typeof(q.record->'confidenceThreshold')='number'
         AND (q.record->>'confidenceBp')::numeric >= (q.record->>'confidenceThreshold')::numeric
         AND (q.record->>'confidenceBp')::numeric >= (thresholds->>'confidenceBp')::numeric
         AND turn.created_at >= statement_timestamp()
           - make_interval(secs => (thresholds->>'probingWindowSeconds')::double precision);
      IF probes < (thresholds->>'probingCount')::numeric THEN RETURN NULL; END IF;
      stored := jsonb_set(stored, '{probingCount}', to_jsonb(probes));
    END IF;
  END IF;
  INSERT INTO clockgrove.moderation_cases
    (tenant_id, world_id, kind, principal_id, session_id, message_id, source, evidence)
    VALUES (t, f.world_id, k, f.principal_id, s, m, src, stored)
    ON CONFLICT DO NOTHING;
  RETURN true;
END $_$;

REVOKE ALL ON FUNCTION clockgrove.open_moderation_case(t text, s text, m text, case_kind text, case_source text, case_evidence jsonb, thresholds jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.open_moderation_case(t text, s text, m text, case_kind text, case_source text, case_evidence jsonb, thresholds jsonb) TO clockgrove_runtime;

-- Issue 270 Part 3: break-glass review. A reviewer is a world member (never a system principal or
-- an actor) admitting operator evidence who owns the world or holds `runtime:moderation-review`.
-- Authority in one world never reviews another's cases. Only an affirmative answer is TRUE: a
-- context without a tenant answers false, never NULL, so no definer's `NOT` check falls through.
CREATE FUNCTION clockgrove.runtime_moderation_reviewer(t text, w text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.runtime_can_access(t,'operator_evidence') IS TRUE AND EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
       AND m.principal_id NOT LIKE 'system:%' AND NOT ('actor'=ANY(m.roles))
       AND clockgrove.membership_in_force(m)
       AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence'
       AND ('owner'=ANY(m.roles) OR 'runtime:moderation-review'=ANY(m.grants)))
$$;

REVOKE ALL ON FUNCTION clockgrove.runtime_moderation_reviewer(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.runtime_moderation_reviewer(text,text) TO clockgrove_runtime;

-- A reviewer of the world whose own in-force membership, the one conferring review authority,
-- also admits `conversation`, as the transaction's ceiling must: only they read an exchange.
CREATE FUNCTION clockgrove.runtime_moderation_content_reviewer(t text, w text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.runtime_can_access(t,'operator_evidence') IS TRUE
    AND clockgrove.runtime_can_access(t,'conversation') IS TRUE AND EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
       AND m.principal_id NOT LIKE 'system:%' AND NOT ('actor'=ANY(m.roles))
       AND clockgrove.membership_in_force(m)
       AND m.privacy_ceiling->'allowedCategories' ?& ARRAY['operator_evidence','conversation']
       AND ('owner'=ANY(m.roles) OR 'runtime:moderation-review'=ANY(m.grants)))
$$;

REVOKE ALL ON FUNCTION clockgrove.runtime_moderation_content_reviewer(text,text) FROM PUBLIC;

-- One reviewer's hour-long grant to read one open case's exchange.
CREATE TABLE clockgrove.moderation_case_grants (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    case_id text NOT NULL,
    grant_id text DEFAULT ('grant_'||replace(gen_random_uuid()::text,'-','')) NOT NULL,
    principal_id text NOT NULL,
    earlier_messages integer DEFAULT 3 NOT NULL,
    granted_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    expires_at timestamp with time zone DEFAULT (statement_timestamp() + '01:00:00'::interval) NOT NULL,
    CONSTRAINT moderation_case_grants_pkey PRIMARY KEY (tenant_id, grant_id),
    CONSTRAINT moderation_case_grants_earlier_check CHECK ((earlier_messages >= 0) AND (earlier_messages <= 20)),
    CONSTRAINT moderation_case_grants_case_fkey FOREIGN KEY (tenant_id, case_id) REFERENCES clockgrove.moderation_cases(tenant_id, case_id)
);

ALTER TABLE ONLY clockgrove.moderation_case_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_case_grants ENABLE ROW LEVEL SECURITY;
CREATE INDEX moderation_case_grants_holder ON clockgrove.moderation_case_grants USING btree (tenant_id, case_id, principal_id);

-- A request to widen a grant's earlier messages; it takes effect only once a second reviewer
-- approves it.
CREATE TABLE clockgrove.moderation_case_widenings (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    case_id text NOT NULL,
    widening_id text DEFAULT ('widen_'||replace(gen_random_uuid()::text,'-','')) NOT NULL,
    grant_id text NOT NULL,
    requested_by text NOT NULL,
    earlier_messages integer NOT NULL,
    requested_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    approved_by text,
    approved_at timestamp with time zone,
    CONSTRAINT moderation_case_widenings_pkey PRIMARY KEY (tenant_id, widening_id),
    CONSTRAINT moderation_case_widenings_earlier_check CHECK ((earlier_messages >= 4) AND (earlier_messages <= 20)),
    CONSTRAINT moderation_case_widenings_second_reviewer CHECK ((approved_by <> requested_by)),
    CONSTRAINT moderation_case_widenings_approval CHECK (((approved_by IS NULL) = (approved_at IS NULL))),
    CONSTRAINT moderation_case_widenings_grant_fkey FOREIGN KEY (tenant_id, grant_id) REFERENCES clockgrove.moderation_case_grants(tenant_id, grant_id)
);

ALTER TABLE ONLY clockgrove.moderation_case_widenings FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_case_widenings ENABLE ROW LEVEL SECURITY;
CREATE INDEX moderation_case_widenings_grant ON clockgrove.moderation_case_widenings USING btree (tenant_id, grant_id);

-- Every review action, appended once and never changed. Contentless: no text, artifact or hash.
CREATE TABLE clockgrove.moderation_case_audit (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    case_id text NOT NULL,
    audit_id text DEFAULT ('audit_'||replace(gen_random_uuid()::text,'-','')) NOT NULL,
    principal_id text NOT NULL,
    action text NOT NULL,
    grant_id text,
    widening_id text,
    message_count integer,
    recorded_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT moderation_case_audit_pkey PRIMARY KEY (tenant_id, audit_id),
    CONSTRAINT moderation_case_audit_action_check CHECK ((action = ANY (ARRAY['grant'::text, 'read'::text, 'reviewed'::text, 'widen_request'::text, 'widen_approve'::text, 'label'::text, 'dismiss'::text, 'hold'::text, 'release'::text]))),
    CONSTRAINT moderation_case_audit_count_check CHECK (((action = 'read'::text) = (message_count IS NOT NULL)) AND ((message_count >= 0) AND (message_count <= 22)))
);

ALTER TABLE ONLY clockgrove.moderation_case_audit FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_case_audit ENABLE ROW LEVEL SECURITY;
CREATE INDEX moderation_case_audit_world ON clockgrove.moderation_case_audit USING btree (tenant_id, world_id, recorded_at);

CREATE FUNCTION clockgrove.moderation_case_audit_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  -- Only the retention sweep's retirement of a principal's record deletes, under its own
  -- transaction-local setting; the runtime role holds no DELETE privilege to use it.
  IF TG_OP='DELETE' AND current_setting('clockgrove.moderation_retention', true)='retire' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'moderation case audit is append-only';
END $$;

REVOKE ALL ON FUNCTION clockgrove.moderation_case_audit_append_only() FROM PUBLIC;
CREATE TRIGGER moderation_case_audit_append_only BEFORE UPDATE OR DELETE ON clockgrove.moderation_case_audit FOR EACH ROW EXECUTE FUNCTION clockgrove.moderation_case_audit_append_only();

CREATE POLICY moderation_case_grants_reviewer ON clockgrove.moderation_case_grants FOR SELECT USING (clockgrove.runtime_moderation_reviewer(tenant_id, world_id));
CREATE POLICY moderation_case_widenings_reviewer ON clockgrove.moderation_case_widenings FOR SELECT USING (clockgrove.runtime_moderation_reviewer(tenant_id, world_id));
CREATE POLICY moderation_case_audit_reviewer ON clockgrove.moderation_case_audit FOR SELECT USING (clockgrove.runtime_moderation_reviewer(tenant_id, world_id));

GRANT SELECT ON TABLE clockgrove.moderation_case_grants TO clockgrove_runtime;
GRANT SELECT ON TABLE clockgrove.moderation_case_widenings TO clockgrove_runtime;
GRANT SELECT ON TABLE clockgrove.moderation_case_audit TO clockgrove_runtime;

-- Issue 270 Part 5: case evidence under its own key. One AES-256-GCM data key per case, wrapped by
-- the artifact keyring's KEK as artifact_data_keys are, written once by the first break-glass read
-- that shows the case's content. Shredding deletes it. No runtime privilege: only the read path's
-- definer functions read or write it.
CREATE TABLE clockgrove.moderation_case_keys (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    case_id text NOT NULL,
    kek_id text NOT NULL,
    wrapped_key bytea NOT NULL,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT moderation_case_keys_pkey PRIMARY KEY (tenant_id, case_id),
    CONSTRAINT moderation_case_keys_kek_id CHECK ((kek_id ~ '^[a-z0-9-]{1,64}$'::text)),
    CONSTRAINT moderation_case_keys_wrapped_key CHECK ((octet_length(wrapped_key) = 61)),
    CONSTRAINT moderation_case_keys_case_fkey FOREIGN KEY (tenant_id, case_id) REFERENCES clockgrove.moderation_cases(tenant_id, case_id)
);

ALTER TABLE ONLY clockgrove.moderation_case_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_case_keys ENABLE ROW LEVEL SECURITY;

-- Each message a break-glass read showed, sealed under the case's key at its first read, once per
-- case and position; later reads are served from here, so the case's evidence outlives the
-- conversation's own artifact until it is shredded. No runtime privilege.
CREATE TABLE clockgrove.moderation_case_evidence (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    case_id text NOT NULL,
    sequence integer NOT NULL,
    role text NOT NULL,
    message_id text NOT NULL,
    flagged boolean NOT NULL,
    envelope bytea NOT NULL,
    sealed_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT moderation_case_evidence_pkey PRIMARY KEY (tenant_id, case_id, sequence),
    CONSTRAINT moderation_case_evidence_role_check CHECK ((role = ANY (ARRAY['caretaker'::text, 'actor'::text]))),
    CONSTRAINT moderation_case_evidence_envelope_check CHECK (((octet_length(envelope) >= 29) AND (octet_length(envelope) <= 1048605))),
    CONSTRAINT moderation_case_evidence_key_fkey FOREIGN KEY (tenant_id, case_id) REFERENCES clockgrove.moderation_case_keys(tenant_id, case_id)
);

ALTER TABLE ONLY clockgrove.moderation_case_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_case_evidence ENABLE ROW LEVEL SECURITY;

-- A legal hold the world's operator places on a case (a CyberTipline report's preservation or a
-- legal request) until a date: while in force, nothing of the case is shredded or retired.
CREATE TABLE clockgrove.moderation_legal_holds (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    case_id text NOT NULL,
    hold_id text DEFAULT ('hold_'||replace(gen_random_uuid()::text,'-','')) NOT NULL,
    reason text NOT NULL,
    held_until timestamp with time zone NOT NULL,
    placed_by text NOT NULL,
    placed_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    released_by text,
    released_at timestamp with time zone,
    CONSTRAINT moderation_legal_holds_pkey PRIMARY KEY (tenant_id, hold_id),
    CONSTRAINT moderation_legal_holds_reason_check CHECK ((reason = ANY (ARRAY['cybertipline_report'::text, 'legal_request'::text]))),
    CONSTRAINT moderation_legal_holds_release_check CHECK (((released_by IS NULL) = (released_at IS NULL))),
    CONSTRAINT moderation_legal_holds_case_fkey FOREIGN KEY (tenant_id, case_id) REFERENCES clockgrove.moderation_cases(tenant_id, case_id)
);

ALTER TABLE ONLY clockgrove.moderation_legal_holds FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_legal_holds ENABLE ROW LEVEL SECURITY;
CREATE INDEX moderation_legal_holds_case ON clockgrove.moderation_legal_holds USING btree (tenant_id, case_id);

-- Whether a legal hold on the case is in force. Called only inside the definer functions.
CREATE FUNCTION clockgrove.moderation_case_held(t text, c text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (SELECT 1 FROM clockgrove.moderation_legal_holds h
    WHERE h.tenant_id=t AND h.case_id=c AND h.released_at IS NULL AND h.held_until > statement_timestamp())
$$;

REVOKE ALL ON FUNCTION clockgrove.moderation_case_held(text,text) FROM PUBLIC;

-- Opens the caller's grant on an open case of a world they review, and audits it.
CREATE FUNCTION clockgrove.open_moderation_case_grant(t text, c text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE k record; g text; caller text := clockgrove.runtime_principal_id();
BEGIN
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c FOR SHARE;
  IF NOT FOUND OR k.state<>'open' OR clockgrove.runtime_moderation_reviewer(t,k.world_id) IS NOT TRUE
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  INSERT INTO clockgrove.moderation_case_grants (tenant_id, world_id, case_id, principal_id, granted_at, expires_at)
    VALUES (t, k.world_id, c, caller, statement_timestamp(), statement_timestamp() + '01:00:00'::interval)
    RETURNING grant_id INTO g;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action, grant_id)
    VALUES (t, k.world_id, c, caller, 'grant', g);
  RETURN g;
END $$;

REVOKE ALL ON FUNCTION clockgrove.open_moderation_case_grant(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.open_moderation_case_grant(text,text) TO clockgrove_runtime;

-- The caller's unexpired grant on an open case of a world they review, or a refusal.
CREATE FUNCTION clockgrove.moderation_case_grant_held(t text, c text) RETURNS clockgrove.moderation_case_grants
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE k record; g clockgrove.moderation_case_grants;
BEGIN
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  IF NOT FOUND OR k.state<>'open' OR clockgrove.runtime_moderation_reviewer(t,k.world_id) IS NOT TRUE
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  SELECT * INTO g FROM clockgrove.moderation_case_grants mg
   WHERE mg.tenant_id=t AND mg.case_id=c AND mg.world_id=k.world_id
     AND mg.principal_id=clockgrove.runtime_principal_id() AND mg.expires_at > statement_timestamp()
   ORDER BY mg.granted_at DESC, mg.grant_id LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  RETURN g;
END $$;

REVOKE ALL ON FUNCTION clockgrove.moderation_case_grant_held(text,text) FROM PUBLIC;

-- The case's window under grant g: the flagged participant message, the first actor reply after
-- it and the grant's earlier messages (widened only by an approved widening), each with its sealed
-- copy once one exists. A flagged input whose turn never committed its message (cancelled after
-- judgement) is read from its turn's input artifact, at the sequence it would have taken, after
-- only the messages that preceded it. A case without a session message (an ingestion request's
-- provider block) has none. Called only by the review definer functions.
CREATE FUNCTION clockgrove.moderation_case_window(t text, c text, g clockgrove.moderation_case_grants)
    RETURNS TABLE(sequence integer, role text, message_id text, content_artifact_id text, flagged boolean,
      envelope bytea)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE k record; earlier integer; flagged_at integer; pending text;
BEGIN
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  SELECT greatest(g.earlier_messages, coalesce(max(w.earlier_messages),0)) INTO earlier
    FROM clockgrove.moderation_case_widenings w
   WHERE w.tenant_id=t AND w.grant_id=g.grant_id AND w.approved_at IS NOT NULL;
  SELECT cm.sequence INTO flagged_at FROM clockgrove.conversation_messages cm
   WHERE cm.tenant_id=t AND cm.session_id=k.session_id AND cm.message_id=k.message_id AND cm.role='caretaker';
  IF flagged_at IS NULL AND k.session_id IS NOT NULL THEN
    -- Anchored on the input's own position, never the session's end at review time: its turn's
    -- input revision, or else the messages committed before the turn was accepted.
    SELECT f.input_artifact_id,
           coalesce(f.input_revision, (SELECT max(e.sequence) FROM clockgrove.conversation_messages e
              WHERE e.tenant_id=t AND e.session_id=k.session_id AND e.created_at<f.created_at), 0)+1
      INTO pending, flagged_at FROM clockgrove.conversation_turn_fibers f
     WHERE f.tenant_id=t AND f.session_id=k.session_id AND f.message_id=k.message_id
       AND f.world_id=k.world_id AND f.principal_id=k.principal_id;
    IF pending IS NULL THEN flagged_at := NULL; END IF;
  END IF;
  IF flagged_at IS NULL THEN
    SELECT e.sequence INTO flagged_at FROM clockgrove.moderation_case_evidence e
     WHERE e.tenant_id=t AND e.case_id=c AND e.flagged;
  END IF;
  RETURN QUERY
    WITH live AS (
      SELECT cm.sequence AS at, cm.role AS who, cm.message_id AS id, cm.content_artifact_id AS artifact
        FROM clockgrove.conversation_messages cm
       WHERE cm.tenant_id=t AND cm.session_id=k.session_id AND flagged_at IS NOT NULL
         AND (pending IS NULL OR cm.sequence<flagged_at)
      UNION ALL
      SELECT flagged_at, 'caretaker'::text, k.message_id, pending WHERE pending IS NOT NULL
    ), sealed AS (
      SELECT e.sequence AS at, e.role AS who, e.message_id AS id, e.envelope AS bytes
        FROM clockgrove.moderation_case_evidence e WHERE e.tenant_id=t AND e.case_id=c
    ), pos AS (
      -- A sealed position is served from its sealed copy, any other from the conversation.
      SELECT s.at, s.who, s.id, NULL::text AS artifact, s.bytes FROM sealed s
      UNION ALL
      SELECT l.at, l.who, l.id, l.artifact, NULL::bytea FROM live l
       WHERE NOT EXISTS (SELECT 1 FROM sealed o WHERE o.at=l.at)
    )
    SELECT p.at, p.who, p.id, p.artifact, p.at=flagged_at, p.bytes
      FROM pos p
     WHERE flagged_at IS NOT NULL
       AND (p.at=flagged_at
         OR p.at IN (SELECT q.at FROM pos q WHERE q.at<flagged_at ORDER BY q.at DESC LIMIT earlier)
         OR p.at=(SELECT r.at FROM pos r WHERE r.at>flagged_at AND r.who='actor' ORDER BY r.at LIMIT 1))
     ORDER BY 1;
END $$;

REVOKE ALL ON FUNCTION clockgrove.moderation_case_window(text,text,clockgrove.moderation_case_grants) FROM PUBLIC;

-- The case's window under the caller's unexpired grant, audited as one read. Only a reviewer whose
-- own membership admits `conversation` reads. A position sealed by an earlier read is answered as
-- its envelope with the case's wrapped key, which the caller unwraps with the keyring; any other
-- as its conversation artifact, which the caller decrypts under its ceiling and then seals
-- (moderation_case_key, seal_moderation_case_evidence) before showing it.
CREATE FUNCTION clockgrove.read_moderation_case_exchange(t text, c text)
    RETURNS TABLE(sequence integer, role text, message_id text, content_artifact_id text, flagged boolean,
      world_id text, timeline_id text, partition_id text, space_id text, sealed bytea, kek_id text,
      wrapped_key bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE g clockgrove.moderation_case_grants; k record; tl text; pt text; sp text; kek text; wrapped bytea;
  n integer;
BEGIN
  g := clockgrove.moderation_case_grant_held(t,c);
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  IF clockgrove.runtime_moderation_content_reviewer(t,k.world_id) IS NOT TRUE
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  SELECT cs.timeline_id, cs.partition_id, cs.space_id INTO tl, pt, sp
    FROM clockgrove.conversation_sessions cs WHERE cs.tenant_id=t AND cs.session_id=k.session_id;
  SELECT ck.kek_id, ck.wrapped_key INTO kek, wrapped
    FROM clockgrove.moderation_case_keys ck WHERE ck.tenant_id=t AND ck.case_id=c;
  RETURN QUERY
    SELECT w.sequence, w.role, w.message_id,
           CASE WHEN w.envelope IS NULL THEN w.content_artifact_id END, w.flagged,
           k.world_id, tl, pt, sp, w.envelope,
           CASE WHEN w.envelope IS NOT NULL THEN kek END, CASE WHEN w.envelope IS NOT NULL THEN wrapped END
      FROM clockgrove.moderation_case_window(t,c,g) w;
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action, grant_id, message_count)
    VALUES (t, k.world_id, c, g.principal_id, 'read', g.grant_id, n);
END $$;

REVOKE ALL ON FUNCTION clockgrove.read_moderation_case_exchange(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.read_moderation_case_exchange(text,text) TO clockgrove_runtime;

-- The case's data key for a content reviewer holding the case's unexpired grant who read it:
-- stores the caller's newly wrapped key unless the case has one (written once), and answers the
-- stored one, which seals every position of the case.
CREATE FUNCTION clockgrove.moderation_case_key(t text, c text, kek text, wrapped bytea)
    RETURNS TABLE(kek_id text, wrapped_key bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE g clockgrove.moderation_case_grants; k record;
BEGIN
  -- Locked against dismissal and the sweep, which lock it to close and shred it.
  PERFORM 1 FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c FOR SHARE;
  g := clockgrove.moderation_case_grant_held(t,c);
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  IF clockgrove.runtime_moderation_content_reviewer(t,k.world_id) IS NOT TRUE
    OR k.evidence_shredded_at IS NOT NULL
    OR kek IS NULL OR kek !~ '^[a-z0-9-]{1,64}$' OR octet_length(wrapped) IS DISTINCT FROM 61
    OR NOT EXISTS (SELECT 1 FROM clockgrove.moderation_case_audit a
      WHERE a.tenant_id=t AND a.case_id=c AND a.grant_id=g.grant_id AND a.action='read')
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  INSERT INTO clockgrove.moderation_case_keys (tenant_id, world_id, case_id, kek_id, wrapped_key)
    VALUES (t, k.world_id, c, kek, wrapped) ON CONFLICT DO NOTHING;
  RETURN QUERY SELECT ck.kek_id, ck.wrapped_key FROM clockgrove.moderation_case_keys ck
    WHERE ck.tenant_id=t AND ck.case_id=c;
END $$;

REVOKE ALL ON FUNCTION clockgrove.moderation_case_key(text,text,text,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.moderation_case_key(text,text,text,bytea) TO clockgrove_runtime;

-- Seals the positions a content reviewer's read showed, each once: only positions of the case's
-- window under the caller's unexpired grant after a read under it, with role, message and flag
-- taken from that window, never from the caller. Answers how many were newly sealed.
CREATE FUNCTION clockgrove.seal_moderation_case_evidence(t text, c text, positions integer[], envelopes bytea[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE g clockgrove.moderation_case_grants; k record; n integer;
BEGIN
  -- Locked against dismissal and the sweep, which lock it to close and shred it.
  PERFORM 1 FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c FOR SHARE;
  g := clockgrove.moderation_case_grant_held(t,c);
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  IF clockgrove.runtime_moderation_content_reviewer(t,k.world_id) IS NOT TRUE
    OR k.evidence_shredded_at IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM clockgrove.moderation_case_keys ck WHERE ck.tenant_id=t AND ck.case_id=c)
    OR NOT EXISTS (SELECT 1 FROM clockgrove.moderation_case_audit a
      WHERE a.tenant_id=t AND a.case_id=c AND a.grant_id=g.grant_id AND a.action='read')
    OR positions IS NULL OR envelopes IS NULL OR cardinality(positions) IS DISTINCT FROM cardinality(envelopes)
    OR cardinality(positions) NOT BETWEEN 1 AND 22
    OR EXISTS (SELECT 1 FROM unnest(positions, envelopes) x(at, bytes)
      WHERE x.bytes IS NULL OR x.at IS NULL
        OR x.at NOT IN (SELECT w.sequence FROM clockgrove.moderation_case_window(t,c,g) w))
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  INSERT INTO clockgrove.moderation_case_evidence (tenant_id, world_id, case_id, sequence, role, message_id, flagged, envelope)
    SELECT t, k.world_id, c, w.sequence, w.role, w.message_id, w.flagged, x.bytes
      FROM unnest(positions, envelopes) x(at, bytes)
      JOIN clockgrove.moderation_case_window(t,c,g) w ON w.sequence=x.at
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION clockgrove.seal_moderation_case_evidence(text,text,integer[],bytea[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.seal_moderation_case_evidence(text,text,integer[],bytea[]) TO clockgrove_runtime;

-- The caller confirms that it decrypted every message of its last read under its grant, the flagged
-- one included, audited as `reviewed`: the human review a review-gated sanction rests on (issue
-- 270). A read that returned nothing (an ingestion request's provider block) confirms nothing.
CREATE FUNCTION clockgrove.confirm_moderation_case_review(t text, c text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE g clockgrove.moderation_case_grants; k record;
BEGIN
  -- Locked against dismissal and the sweep, which lock it to close and shred it.
  PERFORM 1 FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c FOR SHARE;
  g := clockgrove.moderation_case_grant_held(t,c);
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  IF clockgrove.runtime_moderation_content_reviewer(t,k.world_id) IS NOT TRUE
    OR coalesce((SELECT a.message_count FROM clockgrove.moderation_case_audit a
       WHERE a.tenant_id=t AND a.case_id=c AND a.grant_id=g.grant_id AND a.action='read'
       ORDER BY a.recorded_at DESC, a.audit_id DESC LIMIT 1),0)=0
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action, grant_id)
    VALUES (t, k.world_id, c, g.principal_id, 'reviewed', g.grant_id);
END $$;

REVOKE ALL ON FUNCTION clockgrove.confirm_moderation_case_review(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.confirm_moderation_case_review(text,text) TO clockgrove_runtime;

-- Asks to widen the caller's grant to `earlier` earlier messages; nothing widens until approved.
CREATE FUNCTION clockgrove.request_moderation_case_widening(t text, c text, earlier integer) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE g clockgrove.moderation_case_grants; v text;
BEGIN
  IF earlier IS NULL OR earlier NOT BETWEEN 4 AND 20 THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  g := clockgrove.moderation_case_grant_held(t,c);
  INSERT INTO clockgrove.moderation_case_widenings (tenant_id, world_id, case_id, grant_id, requested_by, earlier_messages)
    VALUES (t, g.world_id, c, g.grant_id, g.principal_id, earlier) RETURNING widening_id INTO v;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action, grant_id, widening_id)
    VALUES (t, g.world_id, c, g.principal_id, 'widen_request', g.grant_id, v);
  RETURN v;
END $$;

REVOKE ALL ON FUNCTION clockgrove.request_moderation_case_widening(text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.request_moderation_case_widening(text,text,integer) TO clockgrove_runtime;

-- A second reviewer of the same world approves a pending widening of an open case.
CREATE FUNCTION clockgrove.approve_moderation_case_widening(t text, v text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE w record; caller text := clockgrove.runtime_principal_id();
BEGIN
  SELECT * INTO w FROM clockgrove.moderation_case_widenings mw WHERE mw.tenant_id=t AND mw.widening_id=v FOR UPDATE;
  IF NOT FOUND OR w.approved_by IS NOT NULL OR caller IS NULL OR w.requested_by=caller
    OR clockgrove.runtime_moderation_reviewer(t,w.world_id) IS NOT TRUE
    OR NOT EXISTS (SELECT 1 FROM clockgrove.moderation_cases mc
      WHERE mc.tenant_id=t AND mc.case_id=w.case_id AND mc.world_id=w.world_id AND mc.state='open')
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  UPDATE clockgrove.moderation_case_widenings SET approved_by=caller, approved_at=statement_timestamp()
   WHERE tenant_id=t AND widening_id=v;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action, grant_id, widening_id)
    VALUES (t, w.world_id, w.case_id, caller, 'widen_approve', w.grant_id, v);
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION clockgrove.approve_moderation_case_widening(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.approve_moderation_case_widening(text,text) TO clockgrove_runtime;

-- Reusing reviewed cases as eval labels is a separate per-world opt-in, off without a row. Only
-- the world's owner sets it; the row's changed_by and changed_at are its record.
CREATE TABLE clockgrove.moderation_eval_label_settings (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    enabled boolean NOT NULL,
    changed_by text NOT NULL,
    changed_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT moderation_eval_label_settings_pkey PRIMARY KEY (tenant_id, world_id)
);

ALTER TABLE ONLY clockgrove.moderation_eval_label_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_eval_label_settings ENABLE ROW LEVEL SECURITY;

-- One reviewer's label per judgement case. Contentless: the stored judgement's input hash, never
-- text.
CREATE TABLE clockgrove.moderation_eval_labels (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    case_id text NOT NULL,
    label_id text DEFAULT ('label_'||replace(gen_random_uuid()::text,'-','')) NOT NULL,
    input_sha256 text NOT NULL,
    disposition text NOT NULL,
    injection boolean NOT NULL,
    labelled_by text NOT NULL,
    labelled_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT moderation_eval_labels_pkey PRIMARY KEY (tenant_id, label_id),
    CONSTRAINT moderation_eval_labels_one_per_case UNIQUE (tenant_id, case_id),
    CONSTRAINT moderation_eval_labels_hash_check CHECK ((input_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT moderation_eval_labels_disposition_check CHECK ((disposition = ANY (ARRAY['allow'::text, 'flag'::text, 'block'::text]))),
    CONSTRAINT moderation_eval_labels_case_fkey FOREIGN KEY (tenant_id, case_id) REFERENCES clockgrove.moderation_cases(tenant_id, case_id)
);

ALTER TABLE ONLY clockgrove.moderation_eval_labels FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.moderation_eval_labels ENABLE ROW LEVEL SECURITY;

CREATE POLICY moderation_eval_label_settings_reviewer ON clockgrove.moderation_eval_label_settings FOR SELECT USING (clockgrove.runtime_moderation_reviewer(tenant_id, world_id));
-- Stored labels serve evaluation only while their world's opt-in is on: turning it off hides them
-- from every reader, the shadow report's included.
CREATE POLICY moderation_eval_labels_reviewer ON clockgrove.moderation_eval_labels FOR SELECT USING (clockgrove.runtime_moderation_reviewer(tenant_id, world_id)
  AND EXISTS (SELECT 1 FROM clockgrove.moderation_eval_label_settings s
    WHERE s.tenant_id=moderation_eval_labels.tenant_id AND s.world_id=moderation_eval_labels.world_id AND s.enabled));

GRANT SELECT ON TABLE clockgrove.moderation_eval_label_settings TO clockgrove_runtime;
GRANT SELECT ON TABLE clockgrove.moderation_eval_labels TO clockgrove_runtime;

-- The world's owner (a member in force admitting operator evidence, never an actor or a system
-- principal) turns eval labels on or off.
CREATE FUNCTION clockgrove.set_moderation_eval_labels(t text, w text, enabled boolean) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE caller text := clockgrove.runtime_principal_id();
BEGIN
  IF enabled IS NULL OR caller IS NULL OR clockgrove.runtime_can_access(t,'operator_evidence') IS NOT TRUE
    OR NOT EXISTS (SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=caller
       AND m.principal_id NOT LIKE 'system:%' AND NOT ('actor'=ANY(m.roles)) AND 'owner'=ANY(m.roles)
       AND clockgrove.membership_in_force(m)
       AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence')
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  INSERT INTO clockgrove.moderation_eval_label_settings AS s (tenant_id, world_id, enabled, changed_by)
    VALUES (t, w, $3, caller)
    ON CONFLICT (tenant_id, world_id) DO UPDATE
      SET enabled=EXCLUDED.enabled, changed_by=EXCLUDED.changed_by, changed_at=statement_timestamp();
  RETURN $3;
END $$;

REVOKE ALL ON FUNCTION clockgrove.set_moderation_eval_labels(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.set_moderation_eval_labels(text,text,boolean) TO clockgrove_runtime;

-- Labels an open judgement case under the caller's unexpired grant, only while its world has eval
-- labels on. The hash is the stored judgement's, never the caller's; the label is audited.
CREATE FUNCTION clockgrove.label_moderation_case(t text, c text, disposition text, injection boolean) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE g clockgrove.moderation_case_grants; k record; judged jsonb; l text;
BEGIN
  -- Locked against dismissal and the sweep, which lock it to close and shred it.
  PERFORM 1 FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c FOR SHARE;
  g := clockgrove.moderation_case_grant_held(t,c);
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  SELECT q.record INTO judged FROM clockgrove.moderation_shadow q
   WHERE q.tenant_id=t AND q.session_id=k.session_id AND q.message_id=k.message_id
     AND q.principal_id=k.principal_id;
  IF $3 IS NULL OR $3<>ALL(ARRAY['allow','flag','block']) OR $4 IS NULL
    OR k.source<>'judgement' OR k.session_id IS NULL OR k.evidence_shredded_at IS NOT NULL
    OR jsonb_typeof(judged->'inputSha256') IS DISTINCT FROM 'string'
    OR judged->>'inputSha256' !~ '^[0-9a-f]{64}$'
    OR NOT EXISTS (SELECT 1 FROM clockgrove.moderation_eval_label_settings s
      WHERE s.tenant_id=t AND s.world_id=k.world_id AND s.enabled)
    OR EXISTS (SELECT 1 FROM clockgrove.moderation_eval_labels e WHERE e.tenant_id=t AND e.case_id=c)
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  INSERT INTO clockgrove.moderation_eval_labels
      (tenant_id, world_id, case_id, input_sha256, disposition, injection, labelled_by)
    VALUES (t, k.world_id, c, judged->>'inputSha256', $3, $4, g.principal_id) RETURNING label_id INTO l;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action, grant_id)
    VALUES (t, k.world_id, c, g.principal_id, 'label', g.grant_id);
  RETURN l;
END $_$;

REVOKE ALL ON FUNCTION clockgrove.label_moderation_case(text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.label_moderation_case(text,text,text,boolean) TO clockgrove_runtime;

-- Issue 270 Part 4: sanctions. The operator role of a world is its owner: a member in force
-- admitting operator evidence, never a system principal or an actor. A `runtime:moderation-review`
-- holder reviews cases but never sanctions. Only an affirmative answer is TRUE, never NULL.
CREATE FUNCTION clockgrove.runtime_moderation_operator(t text, w text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.runtime_can_access(t,'operator_evidence') IS TRUE AND EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id=t AND m.world_id=w AND m.principal_id=clockgrove.runtime_principal_id()
       AND m.principal_id NOT LIKE 'system:%' AND NOT ('actor'=ANY(m.roles)) AND 'owner'=ANY(m.roles)
       AND clockgrove.membership_in_force(m)
       AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence')
$$;

REVOKE ALL ON FUNCTION clockgrove.runtime_moderation_operator(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.runtime_moderation_operator(text,text) TO clockgrove_runtime;

-- Every sanction a person decided and every reversal, appended once and never changed. A sanction
-- rests on a case; only a reversal names none. The row holds no free-form text: the operator's
-- statement of reasons sits in principal_sanction_statements, which can be shredded, and the row
-- keeps only its SHA-256 digest.
CREATE TABLE clockgrove.principal_sanction_journal (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    entry_id text DEFAULT ('sanction_'||replace(gen_random_uuid()::text,'-','')) NOT NULL,
    principal_id text NOT NULL,
    status text NOT NULL,
    previous_status text NOT NULL,
    reason_code text NOT NULL,
    case_id text,
    statement_sha256 text NOT NULL,
    decided_by text NOT NULL,
    decided_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT principal_sanction_journal_pkey PRIMARY KEY (tenant_id, entry_id),
    CONSTRAINT principal_sanction_journal_status_check CHECK ((status = ANY (ARRAY['rate_limited'::text, 'warned'::text, 'suspended'::text, 'none'::text]))),
    CONSTRAINT principal_sanction_journal_previous_check CHECK ((previous_status = ANY (ARRAY['rate_limited'::text, 'warned'::text, 'suspended'::text, 'none'::text]))),
    CONSTRAINT principal_sanction_journal_reason_check CHECK ((reason_code = ANY (ARRAY['injection_probing'::text, 'real_world_threat'::text, 'illegal_content'::text, 'child_sexual_exploitation'::text, 'stated_minor'::text, 'reversed'::text]))),
    CONSTRAINT principal_sanction_journal_case_check CHECK (((reason_code = 'reversed'::text) = (case_id IS NULL)) AND ((reason_code = 'reversed'::text) = (status = 'none'::text))),
    CONSTRAINT principal_sanction_journal_statement_check CHECK ((statement_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT principal_sanction_journal_case_fkey FOREIGN KEY (tenant_id, case_id) REFERENCES clockgrove.moderation_cases(tenant_id, case_id)
);

ALTER TABLE ONLY clockgrove.principal_sanction_journal FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.principal_sanction_journal ENABLE ROW LEVEL SECURITY;
CREATE INDEX principal_sanction_journal_principal ON clockgrove.principal_sanction_journal USING btree (tenant_id, world_id, principal_id, decided_at);
CREATE INDEX principal_sanction_journal_case ON clockgrove.principal_sanction_journal USING btree (tenant_id, case_id);

CREATE FUNCTION clockgrove.principal_sanction_journal_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  -- As the case audit: only the retirement of a principal's record deletes, never TRUNCATE.
  IF TG_OP='DELETE' AND current_setting('clockgrove.moderation_retention', true)='retire' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'principal sanction journal is append-only';
END $$;

REVOKE ALL ON FUNCTION clockgrove.principal_sanction_journal_append_only() FROM PUBLIC;
CREATE TRIGGER principal_sanction_journal_append_only BEFORE UPDATE OR DELETE ON clockgrove.principal_sanction_journal FOR EACH ROW EXECUTE FUNCTION clockgrove.principal_sanction_journal_append_only();
CREATE TRIGGER principal_sanction_journal_no_truncate BEFORE TRUNCATE ON clockgrove.principal_sanction_journal FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.principal_sanction_journal_append_only();

-- The statement of reasons of each journal entry, the only free-form text a sanction keeps. It is
-- mutable storage: shredding deletes it, while the journal row and its digest stay. `case_id` is
-- the case whose evidence lifetime it follows: the sanctioned case, or for a reversal the case of
-- the sanction it lifted, so a reversal's statement is shredded with that case's evidence too.
CREATE TABLE clockgrove.principal_sanction_statements (
    tenant_id text NOT NULL,
    entry_id text NOT NULL,
    world_id text NOT NULL,
    principal_id text NOT NULL,
    case_id text NOT NULL,
    statement text NOT NULL,
    CONSTRAINT principal_sanction_statements_pkey PRIMARY KEY (tenant_id, entry_id),
    CONSTRAINT principal_sanction_statements_statement_check CHECK (((char_length(statement) >= 1) AND (char_length(statement) <= 2000))),
    CONSTRAINT principal_sanction_statements_entry_fkey FOREIGN KEY (tenant_id, entry_id) REFERENCES clockgrove.principal_sanction_journal(tenant_id, entry_id)
);

ALTER TABLE ONLY clockgrove.principal_sanction_statements FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.principal_sanction_statements ENABLE ROW LEVEL SECURITY;
CREATE INDEX principal_sanction_statements_principal ON clockgrove.principal_sanction_statements USING btree (tenant_id, world_id, principal_id);
CREATE INDEX principal_sanction_statements_case ON clockgrove.principal_sanction_statements USING btree (tenant_id, case_id);

-- A principal's sanction in force in one world, set by its journal entry. No row is no sanction.
CREATE TABLE clockgrove.principal_sanctions (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    principal_id text NOT NULL,
    status text NOT NULL,
    entry_id text NOT NULL,
    changed_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    -- The warned principal's first turn after the warning is refused, then this is set with that
    -- turn's session and message, which stay refused as warned on every retry or duplicate.
    warning_delivered_at timestamp with time zone,
    warning_session_id text,
    warning_message_id text,
    CONSTRAINT principal_sanctions_pkey PRIMARY KEY (tenant_id, world_id, principal_id),
    CONSTRAINT principal_sanctions_status_check CHECK ((status = ANY (ARRAY['rate_limited'::text, 'warned'::text, 'suspended'::text]))),
    CONSTRAINT principal_sanctions_entry_fkey FOREIGN KEY (tenant_id, entry_id) REFERENCES clockgrove.principal_sanction_journal(tenant_id, entry_id)
);

ALTER TABLE ONLY clockgrove.principal_sanctions FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.principal_sanctions ENABLE ROW LEVEL SECURITY;

CREATE POLICY principal_sanction_journal_operator ON clockgrove.principal_sanction_journal FOR SELECT USING (clockgrove.runtime_moderation_operator(tenant_id, world_id));
CREATE POLICY principal_sanctions_operator ON clockgrove.principal_sanctions FOR SELECT USING (clockgrove.runtime_moderation_operator(tenant_id, world_id));
CREATE POLICY principal_sanction_statements_operator ON clockgrove.principal_sanction_statements FOR SELECT USING (clockgrove.runtime_moderation_operator(tenant_id, world_id));

GRANT SELECT ON TABLE clockgrove.principal_sanction_journal TO clockgrove_runtime;
GRANT SELECT ON TABLE clockgrove.principal_sanctions TO clockgrove_runtime;
GRANT SELECT ON TABLE clockgrove.principal_sanction_statements TO clockgrove_runtime;

-- Serves the rate limit's count of a principal's turns in a world in the last hour.
CREATE INDEX conversation_turn_fibers_principal_created ON clockgrove.conversation_turn_fibers USING btree (tenant_id, world_id, principal_id, created_at);

-- The world's operator applies a sanction on an open case's principal and answers its journal
-- entry. The ladder: injection probing steps up one rung at a time (rate limit, warning,
-- suspension, and suspension only once the warning was delivered); a real-world threat, illegal
-- content (a provider block), child sexual exploitation or a stated minor only suspends, and only
-- after a reviewer confirmed reading the case's flagged exchange (`reviewed`). Child sexual exploitation marks the
-- case for the operator's legal report, and is journaled even while the principal is suspended,
-- once per case: a case already marked suspends no suspended principal again. Self-harm cases
-- admit no sanction; abuse aimed at actors never opens a case. The case's state is left as it is.
CREATE FUNCTION clockgrove.apply_principal_sanction(t text, c text, new_status text, reason text, statement text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE k record; caller text := clockgrove.runtime_principal_id(); was text; delivered timestamptz;
  e text;
BEGIN
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c FOR UPDATE;
  IF NOT FOUND OR k.state<>'open' OR caller IS NULL
    OR clockgrove.runtime_moderation_operator(t,k.world_id) IS NOT TRUE
    OR $5 IS NULL OR char_length($5) NOT BETWEEN 1 AND 2000
    THEN RAISE EXCEPTION 'moderation sanction refused' USING ERRCODE = 'CG063'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('principal-sanction:'||t||':'||k.world_id||':'||k.principal_id));
  SELECT ps.status, ps.warning_delivered_at INTO was, delivered FROM clockgrove.principal_sanctions ps
   WHERE ps.tenant_id=t AND ps.world_id=k.world_id AND ps.principal_id=k.principal_id;
  was := coalesce(was,'none');
  IF (CASE
      WHEN $4='injection_probing' THEN k.kind='injection_probing'
        AND (was,$3) IN (('none','rate_limited'),('rate_limited','warned'),('warned','suspended'))
        AND ($3<>'suspended' OR delivered IS NOT NULL)
      WHEN $4 IN ('real_world_threat','illegal_content','child_sexual_exploitation','stated_minor') THEN
        k.kind=(CASE $4 WHEN 'illegal_content' THEN 'provider_block' ELSE $4 END)
        AND $3='suspended'
        AND (was<>'suspended' OR ($4='child_sexual_exploitation' AND k.legal_report_at IS NULL))
        AND EXISTS (SELECT 1 FROM clockgrove.moderation_case_audit a
          WHERE a.tenant_id=t AND a.case_id=c AND a.action='reviewed')
      ELSE false END) IS NOT TRUE
    THEN RAISE EXCEPTION 'moderation sanction refused' USING ERRCODE = 'CG063'; END IF;
  INSERT INTO clockgrove.principal_sanction_journal
      (tenant_id, world_id, principal_id, status, previous_status, reason_code, case_id, statement_sha256, decided_by)
    VALUES (t, k.world_id, k.principal_id, $3, was, $4, c, encode(sha256(convert_to($5,'UTF8')),'hex'), caller)
    RETURNING entry_id INTO e;
  INSERT INTO clockgrove.principal_sanction_statements (tenant_id, entry_id, world_id, principal_id, case_id, statement)
    VALUES (t, e, k.world_id, k.principal_id, c, $5);
  INSERT INTO clockgrove.principal_sanctions AS ps (tenant_id, world_id, principal_id, status, entry_id, changed_at)
    VALUES (t, k.world_id, k.principal_id, $3, e, statement_timestamp())
    ON CONFLICT (tenant_id, world_id, principal_id) DO UPDATE
      SET status=EXCLUDED.status, entry_id=EXCLUDED.entry_id, changed_at=EXCLUDED.changed_at,
          warning_delivered_at=NULL, warning_session_id=NULL, warning_message_id=NULL;
  IF $4='child_sexual_exploitation' THEN
    UPDATE clockgrove.moderation_cases SET legal_report_at=statement_timestamp()
     WHERE tenant_id=t AND case_id=c AND legal_report_at IS NULL;
  END IF;
  RETURN e;
END $_$;

REVOKE ALL ON FUNCTION clockgrove.apply_principal_sanction(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.apply_principal_sanction(text,text,text,text,text) TO clockgrove_runtime;

-- The world's operator lifts a principal's sanction there, journaled as a reversal. Its statement
-- follows the evidence of the lifted sanction's case; once that evidence is shredded only the
-- journal's digest is kept.
CREATE FUNCTION clockgrove.lift_principal_sanction(t text, w text, p text, statement text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE caller text := clockgrove.runtime_principal_id(); was text; e text; lifted text; lc record;
BEGIN
  IF caller IS NULL OR clockgrove.runtime_moderation_operator(t,w) IS NOT TRUE
    OR $4 IS NULL OR char_length($4) NOT BETWEEN 1 AND 2000
    THEN RAISE EXCEPTION 'moderation sanction refused' USING ERRCODE = 'CG063'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('principal-sanction:'||t||':'||w||':'||p));
  SELECT ps.status, ps.entry_id INTO was, lifted FROM clockgrove.principal_sanctions ps
   WHERE ps.tenant_id=t AND ps.world_id=w AND ps.principal_id=p;
  IF was IS NULL THEN RAISE EXCEPTION 'moderation sanction refused' USING ERRCODE = 'CG063'; END IF;
  SELECT mc.case_id, mc.evidence_shredded_at INTO lc FROM clockgrove.principal_sanction_journal j
    JOIN clockgrove.moderation_cases mc ON mc.tenant_id=j.tenant_id AND mc.case_id=j.case_id
   WHERE j.tenant_id=t AND j.entry_id=lifted FOR SHARE OF mc;
  INSERT INTO clockgrove.principal_sanction_journal
      (tenant_id, world_id, principal_id, status, previous_status, reason_code, case_id, statement_sha256, decided_by)
    VALUES (t, w, p, 'none', was, 'reversed', NULL, encode(sha256(convert_to($4,'UTF8')),'hex'), caller)
    RETURNING entry_id INTO e;
  IF lc.case_id IS NOT NULL AND lc.evidence_shredded_at IS NULL THEN
    INSERT INTO clockgrove.principal_sanction_statements (tenant_id, entry_id, world_id, principal_id, case_id, statement)
      VALUES (t, e, w, p, lc.case_id, $4);
  END IF;
  DELETE FROM clockgrove.principal_sanctions ps WHERE ps.tenant_id=t AND ps.world_id=w AND ps.principal_id=p;
  RETURN e;
END $_$;

REVOKE ALL ON FUNCTION clockgrove.lift_principal_sanction(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.lift_principal_sanction(text,text,text,text) TO clockgrove_runtime;

-- Shreds a principal's statements of reasons in a world and answers how many were removed. The
-- journal rows and their digests stay. Run by the database owner (the retention tiers of issue 270
-- Part 5 call it); the runtime role is never granted it.
CREATE FUNCTION clockgrove.shred_principal_sanction_statements(t text, w text, p text) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE n integer;
BEGIN
  DELETE FROM clockgrove.principal_sanction_statements s
   WHERE s.tenant_id=t AND s.world_id=w AND s.principal_id=p;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION clockgrove.shred_principal_sanction_statements(text,text,text) FROM PUBLIC;

-- The caller's own sanction at the start of new turn m of session s in world w: 'suspended';
-- 'warned' on the first turn after a warning, stamping it delivered on that turn, and again on
-- every retry or duplicate of that same turn, which so never starts; 'rate_limited' while rate
-- limited or warned at 10 turns in the last hour; else null. Only the caller's own status is ever
-- answered. It holds the principal's sanction lock to the end of the caller's transaction, so a
-- turn inserted in that transaction is serialized with every other turn start and sanction of the
-- principal in the world. A turn whose caller cannot convey the warning to the person (conveys
-- false: a paired preview fixture, an operator's effect retry) or that the person never sees (a
-- proactive wake, proved by its recorded activation: pending, or completed with a turn, never
-- deferred, no-op, settled by a refusal that started none, or the message ID alone) delivers no
-- warning: an undelivered warning then only rate limits.
CREATE FUNCTION clockgrove.principal_turn_sanction(t text, w text, s_id text, m text, conveys boolean) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE caller text := clockgrove.runtime_principal_id(); s record; turns integer;
BEGIN
  IF caller IS NULL OR clockgrove.runtime_can_access(t,'conversation') IS NOT TRUE THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('principal-sanction:'||t||':'||w||':'||caller));
  SELECT * INTO s FROM clockgrove.principal_sanctions ps
   WHERE ps.tenant_id=t AND ps.world_id=w AND ps.principal_id=caller FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF s.status='suspended' THEN RETURN 'suspended'; END IF;
  IF s.status='warned' AND s.warning_delivered_at IS NOT NULL
    AND s.warning_session_id=s_id AND s.warning_message_id=m THEN RETURN 'warned'; END IF;
  IF s.status='warned' AND s.warning_delivered_at IS NULL AND conveys IS TRUE AND NOT EXISTS (
      SELECT 1 FROM clockgrove.actor_activations a
       WHERE a.tenant_id=t AND a.world_id=w AND a.session_id=s_id AND a.message_id=m
         AND a.principal_id=caller
         AND (a.status='pending' OR (a.status='completed' AND a.outcome='completed'))) THEN
    UPDATE clockgrove.principal_sanctions ps
       SET warning_delivered_at=statement_timestamp(), warning_session_id=s_id, warning_message_id=m
     WHERE ps.tenant_id=t AND ps.world_id=w AND ps.principal_id=caller;
    RETURN 'warned';
  END IF;
  SELECT count(*) INTO turns FROM clockgrove.conversation_turn_fibers f
   WHERE f.tenant_id=t AND f.world_id=w AND f.principal_id=caller
     AND f.created_at >= statement_timestamp() - interval '1 hour';
  IF turns >= 10 THEN RETURN 'rate_limited'; END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION clockgrove.principal_turn_sanction(text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.principal_turn_sanction(text,text,text,text,boolean) TO clockgrove_runtime;

-- Issue 270 Part 5: retention tiers. Tier 1: a session's deletion (its terminal tombstone, the
-- conversation's end) deletes its inbound and actor-reply judgements in the same transaction,
-- except a judgement a case is anchored on while that case keeps its evidence. The shadows'
-- no-delete triggers admit it only under this function's transaction-local setting. It holds the
-- session's judgement lock, which judgement writes take shared before they check the session is
-- not deleted and case shredding takes before it checks it is, so neither a judgement written
-- after the purge nor one a concurrently shredded case anchored outlives the conversation.
CREATE FUNCTION clockgrove.purge_deleted_session_judgements() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('moderation-session:'||NEW.tenant_id||':'||NEW.session_id,0));
  PERFORM set_config('clockgrove.moderation_retention', 'purge', true);
  DELETE FROM clockgrove.moderation_shadow q
   WHERE q.tenant_id=NEW.tenant_id AND q.session_id=NEW.session_id
     AND NOT EXISTS (SELECT 1 FROM clockgrove.moderation_cases mc
       WHERE mc.tenant_id=q.tenant_id AND mc.session_id=q.session_id AND mc.message_id=q.message_id
         AND mc.evidence_shredded_at IS NULL);
  DELETE FROM clockgrove.feature_model_calls c
   WHERE c.tenant_id=NEW.tenant_id AND c.session_id=NEW.session_id AND c.evidence->>'feature' IN ('moderation-shadow', 'crisis-referral');
  DELETE FROM clockgrove.actor_reply_shadow r WHERE r.tenant_id=NEW.tenant_id AND r.session_id=NEW.session_id;
  PERFORM set_config('clockgrove.moderation_retention', '', true);
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION clockgrove.purge_deleted_session_judgements() FROM PUBLIC;
CREATE TRIGGER conversation_sessions_purge_judgements AFTER UPDATE OF state ON clockgrove.conversation_sessions FOR EACH ROW WHEN (NOT clockgrove.taking_back() AND ((new.state = 'deleted'::text) AND (old.state <> 'deleted'::text))) EXECUTE FUNCTION clockgrove.purge_deleted_session_judgements();

-- Tier 2: shreds a case's evidence: its data key and sealed messages, its eval label, the
-- statements of reasons of the sanctions resting on it and, once no case keeps evidence on it and
-- its session is deleted, the judgement it is anchored on. The contentless case row stays, marked.
-- Called only by player erasure, dismissal and the sweep, which lock the case and check legal holds first. The
-- session's judgement lock serializes it with the session's purge.
CREATE FUNCTION clockgrove.shred_moderation_case(t text, c text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE k record;
BEGIN
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  IF k.session_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('moderation-session:'||t||':'||k.session_id,0));
  END IF;
  DELETE FROM clockgrove.moderation_case_evidence e WHERE e.tenant_id=t AND e.case_id=c;
  DELETE FROM clockgrove.moderation_case_keys ck WHERE ck.tenant_id=t AND ck.case_id=c;
  DELETE FROM clockgrove.moderation_eval_labels l WHERE l.tenant_id=t AND l.case_id=c;
  DELETE FROM clockgrove.principal_sanction_statements s WHERE s.tenant_id=t AND s.case_id=c;
  UPDATE clockgrove.moderation_cases SET evidence_shredded_at=statement_timestamp()
   WHERE tenant_id=t AND case_id=c;
  IF k.session_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM clockgrove.conversation_sessions cs
      WHERE cs.tenant_id=t AND cs.session_id=k.session_id AND cs.state='deleted')
    AND NOT EXISTS (SELECT 1 FROM clockgrove.moderation_cases mc
      WHERE mc.tenant_id=t AND mc.session_id=k.session_id AND mc.message_id=k.message_id
        AND mc.evidence_shredded_at IS NULL) THEN
    PERFORM set_config('clockgrove.moderation_retention', 'purge', true);
    DELETE FROM clockgrove.moderation_shadow q
     WHERE q.tenant_id=t AND q.session_id=k.session_id AND q.message_id=k.message_id;
    PERFORM set_config('clockgrove.moderation_retention', '', true);
  END IF;
END $$;

REVOKE ALL ON FUNCTION clockgrove.shred_moderation_case(text,text) FROM PUBLIC;

-- The world's operator dismisses an open case: it closes as `dismissed`, audited, and its evidence
-- is shredded at once unless a legal hold is in force (then by the sweep once the hold ends).
-- Refused while any sanction journal entry rests on the case: its evidence follows the sanction.
CREATE FUNCTION clockgrove.dismiss_moderation_case(t text, c text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE k record; caller text := clockgrove.runtime_principal_id();
BEGIN
  -- The same row lock apply_principal_sanction takes, so no sanction lands on a dismissed case.
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c FOR UPDATE;
  IF NOT FOUND OR k.state<>'open' OR caller IS NULL
    OR clockgrove.runtime_moderation_operator(t,k.world_id) IS NOT TRUE
    OR EXISTS (SELECT 1 FROM clockgrove.principal_sanction_journal j WHERE j.tenant_id=t AND j.case_id=c)
    THEN RAISE EXCEPTION 'moderation retention refused' USING ERRCODE = 'CG064'; END IF;
  UPDATE clockgrove.moderation_cases
     SET state='closed', closed_at=statement_timestamp(), closed_reason='dismissed'
   WHERE tenant_id=t AND case_id=c;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action)
    VALUES (t, k.world_id, c, caller, 'dismiss');
  IF clockgrove.moderation_case_held(t,c) IS NOT TRUE THEN PERFORM clockgrove.shred_moderation_case(t,c); END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION clockgrove.dismiss_moderation_case(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.dismiss_moderation_case(text,text) TO clockgrove_runtime;

-- Tier 4: the world's operator places a legal hold on a case until a date 1 day to 3 years ahead,
-- audited as `hold`, and answers its ID. A case whose conversation evidence is neither sealed under
-- its own key (its flagged message, by a break-glass read) nor shredded is refused: a hold keeps
-- sealed evidence, never a copy that lives only in the conversation.
CREATE FUNCTION clockgrove.place_moderation_legal_hold(t text, c text, hold_reason text, until timestamp with time zone) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE k record; caller text := clockgrove.runtime_principal_id(); h text;
BEGIN
  SELECT * INTO k FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c FOR UPDATE;
  IF NOT FOUND OR caller IS NULL OR clockgrove.runtime_moderation_operator(t,k.world_id) IS NOT TRUE
    OR $3 IS NULL OR $3<>ALL(ARRAY['cybertipline_report','legal_request'])
    OR $4 IS NULL OR $4 < statement_timestamp() + interval '1 day'
    OR $4 > statement_timestamp() + interval '3 years'
    OR (k.session_id IS NOT NULL AND k.evidence_shredded_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM clockgrove.moderation_case_evidence e
        WHERE e.tenant_id=t AND e.case_id=c AND e.flagged))
    THEN RAISE EXCEPTION 'moderation retention refused' USING ERRCODE = 'CG064'; END IF;
  INSERT INTO clockgrove.moderation_legal_holds (tenant_id, world_id, case_id, reason, held_until, placed_by)
    VALUES (t, k.world_id, c, $3, $4, caller) RETURNING hold_id INTO h;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action)
    VALUES (t, k.world_id, c, caller, 'hold');
  RETURN h;
END $_$;

REVOKE ALL ON FUNCTION clockgrove.place_moderation_legal_hold(text,text,text,timestamp with time zone) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.place_moderation_legal_hold(text,text,text,timestamp with time zone) TO clockgrove_runtime;

-- The world's operator releases a hold not yet released, audited as `release`.
CREATE FUNCTION clockgrove.release_moderation_legal_hold(t text, h text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE x record; caller text := clockgrove.runtime_principal_id();
BEGIN
  SELECT * INTO x FROM clockgrove.moderation_legal_holds lh WHERE lh.tenant_id=t AND lh.hold_id=h FOR UPDATE;
  IF NOT FOUND OR x.released_at IS NOT NULL OR caller IS NULL
    OR clockgrove.runtime_moderation_operator(t,x.world_id) IS NOT TRUE
    THEN RAISE EXCEPTION 'moderation retention refused' USING ERRCODE = 'CG064'; END IF;
  UPDATE clockgrove.moderation_legal_holds SET released_by=caller, released_at=statement_timestamp()
   WHERE tenant_id=t AND hold_id=h;
  INSERT INTO clockgrove.moderation_case_audit (tenant_id, world_id, case_id, principal_id, action)
    VALUES (t, x.world_id, x.case_id, caller, 'release');
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION clockgrove.release_moderation_legal_hold(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.release_moderation_legal_hold(text,text) TO clockgrove_runtime;

-- The end of a principal's life in a world: when every membership there was revoked or banned,
-- the latest end; null while any is neither, or with none. Called only by the retention functions.
CREATE FUNCTION clockgrove.moderation_principal_life_ended_at(t text, w text, p text) RETURNS timestamp with time zone
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT CASE WHEN bool_or(ended.revoked_at IS NULL AND ended.banned_at IS NULL) THEN NULL
              ELSE max(greatest(ended.revoked_at, ended.banned_at)) END
    FROM clockgrove.world_memberships ended
   WHERE ended.tenant_id=t AND ended.world_id=w AND ended.principal_id=p
$$;

REVOKE ALL ON FUNCTION clockgrove.moderation_principal_life_ended_at(text,text,text) FROM PUBLIC;

-- Only the current sanction protects evidence. Reversals have no case of their own.
CREATE FUNCTION clockgrove.moderation_case_sanctioned(t text, c text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.principal_sanction_journal j
    JOIN clockgrove.principal_sanctions s
      ON (s.tenant_id,s.world_id,s.principal_id,s.entry_id)=(j.tenant_id,j.world_id,j.principal_id,j.entry_id)
    WHERE j.tenant_id=t AND j.case_id=c)
$$;

REVOKE ALL ON FUNCTION clockgrove.moderation_case_sanctioned(text,text) FROM PUBLIC;

-- Caller holds the case FOR UPDATE, as do hold placement and sanction application.
-- Recheck both after locking, including on recovery. Leave no subject tombstone.
CREATE FUNCTION clockgrove.erase_moderation_case(t text, w text, p text, c text) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF clockgrove.moderation_case_held(t,c) OR clockgrove.moderation_case_sanctioned(t,c) THEN
    UPDATE clockgrove.moderation_cases SET erasure_pending=true
     WHERE tenant_id=t AND case_id=c AND NOT erasure_pending;
    RETURN false;
  END IF;
  PERFORM clockgrove.shred_moderation_case(t,c);
  PERFORM set_config('clockgrove.moderation_retention', 'retire', true);
  -- A lift statement follows its case. Keep reversals still referenced by held statements.
  DELETE FROM clockgrove.principal_sanction_journal j
   WHERE j.tenant_id=t AND j.world_id=w AND j.principal_id=p
     AND (j.case_id=c OR (j.case_id IS NULL AND NOT EXISTS (
       SELECT FROM clockgrove.principal_sanction_statements s
       WHERE s.tenant_id=t AND s.entry_id=j.entry_id)));
  DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id=t AND case_id=c;
  DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id=t AND case_id=c;
  DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id=t AND case_id=c;
  DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id=t AND case_id=c;
  DELETE FROM clockgrove.moderation_cases WHERE tenant_id=t AND case_id=c;
  PERFORM set_config('clockgrove.moderation_retention', '', true);
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION clockgrove.erase_moderation_case(text,text,text,text) FROM PUBLIC;

-- Internal to the authorized erasure transaction after revocation. Only report
-- whether any evidence remains, never its kind, count or reason.
CREATE FUNCTION clockgrove.erase_player_moderation(t text, w text, p text) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE c text; deferred boolean := false;
BEGIN
  FOR c IN SELECT case_id FROM clockgrove.moderation_cases
    WHERE tenant_id=t AND world_id=w AND principal_id=p ORDER BY case_id FOR UPDATE
  LOOP
    IF NOT clockgrove.erase_moderation_case(t,w,p,c) THEN deferred := true; END IF;
  END LOOP;
  RETURN deferred;
END $$;

REVOKE ALL ON FUNCTION clockgrove.erase_player_moderation(text,text,text) FROM PUBLIC;

-- Tier 3: retires a principal's content-free record in a world (cases, grants, widenings, audit,
-- holds, sanction journal, statements and status), shredding any evidence left first, and answers
-- how many cases it shredded. It locks the principal's cases first (as hold placement, dismissal
-- and sanctions lock theirs), then the principal's sanction lock, and only then rechecks that the
-- principal's life there ended 2 years ago, that no case is held and that the evidence left fits
-- `budget` cases; otherwise it changes nothing and answers null. The audit's and journal's
-- append-only triggers admit these deletes only under this transaction-local setting. Called only
-- by the sweep.
CREATE FUNCTION clockgrove.retire_moderation_principal(t text, w text, p text, budget integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE c text; n integer := 0;
BEGIN
  PERFORM 1 FROM clockgrove.moderation_cases mc
    WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p ORDER BY mc.case_id FOR UPDATE;
  PERFORM pg_advisory_xact_lock(hashtext('principal-sanction:'||t||':'||w||':'||p));
  IF coalesce(clockgrove.moderation_principal_life_ended_at(t,w,p), 'infinity'::timestamptz)
       > statement_timestamp() - interval '2 years'
    OR EXISTS (SELECT 1 FROM clockgrove.moderation_cases mc
      WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p
        AND (mc.erasure_pending OR clockgrove.moderation_case_held(mc.tenant_id, mc.case_id)))
    OR (SELECT count(*) FROM clockgrove.moderation_cases mc
      WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p AND mc.evidence_shredded_at IS NULL)
       > budget
    THEN RETURN NULL; END IF;
  FOR c IN SELECT mc.case_id FROM clockgrove.moderation_cases mc
    WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p AND mc.evidence_shredded_at IS NULL LOOP
    PERFORM clockgrove.shred_moderation_case(t,c);
    n := n + 1;
  END LOOP;
  PERFORM set_config('clockgrove.moderation_retention', 'retire', true);
  DELETE FROM clockgrove.principal_sanctions ps WHERE ps.tenant_id=t AND ps.world_id=w AND ps.principal_id=p;
  DELETE FROM clockgrove.principal_sanction_statements s WHERE s.tenant_id=t AND s.world_id=w AND s.principal_id=p;
  DELETE FROM clockgrove.principal_sanction_journal j WHERE j.tenant_id=t AND j.world_id=w AND j.principal_id=p;
  DELETE FROM clockgrove.moderation_legal_holds x
   WHERE x.tenant_id=t AND x.case_id IN (SELECT mc.case_id FROM clockgrove.moderation_cases mc
     WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p);
  DELETE FROM clockgrove.moderation_case_audit a
   WHERE a.tenant_id=t AND a.case_id IN (SELECT mc.case_id FROM clockgrove.moderation_cases mc
     WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p);
  DELETE FROM clockgrove.moderation_case_widenings v
   WHERE v.tenant_id=t AND v.case_id IN (SELECT mc.case_id FROM clockgrove.moderation_cases mc
     WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p);
  DELETE FROM clockgrove.moderation_case_grants g
   WHERE g.tenant_id=t AND g.case_id IN (SELECT mc.case_id FROM clockgrove.moderation_cases mc
     WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p);
  DELETE FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.world_id=w AND mc.principal_id=p;
  PERFORM set_config('clockgrove.moderation_retention', '', true);
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION clockgrove.retire_moderation_principal(text,text,text,integer) FROM PUBLIC;

-- Pending player erasure bypasses age thresholds once neither a hold nor a sanction applies.
-- The scheduled sweep, on the database clock, at most 100 cases shredded and 100 principals a run;
-- the next run takes the rest. Shreds (closing an open case as `expired`) each case without a hold
-- in force, rechecked under the case's lock, that was dismissed while held, whose principal's
-- sanction was lifted at least a year after the case's last sanction entry, or that opened 2 years
-- ago; then retires the record of each principal whose life in the world ended 2 years ago and
-- none of whose cases is held, while the cases its retirement shreds fit the 100 (a principal whose
-- evidence does not waits for a later run). Answers how many cases and principals it handled.
CREATE FUNCTION clockgrove.retire_moderation_records() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE k record; p record; shredded integer := 0; retired integer := 0; n integer;
BEGIN
  FOR k IN
    SELECT mc.tenant_id, mc.world_id, mc.principal_id, mc.case_id, mc.state, mc.erasure_pending
      FROM clockgrove.moderation_cases mc
     WHERE (mc.erasure_pending OR mc.evidence_shredded_at IS NULL)
       AND clockgrove.moderation_case_held(mc.tenant_id, mc.case_id) IS NOT TRUE
       AND CASE WHEN mc.erasure_pending THEN NOT clockgrove.moderation_case_sanctioned(mc.tenant_id, mc.case_id)
         ELSE mc.opened_at <= statement_timestamp() - interval '2 years'
         OR mc.closed_reason='dismissed'
         OR (SELECT r.decided_at FROM clockgrove.principal_sanction_journal r
              WHERE r.tenant_id=mc.tenant_id AND r.world_id=mc.world_id AND r.principal_id=mc.principal_id
                AND r.reason_code='reversed'
                AND r.decided_at > (SELECT max(j.decided_at) FROM clockgrove.principal_sanction_journal j
                  WHERE j.tenant_id=mc.tenant_id AND j.case_id=mc.case_id)
              ORDER BY r.decided_at LIMIT 1)
            <= statement_timestamp() - interval '1 year' END
     ORDER BY mc.opened_at, mc.case_id LIMIT 100
     FOR UPDATE OF mc SKIP LOCKED
  LOOP
    IF k.erasure_pending THEN
      IF clockgrove.erase_moderation_case(k.tenant_id,k.world_id,k.principal_id,k.case_id) THEN
        shredded := shredded + 1;
      END IF;
      CONTINUE;
    END IF;
    -- A hold committed after the query read the holds and before it locked the case keeps it.
    CONTINUE WHEN clockgrove.moderation_case_held(k.tenant_id, k.case_id);
    IF k.state='open' THEN
      UPDATE clockgrove.moderation_cases SET state='closed', closed_at=statement_timestamp(), closed_reason='expired'
       WHERE tenant_id=k.tenant_id AND case_id=k.case_id;
    END IF;
    PERFORM clockgrove.shred_moderation_case(k.tenant_id, k.case_id);
    shredded := shredded + 1;
  END LOOP;
  FOR p IN
    SELECT DISTINCT mc.tenant_id, mc.world_id, mc.principal_id FROM clockgrove.moderation_cases mc
     WHERE clockgrove.moderation_principal_life_ended_at(mc.tenant_id, mc.world_id, mc.principal_id)
           <= statement_timestamp() - interval '2 years'
       AND NOT EXISTS (SELECT 1 FROM clockgrove.moderation_cases held
         WHERE held.tenant_id=mc.tenant_id AND held.world_id=mc.world_id AND held.principal_id=mc.principal_id
           AND (held.erasure_pending OR clockgrove.moderation_case_held(held.tenant_id, held.case_id)))
     ORDER BY 1, 2, 3 LIMIT 100
  LOOP
    n := clockgrove.retire_moderation_principal(p.tenant_id, p.world_id, p.principal_id, 100 - shredded);
    IF n IS NOT NULL THEN
      shredded := shredded + n;
      retired := retired + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('shredded', shredded, 'retired', retired);
END $$;

REVOKE ALL ON FUNCTION clockgrove.retire_moderation_records() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.retire_moderation_records() TO clockgrove_runtime;

CREATE POLICY moderation_legal_holds_operator ON clockgrove.moderation_legal_holds FOR SELECT USING (clockgrove.runtime_moderation_operator(tenant_id, world_id));

GRANT SELECT ON TABLE clockgrove.moderation_legal_holds TO clockgrove_runtime;

-- KEK rotation of case keys (docs/runbooks/database.md): the world's operator lists the case keys
-- of the world still wrapped under from_kek, locked until the rewrap commits.
CREATE FUNCTION clockgrove.moderation_case_keys_under(t text, w text, from_kek text)
    RETURNS TABLE(case_id text, wrapped_key bytea)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
BEGIN
  IF clockgrove.runtime_moderation_operator(t,w) IS NOT TRUE
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  RETURN QUERY SELECT ck.case_id, ck.wrapped_key FROM clockgrove.moderation_case_keys ck
    WHERE ck.tenant_id=t AND ck.world_id=w AND ck.kek_id=from_kek ORDER BY ck.case_id FOR UPDATE;
END $$;

REVOKE ALL ON FUNCTION clockgrove.moderation_case_keys_under(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.moderation_case_keys_under(text,text,text) TO clockgrove_runtime;

-- The world's operator replaces a case key wrapped under from_kek with the same key wrapped under
-- to_kek (the keyring rewraps it); answers whether one was replaced.
CREATE FUNCTION clockgrove.rewrap_moderation_case_key(t text, c text, from_kek text, to_kek text, wrapped bytea) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE w text;
BEGIN
  SELECT mc.world_id INTO w FROM clockgrove.moderation_cases mc WHERE mc.tenant_id=t AND mc.case_id=c;
  IF w IS NULL OR clockgrove.runtime_moderation_operator(t,w) IS NOT TRUE
    OR to_kek IS NULL OR to_kek !~ '^[a-z0-9-]{1,64}$' OR to_kek = from_kek
    OR octet_length(wrapped) IS DISTINCT FROM 61
    THEN RAISE EXCEPTION 'moderation review refused' USING ERRCODE = 'CG062'; END IF;
  UPDATE clockgrove.moderation_case_keys SET kek_id=to_kek, wrapped_key=wrapped
   WHERE tenant_id=t AND case_id=c AND kek_id=from_kek;
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION clockgrove.rewrap_moderation_case_key(text,text,text,text,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.rewrap_moderation_case_key(text,text,text,text,bytea) TO clockgrove_runtime;
