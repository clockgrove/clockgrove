-- A call outside any session is held to no session budget; the personal-details judge's call holds
-- a reservation and settles its usage into the tallies.
CREATE OR REPLACE FUNCTION clockgrove.usage_budget_refusal(f clockgrove.conversation_turn_fibers, sp text, cat text, src text) RETURNS text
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
BEGIN
  FOR b IN
    SELECT u.scope, u.quantity, u.period, u.max_quantity, u.acknowledged_at
      FROM clockgrove.usage_budgets u
     WHERE u.tenant_id = t AND u.world_id = f.world_id AND u.timeline_id = f.timeline_id
       AND u.space_id = sp AND u.category = cat AND u.max_quantity IS NOT NULL
       -- A call outside any session (sess NULL) is not held to a session's budget.
       AND (u.scope <> 'session' OR sess IS NOT NULL)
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
         AND NOT (v.session_id IS NOT DISTINCT FROM sess AND v.source = src)
         AND CASE b.scope WHEN 'world' THEN true
           WHEN 'player' THEN v.principal_id = f.principal_id ELSE v.session_id = sess END;
    END IF;
    IF used + held + 1 > b.max_quantity THEN why := 'usage_budget_exhausted'; EXIT; END IF;
  END LOOP;
  RETURN why;
END $$;

ALTER TABLE clockgrove.usage_reservations DROP CONSTRAINT usage_reservations_source_check;
ALTER TABLE clockgrove.usage_reservations ADD CONSTRAINT usage_reservations_source_check CHECK ((source = ANY (ARRAY['run_step'::text, 'wake_triage'::text, 'moderation_shadow'::text, 'scene_reference'::text, 'personal_details'::text])));

-- Admission for a model call outside any conversation turn (the personal-details judge): world mode,
-- budgets, then the space's hook, as admit_usage. Session-scope budgets do not apply. An admitted
-- call holds one reservation, keyed 'personal_details:<call>', until settle_space_usage adds its
-- usage to the world and player tallies; it writes no usage event.
CREATE FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text, call text) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, principal_id text, persona_id text)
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
BEGIN
  IF src IS DISTINCT FROM 'personal_details' OR coalesce(call, '') = ''
     OR NOT clockgrove.has_runtime_context(t)
     OR NOT EXISTS (SELECT 1 FROM clockgrove.timelines x WHERE x.tenant_id = t
       AND x.world_id = w AND x.timeline_id = tl AND x.kind = 'live') THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  SELECT m.persona_id INTO pers FROM clockgrove.world_memberships m
   WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = sp
     AND m.principal_id = caller AND clockgrove.membership_in_force(m);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'usage admission refused' USING ERRCODE = '42501';
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, w);
  SELECT m.mode INTO md FROM clockgrove.world_modes m
   WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = sp;
  IF md IN ('restricted', 'paused') THEN why := 'world_mode_' || md; END IF;
  IF why IS NULL THEN
    -- No session: a NULL session_id leaves session-scope budgets out.
    why := clockgrove.usage_budget_refusal(jsonb_populate_record(
      NULL::clockgrove.conversation_turn_fibers, jsonb_build_object('tenant_id', t, 'world_id', w,
        'timeline_id', tl, 'principal_id', caller, 'session_id', NULL)), sp, 'model_call', src);
  END IF;
  SELECT h.* INTO hook FROM clockgrove.usage_admission_hooks h
   WHERE h.tenant_id = t AND h.world_id = w AND h.timeline_id = tl AND h.space_id = sp
     AND h.url IS NOT NULL;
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
      world_id, timeline_id, space_id, principal_id, expires_at)
    VALUES (t, 'personal_details:' || call, 'model_call', src, w, tl, sp, caller,
      statement_timestamp() + interval '300 seconds')
    ON CONFLICT (tenant_id, session_id, category, source) DO NOTHING;
  END IF;
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, caller, pers;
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
  IF src IS DISTINCT FROM 'personal_details' OR NOT clockgrove.has_runtime_context(t) THEN
    RAISE EXCEPTION 'usage settlement refused' USING ERRCODE = '42501';
  END IF;
  PERFORM clockgrove.usage_admission_lock(t, w);
  DELETE FROM clockgrove.usage_reservations r
   WHERE r.tenant_id = t AND r.session_id = 'personal_details:' || call
     AND r.category = 'model_call' AND r.source = src AND r.world_id = w
     AND r.timeline_id = tl AND r.space_id = sp AND r.principal_id = caller;
  IF NOT FOUND OR c = 0 THEN RETURN; END IF;
  INSERT INTO clockgrove.usage_tallies AS u (tenant_id, world_id, scope, subject_id, category,
    period, period_start, calls, input_tokens, output_tokens, calls_unknown_at,
    input_tokens_unknown_at, output_tokens_unknown_at)
  SELECT t, w, b.scope, CASE b.scope WHEN 'world' THEN '' ELSE caller END, 'model_call', b.period,
         CASE b.period WHEN 'day' THEN (statement_timestamp() AT TIME ZONE 'UTC')::date
           ELSE DATE '1970-01-01' END,
         coalesce(c, 0), coalesce(i, 0), coalesce(o, 0),
         CASE WHEN c IS NULL THEN seen END, CASE WHEN i IS NULL THEN seen END,
         CASE WHEN o IS NULL THEN seen END
    FROM (SELECT DISTINCT x.scope, x.period FROM clockgrove.usage_budgets x
           WHERE x.tenant_id = t AND x.world_id = w AND x.category = 'model_call'
             AND x.scope <> 'session') b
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

REVOKE ALL ON FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text, call text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text, call text) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.settle_space_usage(t text, w text, tl text, sp text, src text, call text, c bigint, i bigint, o bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.settle_space_usage(t text, w text, tl text, sp text, src text, call text, c bigint, i bigint, o bigint) TO clockgrove_runtime;
