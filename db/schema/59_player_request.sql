-- Privileged request boundary. Caller identity comes from the verified session,
-- never from the proposed subject or the echoed confirmation.
CREATE FUNCTION clockgrove.request_player_erasure(t text, town text, player text, confirmation jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  subjects text[];
  prompt jsonb;
  work uuid;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE
    OR current_setting('app.caller_kind',true) IS DISTINCT FROM 'person'
    OR current_setting('app.authentication_method',true) IS DISTINCT FROM 'issuer-token'
    OR caller LIKE 'guest:%' OR caller LIKE 'system:%'
    OR player IS NULL OR player='' OR player LIKE 'system:%' THEN
    RAISE EXCEPTION 'Player erasure refused' USING ERRCODE='42501';
  END IF;

  IF caller <> player THEN
    PERFORM FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
      WHERE m.tenant_id=t AND m.world_id=town AND m.principal_id=caller
        AND l.kind='live' AND l.state='active' AND l.retired_at IS NULL
        AND clockgrove.membership_in_force(m) AND 'owner'=ANY(m.roles)
        AND NOT ('actor'=ANY(m.roles)) AND 'runtime:world-command'=ANY(m.grants)
      FOR SHARE OF m,l;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Player erasure refused' USING ERRCODE='42501';
    END IF;
  END IF;

  -- A former player can still ask. No access is derived from this history.
  subjects := clockgrove.visitor_principals(t,town,player);
  IF NOT EXISTS (
      SELECT FROM clockgrove.world_memberships history
      WHERE history.tenant_id=t AND history.principal_id=ANY(subjects)
        AND NOT ('actor'=ANY(history.roles))
        AND (history.world_id=town OR history.world_id IN (
          SELECT k.world_id FROM clockgrove_birth.kept_worlds k
          WHERE k.tenant_id=t AND k.town_world_id=town)))
    AND NOT EXISTS (SELECT FROM clockgrove.pending_player_erasures e
      WHERE e.tenant_id=t AND e.world_id=town AND player IN (e.principal_id,e.linked_id)) THEN
    RAISE EXCEPTION 'Player erasure refused' USING ERRCODE='42501';
  END IF;

  prompt := jsonb_build_object('worldId',town,'playerId',player,
    'question','Erase this player from ' || town || ' and its private worlds?');
  IF confirmation IS NULL THEN RETURN prompt; END IF;
  IF confirmation <> prompt THEN
    RAISE EXCEPTION 'Confirm one player and world' USING ERRCODE='22023';
  END IF;
  work := clockgrove.begin_player_erasure(t,town,player);
  RETURN jsonb_build_object('pending',work);
END $$;
REVOKE ALL ON FUNCTION clockgrove.request_player_erasure(text,text,text,jsonb) FROM PUBLIC;
