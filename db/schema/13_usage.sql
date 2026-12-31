-- Usage events, budgets, reservations and webhooks.
-- An earlier area's constraint, trigger or policy that needs an object of this area follows it here.

SET check_function_bodies = false;
SELECT pg_catalog.set_config('search_path', '', false);

-- The branch already owns a finite lifetime model budget. Its admitted reservation
-- number identifies an actual dispatch, including a newly charged recovery attempt.
CREATE TABLE clockgrove.preview_model_binding_denials (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  reservation_ordinal bigint NOT NULL CHECK (reservation_ordinal > 0),
  space_id text NOT NULL,
  principal_id text NOT NULL,
  actor_id text NOT NULL,
  session_id text NOT NULL,
  message_id text NOT NULL,
  run_id text,
  reason_code text NOT NULL DEFAULT 'preview_credential_denied' CHECK (reason_code = 'preview_credential_denied'),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id,world_id,timeline_id,reservation_ordinal),
  FOREIGN KEY (tenant_id,session_id,message_id)
    REFERENCES clockgrove.conversation_turn_fibers(tenant_id,session_id,message_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.preview_model_binding_denials ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.preview_model_binding_denials FORCE ROW LEVEL SECURITY;
CREATE POLICY participant_reads_denial ON clockgrove.preview_model_binding_denials FOR SELECT
  USING (principal_id=clockgrove.runtime_principal_id() AND clockgrove.runtime_can_access(tenant_id,'conversation')
    AND clockgrove.runtime_conversation_participant(tenant_id,session_id)
    AND clockgrove.runtime_delivery_authorized(tenant_id,world_id,timeline_id,space_id,principal_id,actor_id)
    AND EXISTS (SELECT 1 FROM clockgrove.conversation_sessions s
      WHERE s.tenant_id=preview_model_binding_denials.tenant_id
        AND s.session_id=preview_model_binding_denials.session_id AND s.state<>'deleted'));
GRANT SELECT ON clockgrove.preview_model_binding_denials TO clockgrove_runtime;

-- Bind a private, ordinary session turn to its author's recorded paired-run declaration.
CREATE FUNCTION clockgrove.require_paired_fixture(t text,w text,tl text,sess text,actor text,p text,k text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog,clockgrove AS $$
DECLARE ctrl record; sp text; role_key text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('preview-run:'||k,0));
  SELECT r.result->'value' AS v,r.attribution->>'worldMembershipId' AS membership
    INTO ctrl FROM clockgrove.command_receipts r
    WHERE r.tenant_id=t AND r.attribution->>'principalId'=p AND r.status='committed'
      AND r.command_id BETWEEN 'trusted:preview-control:'||k||':'||repeat('0',16)
                           AND 'trusted:preview-control:'||k||':'||repeat('9',16)
    ORDER BY r.command_id DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'paired turn unavailable' USING ERRCODE='42501'; END IF;
  SELECT s.space_id INTO sp FROM clockgrove.conversation_sessions s
    JOIN clockgrove.timelines b USING(tenant_id,world_id,timeline_id)
    WHERE (s.tenant_id,s.world_id,s.timeline_id,s.session_id,s.actor_id)=(t,w,tl,sess,actor)
    AND b.kind='branch' AND b.state='active';
  role_key := CASE tl WHEN ctrl.v->>'controlTimelineId' THEN 'controlSessionHash'
                       WHEN ctrl.v->>'previewTimelineId' THEN 'previewSessionHash' END;
  IF sp IS NULL OR t IS DISTINCT FROM clockgrove.runtime_tenant_id() OR p IS DISTINCT FROM clockgrove.runtime_principal_id()
     OR NOT clockgrove.runtime_can_access(t,'conversation') OR NOT clockgrove.runtime_conversation_participant(t,sess)
     OR ctrl.v->>'state' IS DISTINCT FROM 'ready' OR ctrl.v->>'runKey' IS DISTINCT FROM k
     OR ctrl.v#>>'{fixtureTurn,fixture}' IS DISTINCT FROM 'greeting-v1'
     OR ctrl.v#>>'{fixtureTurn,actorHash}' IS DISTINCT FROM encode(sha256(convert_to(actor,'UTF8')),'hex')
     OR (ctrl.v->'fixtureTurn')->>role_key IS DISTINCT FROM encode(sha256(convert_to(sess,'UTF8')),'hex')
     OR NOT EXISTS(SELECT 1 FROM clockgrove.preview_comparison_access(t,w,ctrl.v->>'parentTimelineId',sp,ctrl.membership,tl) a WHERE a.private_evidence)
     OR NOT EXISTS(SELECT 1 FROM clockgrove.partition_states h
       WHERE (h.tenant_id,h.world_id,h.timeline_id,h.space_id)=(t,w,tl,sp)
         AND h.simulation_time::text=ctrl.v#>>'{fixtureOpening,simulationTime}'
         AND h.revision::text=(ctrl.v->'fixtureOpening')->>CASE tl WHEN ctrl.v->>'controlTimelineId' THEN 'controlRevision' ELSE 'previewRevision' END
       FOR SHARE)
     OR NOT coalesce((clockgrove.physical_branch_member(t,w,tl,sp,p)->'grants') ?& ARRAY['runtime:world-observe','runtime:world-command'],false) THEN
    RAISE EXCEPTION 'paired turn unavailable' USING ERRCODE='42501';
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.require_paired_fixture(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.require_paired_fixture(text,text,text,text,text,text,text) TO clockgrove_runtime;

-- What a model call outside any conversation turn is for (`SpaceUsageAdmissionSource`): the one list.
CREATE FUNCTION clockgrove.is_space_usage_source(src text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT coalesce(src IN ('personal_details', 'private_character', 'private_referee',
    'character_choice', 'background', 'embedding', 'media'), false)
$$;
REVOKE ALL ON FUNCTION clockgrove.is_space_usage_source(src text) FROM PUBLIC;

CREATE FUNCTION clockgrove.usage_budget_refusal(f clockgrove.conversation_turn_fibers, sp text, cat text, src text, wanted integer DEFAULT 1) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  t text := f.tenant_id;
  sess text := f.session_id;
  b record;
  y clockgrove.usage_tallies%ROWTYPE;
  used bigint;
  unknown_at timestamptz;
  held bigint;
  subject text;
  why text;
  -- The town's limits hold for the town and every private world started from it, together.
  town record;
BEGIN
  SELECT * INTO town FROM clockgrove.governing_scope(t, f.world_id, f.timeline_id);
  FOR b IN
    SELECT u.scope, u.quantity, u.period, u.max_quantity, u.acknowledged_at
      FROM clockgrove.usage_budgets u
     WHERE u.tenant_id = t AND u.world_id = town.world_id AND u.timeline_id = town.timeline_id
       AND u.space_id = sp AND u.category = cat AND u.max_quantity IS NOT NULL
       -- A call outside any session (sess NULL) is not held to a session's budget.
       AND (u.scope <> 'session' OR sess IS NOT NULL)
       -- The world's own calls are no player's.
       AND (u.scope <> 'player' OR f.principal_id IS DISTINCT FROM 'system:world:' || f.world_id)
     ORDER BY u.scope, u.quantity, u.period
  LOOP
    subject := CASE b.scope WHEN 'world' THEN '' WHEN 'player' THEN f.principal_id ELSE sess END;
    used := 0;
    unknown_at := NULL;
    SELECT * INTO y FROM clockgrove.usage_tallies x
     WHERE x.tenant_id = t AND x.world_id = town.world_id AND x.scope = b.scope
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
      -- A new admission replaces its own source's hold, but each fallback route adds to its step's.
      SELECT coalesce(sum(v.calls), 0) INTO held FROM clockgrove.usage_reservations v
       WHERE v.tenant_id = t AND clockgrove.governing_world(t, v.world_id) = town.world_id AND v.category = cat
         AND v.expires_at > statement_timestamp()
         AND (src = 'run_fallback' OR NOT (v.session_id IS NOT DISTINCT FROM sess AND v.source = src))
         AND CASE b.scope WHEN 'world' THEN true
           WHEN 'player' THEN v.principal_id = f.principal_id ELSE v.session_id = sess END;
    END IF;
    IF used + held + (CASE b.quantity WHEN 'calls' THEN wanted ELSE 1 END) > b.max_quantity THEN why := 'usage_budget_exhausted'; EXIT; END IF;
  END LOOP;
  RETURN why;
END $$;
REVOKE ALL ON FUNCTION clockgrove.usage_budget_refusal(clockgrove.conversation_turn_fibers,text,text,text,integer) FROM PUBLIC;

-- How many of the `most` model calls a job may make its budgets have room for, halving down to `fewest`.
CREATE FUNCTION clockgrove.usage_calls_granted(f clockgrove.conversation_turn_fibers, sp text, src text, fewest integer, most integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  granted integer := most;
BEGIN
  WHILE granted > fewest
    AND clockgrove.usage_budget_refusal(f, sp, 'model_call', src, granted) = 'usage_budget_exhausted' LOOP
    granted := greatest(fewest, granted / 2);
  END LOOP;
  RETURN granted;
END $$;
REVOKE ALL ON FUNCTION clockgrove.usage_calls_granted(clockgrove.conversation_turn_fibers,text,text,integer,integer) FROM PUBLIC;

CREATE FUNCTION clockgrove.admit_usage(t text, sess text, msg text, cat text, res text, src text, preview_provider_withheld boolean DEFAULT false, audit_paired_provider boolean DEFAULT false) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, world_id text, timeline_id text, space_id text, principal_id text, persona_id text, actor_id text, run_id text, resource text, preview_model boolean, budget_snapshots jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE
  f clockgrove.conversation_turn_fibers%ROWTYPE;
  sp text;
  why text := NULL;
  hook clockgrove.usage_admission_hooks%ROWTYPE;
  qualified boolean;
  md text;
  reservation bigint;
BEGIN
  IF cat NOT IN ('model_call', 'tool_call')
     OR src NOT IN ('run_step', 'run_fallback', 'wake_triage', 'moderation_shadow', 'actor_reply_shadow',
       'scene_reference', 'reply_judge')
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
  -- Serialize the selector's admission with cancellation, including before the external hook.
  IF res='memory.selection' AND cat='model_call' AND src='run_step' THEN
    SELECT * INTO f FROM clockgrove.conversation_turn_fibers x
      WHERE x.tenant_id=t AND x.session_id=sess AND x.message_id=msg FOR UPDATE;
    IF NOT FOUND OR f.phase<>'accepted' OR f.memory_selection IS NULL
       OR f.memory_selection ?| ARRAY['selected','dispatched'] THEN
      RAISE EXCEPTION 'memory selection reservation required' USING ERRCODE='42501';
    END IF;
  END IF;
  IF res IS NULL AND cat = 'model_call' AND src IN ('run_step', 'run_fallback') THEN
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
  SELECT m.mode INTO md FROM clockgrove.world_mode(t, f.world_id, f.timeline_id, sp) m;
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
  -- A step starts with no fallback route tried, whatever an attempt before it left held.
  IF cat = 'model_call' AND src = 'run_step' THEN
    DELETE FROM clockgrove.usage_reservations r
     WHERE r.tenant_id = t AND r.session_id = sess AND r.category = cat AND r.source = 'run_fallback';
  END IF;
  budget_snapshots := CASE WHEN why IS NULL
    THEN clockgrove.usage_budget_snapshots(t, f.world_id, cat) ELSE '[]'::jsonb END;
  IF why IS NULL THEN
    why := clockgrove.usage_budget_refusal(f,sp,cat,src);
  END IF;
  SELECT h.* INTO hook FROM clockgrove.usage_admission_hooks h
   WHERE h.tenant_id = t AND (h.world_id, h.timeline_id) =
       (SELECT g.world_id, g.timeline_id FROM clockgrove.governing_scope(t, f.world_id, f.timeline_id) g)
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
      expires_at = EXCLUDED.expires_at,
      calls = CASE WHEN src = 'run_fallback' AND v.expires_at > statement_timestamp()
        THEN v.calls + 1 ELSE 1 END;
  END IF;
  IF why IS NOT NULL THEN hook := NULL; END IF;
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, f.world_id, f.timeline_id, sp, f.principal_id, f.persona_id,
    f.actor_id, f.run_id, res, false, budget_snapshots;
END $$;

-- Admission for a model call outside any conversation turn (`is_space_usage_source`): world mode,
-- budgets, then the space's hook, as admit_usage.
-- Session-scope budgets do not apply. An admitted call holds one reservation, keyed '<src>:<call>',
-- until settle_space_usage adds its usage to the world and player tallies; it writes no usage event.
-- One job that makes several calls is admitted once for them all: for `most` of them, or as many, no
-- fewer than `fewest`, as the budgets leave room for. `calls` says how many it may make.
CREATE FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text, call text, fewest integer DEFAULT 1, most integer DEFAULT 1) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, principal_id text, persona_id text, calls integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
DECLARE
  caller text := clockgrove.runtime_principal_id();
  pers text;
  why text := NULL;
  hook clockgrove.usage_admission_hooks%ROWTYPE;
  qualified boolean;
  md text;
  granted integer := most;
BEGIN
  IF NOT clockgrove.is_space_usage_source(src) OR coalesce(call, '') = ''
     OR fewest IS NULL OR most IS NULL OR fewest < 1 OR most < fewest
     OR NOT clockgrove.has_runtime_context(t)
     OR NOT EXISTS (SELECT 1 FROM clockgrove.timelines x WHERE x.tenant_id = t
       AND x.world_id = w AND x.timeline_id = tl AND x.kind = 'live') THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  -- The world's system principal asks for the world's own calls and its private games' guests, who
  -- are no members; it has no persona.
  IF caller IS DISTINCT FROM 'system:world:' || w THEN
    SELECT m.persona_id INTO pers FROM clockgrove.world_memberships m
     WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = sp
       AND m.principal_id = caller AND clockgrove.membership_in_force(m);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
    END IF;
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, w);
  -- Each call reserves under its own key, so an abandoned one is never replaced: every admission
  -- sweeps up to 32 of the world's expired ones, more than the one row it adds.
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.ctid = ANY (ARRAY(SELECT v.ctid FROM clockgrove.usage_reservations v
     WHERE v.tenant_id = t AND v.world_id = w AND v.category = 'model_call'
       AND clockgrove.is_space_usage_source(v.source) AND v.expires_at <= statement_timestamp() LIMIT 32));
  SELECT m.mode INTO md FROM clockgrove.world_mode(t, w, tl, sp) m;
  IF md IN ('restricted', 'paused') THEN why := 'world_mode_' || md; END IF;
  IF why IS NULL THEN
    -- No session: a NULL session_id leaves session-scope budgets out.
    granted := clockgrove.usage_calls_granted(jsonb_populate_record(
      NULL::clockgrove.conversation_turn_fibers, jsonb_build_object('tenant_id', t, 'world_id', w,
        'timeline_id', tl, 'principal_id', caller, 'session_id', NULL)), sp, src, fewest, most);
    why := clockgrove.usage_budget_refusal(jsonb_populate_record(
      NULL::clockgrove.conversation_turn_fibers, jsonb_build_object('tenant_id', t, 'world_id', w,
        'timeline_id', tl, 'principal_id', caller, 'session_id', NULL)), sp, 'model_call', src, granted);
  END IF;
  SELECT h.* INTO hook FROM clockgrove.usage_admission_hooks h
   WHERE h.tenant_id = t AND (h.world_id, h.timeline_id) =
       (SELECT g.world_id, g.timeline_id FROM clockgrove.governing_scope(t, w, tl) g)
     AND h.space_id = sp AND h.url IS NOT NULL;
  IF FOUND AND why IS NULL THEN
    qualified := EXISTS (
      SELECT 1 FROM clockgrove.world_memberships m
       WHERE m.tenant_id = hook.tenant_id AND m.world_id = hook.world_id
         AND m.timeline_id = hook.timeline_id AND m.space_id = hook.space_id
         AND m.principal_id = hook.principal_id AND clockgrove.membership_in_force(m)
         AND 'runtime:world-inspect' = ANY(m.grants)
         AND clockgrove.usage_webhook_authority(m.roles, m.grants, m.principal_id)
         AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence');
    IF NOT qualified THEN why := 'usage_admission_unavailable'; END IF;
  END IF;
  IF why IS NOT NULL THEN hook := NULL; END IF;
  IF why IS NULL THEN
    -- Held against the world and player budgets until settled, or for five minutes.
    INSERT INTO clockgrove.usage_reservations (tenant_id, session_id, category, source,
      world_id, timeline_id, space_id, principal_id, expires_at, calls)
    VALUES (t, src || ':' || call, 'model_call', src, w, tl, sp, caller,
      statement_timestamp() + interval '300 seconds', granted)
    ON CONFLICT (tenant_id, session_id, category, source) DO NOTHING;
  END IF;
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, caller, pers, CASE WHEN why IS NULL THEN granted ELSE 0 END;
END $$;

-- Settles one admitted call outside any turn, once: releases its hold and adds its calls and tokens
-- to the world and player tallies, as capture_usage_admission does for a usage event. A quantity
-- left NULL is unknown. A call with no hold left (settled, expired or never admitted) adds nothing.
CREATE FUNCTION clockgrove.settle_space_usage(t text, w text, tl text, sp text, src text, call text, c bigint, i bigint, o bigint) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  seen timestamptz := clock_timestamp();
BEGIN
  IF NOT clockgrove.is_space_usage_source(src) OR NOT clockgrove.has_runtime_context(t) THEN
    RAISE EXCEPTION 'usage settlement refused' USING ERRCODE = '42501';
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, w);
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.tenant_id = t AND r.session_id = src || ':' || call
     AND r.category = 'model_call' AND r.source = src AND r.world_id = w
     AND r.timeline_id = tl AND r.space_id = sp AND r.principal_id = caller;
  IF NOT FOUND OR c = 0 THEN RETURN; END IF;
  INSERT INTO clockgrove.usage_tallies AS u (tenant_id, world_id, scope, subject_id, category,
    period, period_start, calls, input_tokens, output_tokens, calls_unknown_at,
    input_tokens_unknown_at, output_tokens_unknown_at)
  SELECT t, clockgrove.governing_world(t, w), b.scope, CASE b.scope WHEN 'world' THEN '' ELSE caller END, 'model_call', b.period,
         CASE b.period WHEN 'day' THEN (statement_timestamp() AT TIME ZONE 'UTC')::date
           ELSE DATE '1970-01-01' END,
         coalesce(c, 0), coalesce(i, 0), coalesce(o, 0),
         CASE WHEN c IS NULL THEN seen END, CASE WHEN i IS NULL THEN seen END,
         CASE WHEN o IS NULL THEN seen END
    FROM (SELECT DISTINCT x.scope, x.period FROM clockgrove.usage_budgets x
           WHERE x.tenant_id = t AND x.world_id = clockgrove.governing_world(t, w) AND x.category = 'model_call'
             AND x.scope <> 'session'
             AND (x.scope <> 'player' OR caller IS DISTINCT FROM 'system:world:' || w)) b
  ON CONFLICT (tenant_id, world_id, scope, subject_id, category, period, period_start)
  DO UPDATE SET calls = u.calls + EXCLUDED.calls,
                input_tokens = u.input_tokens + EXCLUDED.input_tokens,
                output_tokens = u.output_tokens + EXCLUDED.output_tokens,
                calls_unknown_at = coalesce(EXCLUDED.calls_unknown_at, u.calls_unknown_at),
                input_tokens_unknown_at =
                  coalesce(EXCLUDED.input_tokens_unknown_at, u.input_tokens_unknown_at),
                output_tokens_unknown_at =
                  coalesce(EXCLUDED.output_tokens_unknown_at, u.output_tokens_unknown_at);
END $$;

CREATE FUNCTION clockgrove.capture_usage_admission() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  -- Tokens do not apply to a tool, so a tool call adds zero; an absent model quantity is unknown.
  c bigint := (NEW.quantities->>'calls')::bigint;
  i bigint := CASE WHEN NEW.category = 'tool_call' THEN 0
    ELSE (NEW.quantities->>'inputTokens')::bigint END;
  o bigint := CASE WHEN NEW.category = 'tool_call' THEN 0
    ELSE (NEW.quantities->>'outputTokens')::bigint END;
  seen timestamptz := clock_timestamp();
  snapshots jsonb;
  town record;
BEGIN
  SELECT * INTO town FROM clockgrove.governing_scope(NEW.tenant_id, NEW.world_id, NEW.timeline_id);
  PERFORM clockgrove.usage_admission_lock(NEW.tenant_id, NEW.world_id);
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.tenant_id = NEW.tenant_id AND r.session_id = NEW.session_id
     AND r.category = NEW.category AND (r.source = NEW.source
       -- A step's usage counts its fallback route and its reply's judge too.
       OR (r.source IN ('run_fallback', 'reply_judge') AND NEW.source = 'run_step'));
  -- Preview attempts were charged at admission. Their recorded usage belongs to that branch.
  IF NEW.category = 'model_call' AND NOT EXISTS (
    SELECT 1 FROM clockgrove.timelines tl WHERE tl.tenant_id = NEW.tenant_id
      AND tl.world_id = NEW.world_id AND tl.timeline_id = NEW.timeline_id AND tl.kind = 'live'
  ) THEN RETURN NULL; END IF;
  INSERT INTO clockgrove.usage_tallies AS u (tenant_id, world_id, scope, subject_id, category,
    period, period_start, calls, input_tokens, output_tokens, calls_unknown_at,
    input_tokens_unknown_at, output_tokens_unknown_at)
  SELECT NEW.tenant_id, town.world_id, b.scope,
         CASE b.scope WHEN 'world' THEN '' WHEN 'player' THEN NEW.principal_id
           ELSE NEW.session_id END,
         NEW.category, b.period,
         CASE b.period WHEN 'day' THEN (NEW.occurred_at AT TIME ZONE 'UTC')::date
           ELSE DATE '1970-01-01' END,
         coalesce(c, 0), coalesce(i, 0), coalesce(o, 0),
         CASE WHEN c IS NULL THEN seen END, CASE WHEN i IS NULL THEN seen END,
         CASE WHEN o IS NULL THEN seen END
    FROM (SELECT DISTINCT x.scope, x.period FROM clockgrove.usage_budgets x
           WHERE x.tenant_id = NEW.tenant_id AND x.world_id = town.world_id
             AND x.category = NEW.category
             AND (x.scope <> 'session' OR (NEW.session_id IS NOT NULL
               AND x.timeline_id = town.timeline_id AND x.space_id = NEW.space_id))) b
  ON CONFLICT (tenant_id, world_id, scope, subject_id, category, period, period_start)
  DO UPDATE SET calls = u.calls + EXCLUDED.calls,
                input_tokens = u.input_tokens + EXCLUDED.input_tokens,
                output_tokens = u.output_tokens + EXCLUDED.output_tokens,
                calls_unknown_at = coalesce(EXCLUDED.calls_unknown_at, u.calls_unknown_at),
                input_tokens_unknown_at =
                  coalesce(EXCLUDED.input_tokens_unknown_at, u.input_tokens_unknown_at),
                output_tokens_unknown_at =
                  coalesce(EXCLUDED.output_tokens_unknown_at, u.output_tokens_unknown_at);
  IF FOUND THEN
    snapshots := clockgrove.usage_budget_snapshots(NEW.tenant_id, NEW.world_id, NEW.category);
    IF snapshots <> '[]'::jsonb THEN
      -- Only the settling connection receives this notice. Export waits for COMMIT.
      RAISE NOTICE 'usage budgets' USING ERRCODE = 'CGUB1', DETAIL = jsonb_build_object(
        'admission', jsonb_build_object('worldId', NEW.world_id, 'category', NEW.category),
        'budgetSnapshots', snapshots)::text;
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION clockgrove.due_usage_webhooks(lim integer, preview_only boolean DEFAULT false) RETURNS TABLE(tenant_id text, principal_id text, world_id text, timeline_id text, space_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT w.tenant_id, w.principal_id, w.world_id, w.timeline_id, w.space_id
    FROM clockgrove.usage_webhooks AS w LEFT JOIN clockgrove.timelines t USING (tenant_id,world_id,timeline_id)
   WHERE w.url IS NOT NULL AND w.next_attempt_at <= statement_timestamp()
     AND (NOT preview_only OR t.kind IS DISTINCT FROM 'live')
     AND (w.lease_until IS NULL OR w.lease_until <= statement_timestamp())
     -- Only with usage to send: an idle webhook takes no place in the sweep's bound, so the 100
     -- listed per run are webhooks with an event after their cursor.
     AND EXISTS (
       SELECT 1 FROM clockgrove.usage_events AS e
        WHERE e.tenant_id = w.tenant_id AND e.world_id = w.world_id
          AND e.timeline_id = w.timeline_id AND e.space_id = w.space_id
          AND e.sequence > w.delivered_through)
     -- Only while the registrar may still read the usage (`runtime_usage_reader`'s grant and
     -- ceiling) and still holds `runtime:usage-webhook`: a webhook whose registrar lost any of
     -- them is not due, so it never crowds out the rest.
     AND EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id = w.tenant_id AND m.world_id = w.world_id
          AND m.timeline_id = w.timeline_id AND m.space_id = w.space_id
          AND m.principal_id = w.principal_id AND clockgrove.membership_in_force(m)
          AND 'runtime:world-inspect' = ANY(m.grants)
          AND clockgrove.usage_webhook_authority(m.roles, m.grants, m.principal_id)
          AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence')
   ORDER BY w.next_attempt_at
   LIMIT greatest(lim, 0)
$$;

CREATE FUNCTION clockgrove.record_delivery_usage() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  delivery clockgrove.deliveries%ROWTYPE;
  run clockgrove.agent_runs%ROWTYPE;
BEGIN
  SELECT * INTO STRICT delivery FROM clockgrove.deliveries d
   WHERE d.tenant_id = NEW.tenant_id AND d.world_id = NEW.world_id
     AND d.timeline_id = NEW.timeline_id AND d.actor_id = NEW.actor_id
     AND d.principal_id = NEW.principal_id AND d.dedupe_key = NEW.dedupe_key;
  IF delivery.request->'reason'->>'kind' = 'response' THEN
    SELECT * INTO run FROM clockgrove.agent_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.session_id = delivery.session_id
       AND r.input_message_id = delivery.request->'reason'->>'id'
       AND EXISTS (SELECT 1 FROM clockgrove.run_steps s
                    WHERE s.tenant_id = r.tenant_id AND s.run_id = r.run_id
                      AND s.kind = 'commit' AND s.status = 'succeeded')
     ORDER BY r.ended_at DESC NULLS LAST, r.run_id LIMIT 1;
  END IF;
  PERFORM clockgrove.usage_feed_lock(NEW.tenant_id, NEW.world_id, NEW.timeline_id);
  INSERT INTO clockgrove.usage_events (
    tenant_id, event_id, world_id, timeline_id, space_id, category, source, resource, status,
    principal_id, actor_id, session_id, run_id, root_run_id, quantities, occurred_at, world_time
  ) VALUES (
    NEW.tenant_id,
    'delivery:' || encode(sha256(convert_to(jsonb_build_array(
      NEW.world_id, NEW.timeline_id, NEW.actor_id, NEW.principal_id, NEW.dedupe_key)::text,
      'UTF8')), 'hex'),
    NEW.world_id, NEW.timeline_id, NEW.space_id, 'delivery', 'delivery_receipt', NEW.sink,
    'delivered', NEW.principal_id, NEW.actor_id, delivery.session_id, run.run_id, run.root_run_id,
    jsonb_build_object('deliveries', 1), statement_timestamp(),
    clockgrove.usage_world_time(NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.space_id)
  ) ON CONFLICT (tenant_id, event_id) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE FUNCTION clockgrove.record_offer_usage() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE kind text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    kind := 'offer_shown';
  ELSIF OLD.chosen_at IS NULL AND NEW.chosen_at IS NOT NULL THEN
    kind := 'offer_chosen';
  ELSE
    RETURN NULL;
  END IF;
  PERFORM clockgrove.usage_feed_lock(NEW.tenant_id, NEW.world_id, NEW.timeline_id);
  INSERT INTO clockgrove.usage_events (
    tenant_id, event_id, world_id, timeline_id, space_id, category, source, resource, status,
    principal_id, persona_id, actor_id, session_id, quantities, occurred_at, world_time
  ) VALUES (
    NEW.tenant_id,
    clockgrove.offer_event_id(kind, NEW.session_id, NEW.offer_id),
    NEW.world_id, NEW.timeline_id, NEW.space_id, kind, 'offer_presentation', NEW.offer_id,
    CASE kind WHEN 'offer_shown' THEN 'shown' ELSE 'chosen' END, NEW.principal_id,
    NEW.persona_id, NEW.actor_id, NEW.session_id, jsonb_build_object('offers', 1),
    CASE kind WHEN 'offer_shown' THEN NEW.shown_at ELSE NEW.chosen_at END,
    clockgrove.usage_world_time(NEW.tenant_id, NEW.world_id, NEW.timeline_id, NEW.space_id)
  ) ON CONFLICT (tenant_id, event_id) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE FUNCTION clockgrove.record_shadow_usage() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
BEGIN
  IF NEW.record IS NULL OR (TG_OP = 'UPDATE' AND OLD.record IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  PERFORM clockgrove.usage_feed_lock(NEW.tenant_id, NEW.world_id, NEW.timeline_id);
  INSERT INTO clockgrove.usage_events (
    tenant_id, event_id, world_id, timeline_id, space_id, category, source, resource, status,
    principal_id, persona_id, actor_id, session_id, quantities, occurred_at, world_time
  ) VALUES (
    NEW.tenant_id,
    TG_TABLE_NAME || ':' || encode(sha256(convert_to(
      jsonb_build_array(NEW.session_id, NEW.message_id)::text, 'UTF8')), 'hex'),
    NEW.world_id, NEW.timeline_id, NEW.space_id, 'model_call', TG_TABLE_NAME, NEW.record->>'model',
    replace(NEW.record->>'status', '-', '_'), NEW.principal_id,
    (SELECT f.persona_id FROM clockgrove.conversation_turn_fibers f
      WHERE f.tenant_id = NEW.tenant_id AND f.session_id = NEW.session_id
        AND f.message_id = NEW.message_id),
    NEW.actor_id, NEW.session_id, clockgrove.shadow_usage_quantities(NEW.record),
    statement_timestamp(), NEW.simulation_time
  ) ON CONFLICT (tenant_id, event_id) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE FUNCTION clockgrove.record_step_usage() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  run clockgrove.agent_runs%ROWTYPE;
BEGIN
  IF NEW.status = 'running' OR NEW.kind NOT IN ('model_attempt', 'policy_shadow', 'tool_execution')
     OR (TG_OP = 'UPDATE' AND OLD.status <> 'running') THEN
    RETURN NULL;
  END IF;
  SELECT * INTO STRICT run FROM clockgrove.agent_runs
   WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id;
  PERFORM clockgrove.usage_feed_lock(run.tenant_id, run.world_id, run.timeline_id);
  INSERT INTO clockgrove.usage_events (
    tenant_id, event_id, world_id, timeline_id, space_id, category, source, resource, status,
    outcome_code, principal_id, persona_id, actor_id, session_id, run_id, root_run_id, quantities,
    occurred_at, world_time
  ) VALUES (
    NEW.tenant_id, 'run_step:' || NEW.run_id || ':' || NEW.step, run.world_id, run.timeline_id,
    run.space_id,
    CASE WHEN NEW.kind IN ('model_attempt', 'policy_shadow') THEN 'model_call' ELSE 'tool_call' END,
    'run_step', coalesce(NEW.model, NEW.tool),
    CASE WHEN NEW.kind = 'tool_execution' AND NEW.tool_evidence->>'status' IN ('refused', 'simulated')
      THEN NEW.tool_evidence->>'status' ELSE NEW.status END,
    NEW.outcome_code, run.principal_id,
    run.persona_id, run.actor_id, NEW.session_id, NEW.run_id, run.root_run_id,
    CASE WHEN NEW.kind IN ('model_attempt', 'policy_shadow') THEN jsonb_build_object(
        'inputTokens', NEW.input_tokens, 'cachedInputTokens', NEW.cached_input_tokens,
        'cacheWriteInputTokens', NEW.cache_write_input_tokens,
        'outputTokens', NEW.output_tokens, 'reasoningTokens', NEW.reasoning_tokens,
        'calls', NEW.model_calls)
      ELSE jsonb_build_object('calls',
        CASE WHEN NEW.tool_evidence->>'status' IN ('refused', 'simulated') THEN 0 ELSE 1 END)
    END,
    coalesce(NEW.ended_at, statement_timestamp()),
    (SELECT simulation_time FROM clockgrove.partition_states AS p
      WHERE p.tenant_id = run.tenant_id AND p.timeline_id = run.timeline_id
        AND p.partition_id = run.partition_id)
  ) ON CONFLICT (tenant_id, event_id) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE FUNCTION clockgrove.register_usage_admission_hook(t text, w text, tl text, s text, hook_url text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE id text;
BEGIN
  -- Disabling needs the same authority as pointing it somewhere: a hook is a limit on spend, so a
  -- mere reader turning it off would lift the developer's limit.
  IF NOT clockgrove.runtime_usage_reader(t, w, tl, s)
     OR NOT clockgrove.runtime_usage_webhook_registrar(t, w, tl, s) THEN
    RAISE EXCEPTION 'usage admission hook refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO clockgrove.usage_admission_hooks AS h (tenant_id, world_id, timeline_id, space_id,
    principal_id, hook_id, url)
  VALUES (t, w, tl, s, clockgrove.runtime_principal_id(), gen_random_uuid()::text, hook_url)
  ON CONFLICT (tenant_id, world_id, timeline_id, space_id)
  DO UPDATE SET principal_id = EXCLUDED.principal_id, url = EXCLUDED.url,
    updated_at = statement_timestamp()
  RETURNING h.hook_id INTO id;
  RETURN id;
END $$;

CREATE FUNCTION clockgrove.runtime_usage_reader(t text, w text, tl text, s text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT clockgrove.runtime_can_access(t, 'operator_evidence') AND EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
       AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
       AND 'runtime:world-inspect' = ANY(m.grants))
$$;

CREATE FUNCTION clockgrove.runtime_usage_webhook_registrar(t text, w text, tl text, s text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
       AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
       AND clockgrove.usage_webhook_authority(m.roles, m.grants, m.principal_id)
       -- The membership's own ceiling, not only the one the sweep installs as the registrar's: a
       -- registrar whose ceiling lost `operator_evidence` after the due listing has the next
       -- claim refused, as one who lost the grant.
       AND m.privacy_ceiling->'allowedCategories' ? 'operator_evidence')
$$;

CREATE FUNCTION clockgrove.set_usage_budget(t text, w text, tl text, s text, sc text, cat text, qty text, per text, mx bigint) RETURNS TABLE(scope text, category text, quantity text, period text, max_quantity bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
#variable_conflict use_column
BEGIN
  IF NOT clockgrove.runtime_usage_reader(t, w, tl, s) OR NOT EXISTS (
       SELECT 1 FROM clockgrove.world_memberships m
        WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
          AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
          AND 'runtime:world-operate' = ANY(m.grants))
     -- A private world spends within its town's budgets, so they are set there.
     OR clockgrove.governing_world(t, w) <> w THEN
    RAISE EXCEPTION 'usage budget refused' USING ERRCODE = '42501';
  END IF;
  INSERT INTO clockgrove.usage_budgets AS u (tenant_id, world_id, timeline_id, space_id, scope,
    category, quantity, period, max_quantity, principal_id, updated_at)
  VALUES (t, w, tl, s, sc, cat, qty, per, mx, clockgrove.runtime_principal_id(),
    statement_timestamp())
  ON CONFLICT (tenant_id, world_id, timeline_id, space_id, scope, category, quantity, period)
  DO UPDATE SET max_quantity = EXCLUDED.max_quantity, principal_id = EXCLUDED.principal_id,
    updated_at = EXCLUDED.updated_at, acknowledged_at = EXCLUDED.updated_at;
  RETURN QUERY SELECT u.scope, u.category, u.quantity, u.period, u.max_quantity
    FROM clockgrove.usage_budgets u
   WHERE u.tenant_id = t AND u.world_id = w AND u.timeline_id = tl AND u.space_id = s
   ORDER BY u.scope, u.category, u.quantity, u.period;
END $$;

CREATE FUNCTION clockgrove.shadow_usage_quantities(decision jsonb) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $_$
DECLARE
  usage jsonb := CASE WHEN jsonb_typeof(decision->'usage') = 'object' THEN decision->'usage'
    ELSE '{}'::jsonb END;
  counts jsonb := '{}'::jsonb;
  name text;
  value jsonb;
  absent jsonb;
BEGIN
  FOREACH name IN ARRAY ARRAY['calls', 'inputTokens', 'outputTokens'] LOOP
    value := usage->name;
    IF (jsonb_typeof(value) IS DISTINCT FROM 'number' OR value#>>'{}' !~ '^[0-9]+$'
      OR (CASE WHEN value#>>'{}' ~ '^[0-9]+$' THEN (value#>>'{}')::numeric > 9007199254740991
        ELSE false END)
      OR (name = 'calls' AND value NOT IN ('0'::jsonb, '1'::jsonb))) THEN
      value := 'null'::jsonb;
    END IF;
    counts := counts || jsonb_build_object(name, value);
  END LOOP;
  absent := CASE WHEN counts->'calls' = '0'::jsonb THEN '0'::jsonb ELSE 'null'::jsonb END;
  RETURN jsonb_build_object(
    'inputTokens', counts->'inputTokens', 'cachedInputTokens', absent,
    'cacheWriteInputTokens', absent, 'outputTokens', counts->'outputTokens',
    'reasoningTokens', absent, 'calls', counts->'calls');
END;
$_$;

CREATE FUNCTION clockgrove.usage_admission_lock(t text, w text) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('usage-admission:'
    || jsonb_build_array(t, clockgrove.governing_world(t, w))::text, 0));
$$;

-- World and player usage counts across spaces. A session belongs to exactly one space.
-- Rank complete pairs before removing subject and space, so a quieter player cannot
-- replace another's warning and the use always has its own limit.
CREATE FUNCTION clockgrove.usage_budget_snapshots(t text, w text, cat text) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH pairs AS (
    SELECT b.scope, b.quantity, b.period, b.max_quantity,
           coalesce(max(CASE b.quantity WHEN 'calls' THEN x.calls
             WHEN 'inputTokens' THEN x.input_tokens ELSE x.output_tokens END), 0) AS used
      FROM clockgrove.usage_budgets b
      LEFT JOIN clockgrove.usage_tallies x
        ON x.tenant_id = b.tenant_id AND x.world_id = b.world_id AND x.category = b.category
       AND x.scope = b.scope AND x.period = b.period
       AND x.period_start = CASE b.period WHEN 'day'
         THEN (statement_timestamp() AT TIME ZONE 'UTC')::date ELSE DATE '1970-01-01' END
       AND (b.scope <> 'session' OR EXISTS (
         SELECT 1 FROM clockgrove.conversation_sessions s
          WHERE s.tenant_id = b.tenant_id AND s.session_id = x.subject_id
            AND s.timeline_id = b.timeline_id AND s.space_id = b.space_id))
     WHERE b.tenant_id = t AND b.world_id = clockgrove.governing_world(t, w) AND b.category = cat
       AND b.max_quantity IS NOT NULL
     GROUP BY b.scope, b.quantity, b.period, b.max_quantity
  ), peak AS (
    SELECT DISTINCT ON (scope, quantity, period) * FROM pairs
     ORDER BY scope, quantity, period, (max_quantity = 0 AND used > 0) DESC,
              used::numeric / nullif(max_quantity, 0) DESC NULLS LAST, max_quantity
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'scope', scope, 'quantity', quantity, 'period', period,
    'limit', max_quantity::text, 'use', used::text) ORDER BY scope, quantity, period), '[]'::jsonb)
    FROM peak
$$;

CREATE FUNCTION clockgrove.usage_feed_lock(t text, w text, tl text) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('usage-feed:' || jsonb_build_array(t, w, tl)::text, 0))
$$;

CREATE FUNCTION clockgrove.usage_webhook_authority(roles text[], grants text[], p text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT NOT 'actor' = ANY(roles) AND left(p, 7) <> 'system:'
     AND ('runtime:usage-webhook' = ANY(grants) OR 'owner' = ANY(roles))
$$;

CREATE FUNCTION clockgrove.usage_world_time(t text, w text, tl text, s text) RETURNS bigint
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT simulation_time FROM clockgrove.partition_states
   WHERE tenant_id = t AND world_id = w AND timeline_id = tl AND space_id = s
   ORDER BY revision DESC, partition_id LIMIT 1
$$;

CREATE TABLE clockgrove.usage_admission_hooks (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    hook_id text NOT NULL,
    url text,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT usage_admission_hooks_hook_id_check CHECK (((octet_length(hook_id) >= 1) AND (octet_length(hook_id) <= 128))),
    CONSTRAINT usage_admission_hooks_url_check CHECK (((url ~ '^https://'::text) AND (octet_length(url) <= 2048)))
);

ALTER TABLE ONLY clockgrove.usage_admission_hooks FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.usage_budgets (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    scope text NOT NULL,
    category text NOT NULL,
    quantity text NOT NULL,
    period text NOT NULL,
    max_quantity bigint,
    principal_id text NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    acknowledged_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT usage_budgets_category_check CHECK ((category = ANY (ARRAY['model_call'::text, 'tool_call'::text]))),
    CONSTRAINT usage_budgets_check CHECK (((category = 'model_call'::text) OR (quantity = 'calls'::text))),
    CONSTRAINT usage_budgets_max_quantity_check CHECK ((max_quantity >= 0)),
    CONSTRAINT usage_budgets_period_check CHECK ((period = ANY (ARRAY['day'::text, 'total'::text]))),
    CONSTRAINT usage_budgets_quantity_check CHECK ((quantity = ANY (ARRAY['calls'::text, 'inputTokens'::text, 'outputTokens'::text]))),
    CONSTRAINT usage_budgets_scope_check CHECK ((scope = ANY (ARRAY['world'::text, 'player'::text, 'session'::text])))
);

ALTER TABLE ONLY clockgrove.usage_budgets FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.usage_events (
    tenant_id text NOT NULL,
    event_id text NOT NULL,
    sequence bigint NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    category text NOT NULL,
    source text NOT NULL,
    resource text,
    status text NOT NULL,
    outcome_code text,
    principal_id text NOT NULL,
    persona_id text,
    actor_id text NOT NULL,
    session_id text NOT NULL,
    run_id text,
    root_run_id text,
    quantities jsonb NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    world_time bigint,
    recorded_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT usage_events_category_check CHECK ((category = ANY (ARRAY['model_call'::text, 'tool_call'::text, 'delivery'::text, 'offer_shown'::text, 'offer_chosen'::text]))),
    CONSTRAINT usage_events_event_id_check CHECK (((octet_length(event_id) >= 1) AND (octet_length(event_id) <= 2200))),
    CONSTRAINT usage_events_occurred_at_check CHECK (isfinite(occurred_at)),
    CONSTRAINT usage_events_outcome_code_check CHECK ((outcome_code ~ '^[a-z_]{1,64}$'::text)),
    CONSTRAINT usage_events_quantities_check CHECK ((jsonb_typeof(quantities) = 'object'::text)),
    CONSTRAINT usage_events_resource_check CHECK (((octet_length(resource) >= 1) AND (octet_length(resource) <= 4096))),
    CONSTRAINT usage_events_source_check CHECK ((source = ANY (ARRAY['run_step'::text, 'delivery_receipt'::text, 'wake_triage'::text, 'moderation_shadow'::text, 'offer_presentation'::text, 'actor_reply_shadow'::text, 'scene_reference'::text]))),
    CONSTRAINT usage_events_status_check CHECK ((status ~ '^[a-z_]{1,64}$'::text))
);

ALTER TABLE ONLY clockgrove.usage_events FORCE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.usage_events ALTER COLUMN sequence ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME clockgrove.usage_events_sequence_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE clockgrove.usage_reservations (
    tenant_id text NOT NULL,
    session_id text NOT NULL,
    category text NOT NULL,
    source text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    calls integer DEFAULT 1 NOT NULL,
    referee_ceiling_microusd bigint,
    CONSTRAINT usage_reservations_category_check CHECK ((category = ANY (ARRAY['model_call'::text, 'tool_call'::text]))),
    CONSTRAINT usage_reservations_source_check CHECK (source IN ('run_step', 'run_fallback', 'wake_triage', 'moderation_shadow', 'scene_reference', 'reply_judge') OR clockgrove.is_space_usage_source(source))
);

ALTER TABLE ONLY clockgrove.usage_reservations FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.usage_tallies (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    scope text NOT NULL,
    subject_id text NOT NULL,
    category text NOT NULL,
    period text NOT NULL,
    period_start date NOT NULL,
    calls bigint NOT NULL,
    input_tokens bigint NOT NULL,
    output_tokens bigint NOT NULL,
    calls_unknown_at timestamp with time zone,
    input_tokens_unknown_at timestamp with time zone,
    output_tokens_unknown_at timestamp with time zone,
    CONSTRAINT usage_tallies_calls_check CHECK ((calls >= 0)),
    CONSTRAINT usage_tallies_category_check CHECK ((category = ANY (ARRAY['model_call'::text, 'tool_call'::text]))),
    CONSTRAINT usage_tallies_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT usage_tallies_output_tokens_check CHECK ((output_tokens >= 0)),
    CONSTRAINT usage_tallies_period_check CHECK ((period = ANY (ARRAY['day'::text, 'total'::text]))),
    CONSTRAINT usage_tallies_scope_check CHECK ((scope = ANY (ARRAY['world'::text, 'player'::text, 'session'::text])))
);

ALTER TABLE ONLY clockgrove.usage_tallies FORCE ROW LEVEL SECURITY;

CREATE TABLE clockgrove.usage_webhooks (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    principal_id text NOT NULL,
    webhook_id text NOT NULL,
    url text,
    delivered_through bigint DEFAULT 0 NOT NULL,
    retry_through bigint,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    lease_until timestamp with time zone,
    last_status text,
    preview_receipt jsonb,
    created_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT statement_timestamp() NOT NULL,
    CONSTRAINT usage_webhooks_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT usage_webhooks_check CHECK ((retry_through > delivered_through)),
    CONSTRAINT usage_webhooks_delivered_through_check CHECK ((delivered_through >= 0)),
    CONSTRAINT usage_webhooks_last_status_check CHECK ((last_status ~ '^[a-z0-9_]{1,64}$'::text)),
    CONSTRAINT usage_webhooks_url_check CHECK (((url ~ '^https://'::text) AND (octet_length(url) <= 2048))),
    CONSTRAINT usage_webhooks_webhook_id_check CHECK (((octet_length(webhook_id) >= 1) AND (octet_length(webhook_id) <= 128)))
);

ALTER TABLE ONLY clockgrove.usage_webhooks FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY clockgrove.usage_admission_hooks
    ADD CONSTRAINT usage_admission_hooks_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, space_id);

ALTER TABLE ONLY clockgrove.usage_admission_hooks
    ADD CONSTRAINT usage_admission_hooks_tenant_id_hook_id_key UNIQUE (tenant_id, hook_id);

ALTER TABLE ONLY clockgrove.usage_budgets
    ADD CONSTRAINT usage_budgets_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, space_id, scope, category, quantity, period);

