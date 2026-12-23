-- Admission for a model call outside any conversation turn (the personal-details judge): world mode,
-- budgets, then the space's hook, as admit_usage. It reserves nothing and writes no usage event; the
-- call's cost stays in feature_model_calls. Session-scope budgets find no tally or hold for ''.
CREATE FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, principal_id text, persona_id text)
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
  IF src IS DISTINCT FROM 'personal_details' OR NOT clockgrove.has_runtime_context(t)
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
    -- No session: session-scope budgets find no tally or hold for ''.
    why := clockgrove.usage_budget_refusal(jsonb_populate_record(
      NULL::clockgrove.conversation_turn_fibers, jsonb_build_object('tenant_id', t, 'world_id', w,
        'timeline_id', tl, 'principal_id', caller, 'session_id', '')), sp, 'model_call', src);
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
  RETURN QUERY SELECT CASE WHEN why IS NULL THEN 'admitted' ELSE 'refused' END, why,
    hook.hook_id, hook.url, caller, pers;
END $$;

REVOKE ALL ON FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text) TO clockgrove_runtime;
