ALTER TABLE clockgrove_birth.kept_worlds
  ADD COLUMN surrendered boolean NOT NULL DEFAULT false,
  ADD COLUMN proposal jsonb;

CREATE FUNCTION clockgrove.my_kept_worlds(t text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT ARRAY(SELECT k.world_id FROM clockgrove_birth.kept_worlds k
    WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t
      AND k.person_id = clockgrove.runtime_principal_id() AND NOT k.surrendered
    ORDER BY k.world_id COLLATE "C")
$$;
REVOKE ALL ON FUNCTION clockgrove.my_kept_worlds(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.my_kept_worlds(text) TO clockgrove_runtime;

-- Only the keeper can open or complete a proposal. Each player gets their own
-- confirmation, bound to the proposal and the play it would erase.
CREATE FUNCTION clockgrove.change_kept_world(t text, town text, w text, action text, confirmation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text := clockgrove.runtime_principal_id();
  kept clockgrove_birth.kept_worlds;
  tl text;
  players text[];
  progress jsonb;
  ballot jsonb;
  ticket text;
  result jsonb;
  restart_case text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR action IS NULL OR action NOT IN ('restart','give-up')
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
      WHERE (m.tenant_id,m.world_id,m.principal_id) = (t,town,who)
        AND l.kind = 'live' AND l.state = 'active' AND clockgrove.membership_in_force(m)
        AND NOT ('actor' = ANY(m.roles))
        AND ('runtime:world-command' = ANY(m.grants)
          OR (action = 'give-up' AND 'runtime:private-world-entry' = ANY(m.grants))))
  THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('kept-worlds/' || t || '/' || who, 2164));
  -- The replacement owns the receipt, so expiry of the source cannot strand a retry.
  IF action = 'restart' AND confirmation IS NOT NULL THEN
    restart_case := 'world-restart:' || encode(sha256(convert_to(jsonb_build_array(w,confirmation)::text,'UTF8')), 'hex');
    IF EXISTS (SELECT FROM clockgrove_birth.provisioning_cases c
      JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
      WHERE (c.tenant_id,c.case_id,k.town_world_id,k.person_id) = (t,restart_case,town,who)
        AND NOT k.surrendered FOR UPDATE OF k) THEN
      RETURN jsonb_build_object('status','restarted','caseId',restart_case);
    END IF;
  END IF;
  SELECT l.timeline_id INTO tl FROM clockgrove.timelines l
    WHERE (l.tenant_id,l.world_id) = (t,w) AND l.kind = 'live' AND l.state = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('undo/' || t || '/' || tl, 2172));
  SELECT * INTO kept FROM clockgrove_birth.kept_worlds k
    WHERE (k.tenant_id,k.town_world_id,k.world_id) = (t,town,w) AND NOT k.surrendered FOR UPDATE;
  IF NOT FOUND OR (action = 'give-up' AND who <> kept.person_id) THEN RETURN NULL; END IF;
  PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id,p.world_id) = (t,w)
    ORDER BY p.timeline_id,p.partition_id FOR UPDATE;
  SELECT array_agg(DISTINCT m.principal_id ORDER BY m.principal_id) INTO players
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id) = (t,w,tl)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command' = ANY(m.grants)
      AND NOT ('actor' = ANY(m.roles)) AND m.principal_id NOT LIKE 'system:%'
      AND (m.principal_id = kept.person_id OR NOT ('owner' = ANY(m.roles)) OR kept.entry <> 'anyone'
        OR EXISTS (SELECT FROM clockgrove.authority_decisions d WHERE (d.tenant_id,d.world_id) = (t,w)
          AND d.outcome = 'allow' AND d.inputs ->> 'principalId' = m.principal_id));
  IF (who = ANY(players)) IS NOT TRUE THEN RETURN NULL; END IF;
  -- Only acts by the players change the question. Clock work can continue.
  SELECT jsonb_build_array(players, count(*),
    (SELECT count(*) FROM clockgrove.conversation_turn_fibers f
      WHERE (f.tenant_id,f.world_id,f.timeline_id) = (t,w,tl) AND f.principal_id = ANY(players)))
    INTO progress FROM clockgrove.authority_decisions d
    WHERE (d.tenant_id,d.world_id) = (t,w) AND d.outcome = 'allow'
      AND d.inputs ->> 'principalId' = ANY(players);
  ballot := kept.proposal;
  IF confirmation IS NULL THEN
    IF who = kept.person_id THEN
      ballot := jsonb_build_object('action',action,'progress',progress,'tickets','{}'::jsonb,'yes','{}'::jsonb);
    ELSIF ballot ->> 'action' IS DISTINCT FROM action OR ballot -> 'progress' IS DISTINCT FROM progress THEN
      RETURN NULL;
    END IF;
    ticket := gen_random_uuid()::text;
    UPDATE clockgrove_birth.kept_worlds SET proposal = jsonb_set(ballot, ARRAY['tickets',who], to_jsonb(ticket))
      WHERE (tenant_id,world_id) = (t,w);
    RETURN jsonb_build_object('status','confirm','confirmation',ticket);
  END IF;
  IF ballot ->> 'action' IS DISTINCT FROM action OR ballot -> 'progress' IS DISTINCT FROM progress
    OR ballot -> 'tickets' ->> who IS DISTINCT FROM confirmation THEN RETURN NULL; END IF;
  IF who <> kept.person_id THEN
    ballot := jsonb_set(ballot, '{tickets}', (ballot -> 'tickets') - who);
    UPDATE clockgrove_birth.kept_worlds SET proposal = jsonb_set(ballot, ARRAY['yes',who], 'true')
      WHERE (tenant_id,world_id) = (t,w);
    RETURN '{"status":"agreed"}';
  END IF;
  IF action = 'restart' AND NOT (ballot -> 'yes' ?& array_remove(players,who)) THEN
    RETURN '{"status":"waiting"}';
  END IF;
  IF action = 'give-up' THEN
    result := '{"status":"given-up"}';
  ELSE
    SELECT jsonb_build_object('status',action,'caseId',restart_case,'entry',kept.entry,'clock',b.clock_policy,'hash',b.content_hash)
      INTO STRICT result FROM clockgrove_birth.world_birth_states b
      WHERE (b.tenant_id,b.world_id,b.timeline_id) = (t,w,tl);
  END IF;
  -- Expiry retains moderation evidence and owns all physical deletion.
  UPDATE clockgrove_birth.kept_worlds SET surrendered = true, proposal = NULL WHERE (tenant_id,world_id) = (t,w);
  UPDATE clockgrove.worlds SET lifecycle_status = 'archived' WHERE (tenant_id,world_id) = (t,w);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION clockgrove.change_kept_world(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.change_kept_world(text,text,text,text,text) TO clockgrove_runtime;