ALTER TABLE ONLY clockgrove.usage_events
    ADD CONSTRAINT usage_events_pkey PRIMARY KEY (tenant_id, event_id);

ALTER TABLE ONLY clockgrove.usage_events
    ADD CONSTRAINT usage_events_sequence_key UNIQUE (sequence);

ALTER TABLE ONLY clockgrove.usage_reservations
    ADD CONSTRAINT usage_reservations_pkey PRIMARY KEY (tenant_id, session_id, category, source);

ALTER TABLE ONLY clockgrove.usage_tallies
    ADD CONSTRAINT usage_tallies_pkey PRIMARY KEY (tenant_id, world_id, scope, subject_id, category, period, period_start);

ALTER TABLE ONLY clockgrove.usage_webhooks
    ADD CONSTRAINT usage_webhooks_pkey PRIMARY KEY (tenant_id, world_id, timeline_id, space_id, principal_id);

ALTER TABLE ONLY clockgrove.usage_webhooks
    ADD CONSTRAINT usage_webhooks_tenant_id_webhook_id_key UNIQUE (tenant_id, webhook_id);

CREATE INDEX usage_events_feed ON clockgrove.usage_events USING btree (tenant_id, world_id, timeline_id, sequence);

CREATE INDEX usage_events_player ON clockgrove.usage_events USING btree (tenant_id, world_id, timeline_id, principal_id, occurred_at);

