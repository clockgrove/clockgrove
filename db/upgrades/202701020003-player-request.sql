-- Only the authenticated session can name the subject.
CREATE FUNCTION clockgrove.request_player_erasure(t text, town text, confirmation jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  player text := clockgrove.runtime_principal_id();
  subjects text[];
  prompt jsonb;
  work uuid;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE
    OR current_setting('app.caller_kind',true) IS DISTINCT FROM 'person'
    OR current_setting('app.authentication_method',true) IS DISTINCT FROM 'issuer-token'
    OR player LIKE 'guest:%' OR player LIKE 'system:%' THEN
    RAISE EXCEPTION 'Sign in as a player to request erasure.' USING ERRCODE='42501';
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

  -- Do not ask for irreversible consent on a family we cannot retire.
  -- Retirement checks again under lock in case a private world was born.
  IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds k
             WHERE k.tenant_id=t AND k.world_id=town) THEN
    RAISE EXCEPTION 'Request player erasure in the town that started this world.'
      USING ERRCODE='CG067';
  END IF;
  IF EXISTS (SELECT FROM clockgrove.worlds h
             WHERE h.tenant_id=t AND NOT h.encrypted_player_journal
               AND (h.world_id=town OR h.world_id IN (
                 SELECT k.world_id FROM clockgrove_birth.kept_worlds k
                 WHERE k.tenant_id=t AND k.town_world_id=town))) THEN
    RAISE EXCEPTION 'This world or one of its private worlds predates player erasure. Its owner can recreate it to support erasure.'
      USING ERRCODE='CG066';
  END IF;

  -- Reject a stale prompt after an account switch. The binding is never
  -- persisted or used to select a principal.
  prompt := jsonb_build_object('worldId',town,
    'binding',encode(sha256(convert_to(jsonb_build_array(t,town,player)::text,'UTF8')),'hex'),
    'question','Erase my data from ' || town || ' and its private worlds? This cannot be undone.');
  IF confirmation IS NULL THEN RETURN prompt; END IF;
  IF confirmation <> prompt THEN
    RAISE EXCEPTION 'Confirm erasure with the exact question for this world.' USING ERRCODE='22023';
  END IF;
  work := clockgrove.begin_player_erasure(t,town,player);
  RETURN jsonb_build_object('pending',work);
END $$;
REVOKE ALL ON FUNCTION clockgrove.request_player_erasure(text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.request_player_erasure(text,text,jsonb) TO clockgrove_runtime;
