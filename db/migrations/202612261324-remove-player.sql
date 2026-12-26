CREATE OR REPLACE FUNCTION clockgrove.enter_world(t text, asked text, words text)
RETURNS TABLE(entered_world_id text, entered_timeline_id text, entered_space_id text, entered_as text, world_entry text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  invited clockgrove_birth.world_invitations;
  kept clockgrove_birth.kept_worlds;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN
    RAISE EXCEPTION 'world entry refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO invited FROM clockgrove_birth.world_invitations i WHERE i.tenant_id = t AND i.digest = words;
  -- The row lock holds the world against its expiry until the caller is in.
  SELECT * INTO kept FROM clockgrove_birth.kept_worlds k
   WHERE k.tenant_id = t AND k.world_id = coalesce(invited.world_id, asked) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  -- Recheck the invitation after waiting for any concurrent replacement or removal.
  IF words IS NOT NULL AND NOT EXISTS (
    SELECT FROM clockgrove_birth.world_invitations i
     WHERE i.tenant_id = t AND i.world_id = kept.world_id AND i.digest = words
  ) THEN RETURN; END IF;
  IF invited.kind = 'play' THEN
    -- Only a fresh invitation to play lifts a removal. Other bans remain in force.
    DELETE FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
      AND m.principal_id = person AND clockgrove.membership_in_force(m, true)
      AND m.banned_at IS NOT NULL AND 'player-removed' = ANY (m.roles);
    DELETE FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
      AND m.principal_id = person AND NOT ('runtime:world-command' = ANY (m.grants))
      AND clockgrove.membership_in_force(m);
  ELSIF invited.kind = 'watch' THEN
    UPDATE clockgrove.world_memberships m SET roles = array_append(m.roles, 'world-watcher')
     WHERE m.tenant_id = t AND m.world_id = kept.world_id AND m.principal_id = person
       AND NOT ('runtime:world-command' = ANY (m.grants)) AND NOT ('world-watcher' = ANY (m.roles))
       AND clockgrove.membership_in_force(m);
  END IF;
  IF invited.world_id IS NOT NULL OR (words IS NULL AND kept.entry = 'anyone') THEN
    PERFORM clockgrove.copy_town_membership(t, kept.world_id, person, coalesce(invited.kind, 'play'));
  END IF;
  RETURN QUERY SELECT m.world_id, m.timeline_id, m.space_id,
        CASE WHEN 'world-watcher' = ANY (m.roles) THEN 'watch'
          WHEN 'runtime:world-command' = ANY (m.grants) THEN 'play' ELSE 'oversee' END, kept.entry
    FROM clockgrove.world_memberships m
    JOIN clockgrove.partition_states s USING (tenant_id, world_id, timeline_id, space_id)
    JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
   WHERE m.tenant_id = t AND m.world_id = kept.world_id AND m.principal_id = person
     AND clockgrove.membership_in_force(m) AND l.kind = 'live' AND l.state = 'active'
   LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  -- An owner looking in keeps nobody's world from its expiry.
  UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
   WHERE k.tenant_id = t AND k.world_id = kept.world_id AND EXISTS (
     SELECT FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
        AND m.principal_id = person AND clockgrove.membership_in_force(m)
        AND ('world-watcher' = ANY (m.roles) OR 'runtime:world-command' = ANY (m.grants)));
END $$;

-- Resolve a look's persona only for the current keeper (in a town, the owner). The
-- leave journal repeats this check with the departing principal before committing.
CREATE FUNCTION clockgrove.remove_player(t text, w text, tl text, s text, persona text, departing text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  keeper text;
  player text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT k.person_id INTO keeper FROM clockgrove_birth.kept_worlds k
    WHERE k.tenant_id = t AND k.world_id = w FOR UPDATE;
  PERFORM FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id) = (t,w,tl,s,caller)
      AND l.kind = 'live' AND l.state = 'active' AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command' = ANY (m.grants) AND NOT ('actor' = ANY (m.roles))
      AND caller NOT LIKE 'system:%'
      AND CASE WHEN keeper IS NULL THEN 'owner' = ANY (m.roles) ELSE keeper = caller END
    FOR UPDATE OF m;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT min(m.principal_id) INTO player FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.persona_id) = (t,w,tl,s,persona)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command' = ANY (m.grants)
      AND NOT ('actor' = ANY (m.roles)) AND m.principal_id NOT LIKE 'system:%'
      AND NOT ('owner' = ANY (m.roles))
    HAVING count(*) = 1;
  IF player IS NULL OR player = caller THEN RETURN NULL; END IF;
  IF departing IS NULL THEN RETURN player; END IF;
  IF departing <> player THEN RETURN NULL; END IF;
  UPDATE clockgrove.world_memberships m
     SET revoked_at = statement_timestamp(), banned_at = statement_timestamp(),
         roles = array_append(m.roles, 'player-removed')
   WHERE m.tenant_id = t AND m.world_id = w AND m.principal_id = player
     AND clockgrove.membership_in_force(m);
  IF NOT FOUND THEN RETURN NULL; END IF;
  DELETE FROM clockgrove_birth.world_invitations i WHERE i.tenant_id = t AND i.world_id = w;
  RETURN player;
END $$;
REVOKE ALL ON FUNCTION clockgrove.remove_player(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.remove_player(text,text,text,text,text,text) TO clockgrove_runtime;