CREATE INDEX usage_events_space_feed ON clockgrove.usage_events USING btree (tenant_id, world_id, timeline_id, space_id, sequence);

CREATE INDEX usage_reservations_world ON clockgrove.usage_reservations USING btree (tenant_id, world_id, category);

CREATE INDEX usage_tallies_period ON clockgrove.usage_tallies USING btree (tenant_id, world_id, category, scope, period, period_start);

CREATE CONSTRAINT TRIGGER actor_reply_shadow_usage AFTER INSERT ON clockgrove.actor_reply_shadow DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.record_shadow_usage();

CREATE CONSTRAINT TRIGGER delivery_sink_receipts_usage AFTER INSERT ON clockgrove.delivery_sink_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.record_delivery_usage();

CREATE CONSTRAINT TRIGGER moderation_shadow_usage AFTER INSERT OR UPDATE OF record ON clockgrove.moderation_shadow DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.record_shadow_usage();

CREATE CONSTRAINT TRIGGER offer_presentations_usage AFTER INSERT OR UPDATE OF chosen_at ON clockgrove.offer_presentations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.record_offer_usage();

CREATE CONSTRAINT TRIGGER run_steps_usage AFTER INSERT OR UPDATE OF status ON clockgrove.run_steps DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.record_step_usage();

