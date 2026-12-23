-- The personal-details judge's call for a private game's guest, who is no world member, is admitted
-- as the world's system principal (#1939).
CREATE OR REPLACE FUNCTION clockgrove.admit_space_usage(t text, w text, tl text, sp text, src text, call text) RETURNS TABLE(decision text, cause text, hook_id text, hook_url text, principal_id text, persona_id text)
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
  -- The world's system principal asks for its private games' guests, who are no members; it has
  -- no persona.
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
       AND v.source = 'personal_details' AND v.expires_at <= statement_timestamp() LIMIT 32));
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