CREATE TRIGGER usage_admission_hooks_no_delete BEFORE DELETE ON clockgrove.usage_admission_hooks FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER usage_admission_hooks_no_truncate BEFORE TRUNCATE ON clockgrove.usage_admission_hooks FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER usage_budgets_no_delete BEFORE DELETE ON clockgrove.usage_budgets FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER usage_budgets_no_truncate BEFORE TRUNCATE ON clockgrove.usage_budgets FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER usage_events_capture_admission AFTER INSERT ON clockgrove.usage_events FOR EACH ROW WHEN ((new.category = ANY (ARRAY['model_call'::text, 'tool_call'::text]))) EXECUTE FUNCTION clockgrove.capture_usage_admission();

CREATE TRIGGER usage_events_no_truncate BEFORE TRUNCATE ON clockgrove.usage_events FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER usage_events_no_update_delete BEFORE DELETE OR UPDATE ON clockgrove.usage_events FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER usage_webhooks_no_delete BEFORE DELETE ON clockgrove.usage_webhooks FOR EACH ROW EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE TRIGGER usage_webhooks_no_truncate BEFORE TRUNCATE ON clockgrove.usage_webhooks FOR EACH STATEMENT EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE CONSTRAINT TRIGGER wake_triage_usage AFTER INSERT OR UPDATE OF record ON clockgrove.wake_triage DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION clockgrove.record_shadow_usage();

ALTER TABLE ONLY clockgrove.usage_admission_hooks
    ADD CONSTRAINT usage_admission_hooks_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.usage_budgets
    ADD CONSTRAINT usage_budgets_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.usage_events
    ADD CONSTRAINT usage_events_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE ONLY clockgrove.usage_tallies
    ADD CONSTRAINT usage_tallies_tenant_id_world_id_fkey FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id);

ALTER TABLE ONLY clockgrove.usage_webhooks
    ADD CONSTRAINT usage_webhooks_tenant_id_world_id_timeline_id_fkey FOREIGN KEY (tenant_id, world_id, timeline_id) REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id);

ALTER TABLE clockgrove.usage_admission_hooks ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.usage_budgets ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.usage_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY usage_reader ON clockgrove.usage_events FOR SELECT USING (clockgrove.runtime_usage_reader(tenant_id, world_id, timeline_id, space_id));

ALTER TABLE clockgrove.usage_reservations ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.usage_tallies ENABLE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.usage_webhooks ENABLE ROW LEVEL SECURITY;

CREATE POLICY usage_webhooks_registrar_insert ON clockgrove.usage_webhooks FOR INSERT WITH CHECK ((clockgrove.runtime_usage_reader(tenant_id, world_id, timeline_id, space_id) AND (principal_id = clockgrove.runtime_principal_id()) AND ((url IS NULL) OR clockgrove.runtime_usage_webhook_registrar(tenant_id, world_id, timeline_id, space_id))));

CREATE POLICY usage_webhooks_registrar_select ON clockgrove.usage_webhooks FOR SELECT USING ((clockgrove.runtime_usage_reader(tenant_id, world_id, timeline_id, space_id) AND (principal_id = clockgrove.runtime_principal_id())));

CREATE POLICY usage_webhooks_registrar_update ON clockgrove.usage_webhooks FOR UPDATE USING ((clockgrove.runtime_usage_reader(tenant_id, world_id, timeline_id, space_id) AND (principal_id = clockgrove.runtime_principal_id()))) WITH CHECK ((clockgrove.runtime_usage_reader(tenant_id, world_id, timeline_id, space_id) AND (principal_id = clockgrove.runtime_principal_id()) AND ((url IS NULL) OR clockgrove.runtime_usage_webhook_registrar(tenant_id, world_id, timeline_id, space_id))));

REVOKE ALL ON FUNCTION clockgrove.admit_usage(t text, sess text, msg text, cat text, res text, src text, preview_provider_withheld boolean, audit_paired_provider boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.admit_usage(t text, sess text, msg text, cat text, res text, src text, preview_provider_withheld boolean, audit_paired_provider boolean) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text, call text, fewest integer, most integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text, call text, fewest integer, most integer) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.settle_space_usage(t text, w text, tl text, sp text, src text, call text, c bigint, i bigint, o bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.settle_space_usage(t text, w text, tl text, sp text, src text, call text, c bigint, i bigint, o bigint) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.capture_usage_admission() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.due_usage_webhooks(integer,boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.due_usage_webhooks(integer,boolean) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.record_delivery_usage() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.record_offer_usage() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.record_shadow_usage() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.record_step_usage() FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.register_usage_admission_hook(t text, w text, tl text, s text, hook_url text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.register_usage_admission_hook(t text, w text, tl text, s text, hook_url text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_usage_reader(t text, w text, tl text, s text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_usage_reader(t text, w text, tl text, s text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.runtime_usage_webhook_registrar(t text, w text, tl text, s text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.runtime_usage_webhook_registrar(t text, w text, tl text, s text) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.set_usage_budget(t text, w text, tl text, s text, sc text, cat text, qty text, per text, mx bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.set_usage_budget(t text, w text, tl text, s text, sc text, cat text, qty text, per text, mx bigint) TO clockgrove_runtime;

REVOKE ALL ON FUNCTION clockgrove.shadow_usage_quantities(decision jsonb) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.usage_admission_lock(t text, w text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.usage_budget_snapshots(t text, w text, cat text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.usage_feed_lock(t text, w text, tl text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.usage_webhook_authority(roles text[], grants text[], p text) FROM PUBLIC;

REVOKE ALL ON FUNCTION clockgrove.usage_world_time(t text, w text, tl text, s text) FROM PUBLIC;

GRANT SELECT ON TABLE clockgrove.usage_events TO clockgrove_runtime;

GRANT SELECT,INSERT ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(url) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(delivered_through) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(retry_through) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(attempts) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(next_attempt_at) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(lease_until) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(last_status) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(preview_receipt) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;

GRANT UPDATE(updated_at) ON TABLE clockgrove.usage_webhooks TO clockgrove_runtime;
