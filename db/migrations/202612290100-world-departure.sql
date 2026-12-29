ALTER TABLE clockgrove_birth.world_invitations ADD COLUMN issued_at timestamptz NOT NULL DEFAULT '-infinity';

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
   WHERE k.tenant_id = t AND k.world_id = coalesce(invited.world_id, asked) AND NOT k.surrendered FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  -- Recheck the invitation after waiting for any concurrent replacement or removal.
  IF words IS NOT NULL AND NOT EXISTS (
    SELECT FROM clockgrove_birth.world_invitations i
     WHERE i.tenant_id = t AND i.world_id = kept.world_id AND i.digest = words
  ) THEN RETURN; END IF;
  IF invited.kind = 'play' THEN
    -- Leaving for good affects only that player. Others can still use the outstanding invitation.
    DELETE FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
      AND m.principal_id = person AND 'player-left' = ANY (m.roles) AND m.banned_at IS NULL
      AND m.revoked_at < invited.issued_at;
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
   -- Players enter a world of many places by its first, which begins with the least space.
   ORDER BY m.space_id COLLATE "C" LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  -- An owner looking in keeps nobody's world from its expiry.
  UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
   WHERE k.tenant_id = t AND k.world_id = kept.world_id AND EXISTS (
     SELECT FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
        AND m.principal_id = person AND clockgrove.membership_in_force(m)
        AND ('world-watcher' = ANY (m.roles) OR 'runtime:world-command' = ANY (m.grants)));
END $$;

CREATE OR REPLACE FUNCTION clockgrove.invite_to_world(t text, w text, invitation_kind text, words text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text;
BEGIN
  SELECT k.entry INTO who FROM clockgrove_birth.kept_worlds k
   WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t AND k.world_id = w
     AND NOT k.surrendered
   FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM clockgrove.timelines l
    CROSS JOIN LATERAL clockgrove.world_leader(t,w,l.timeline_id) leader
    WHERE l.tenant_id=t AND l.world_id=w AND l.kind='live' AND leader.self
  ) THEN RETURN 'refused'; END IF;
  IF who = 'one' THEN RETURN 'one'; END IF;
  IF words IS NULL THEN
    DELETE FROM clockgrove_birth.world_invitations i
      WHERE i.tenant_id=t AND i.world_id=w AND i.kind=invitation_kind;
    RETURN 'withdrawn';
  END IF;
  INSERT INTO clockgrove_birth.world_invitations (tenant_id, world_id, kind, digest, issued_at)
    VALUES (t, w, invitation_kind, words, clock_timestamp())
    ON CONFLICT ON CONSTRAINT world_invitations_pkey DO UPDATE
      SET digest = excluded.digest, issued_at = excluded.issued_at;
  RETURN 'invited';
END $$;

-- Lock before begin_command like removal. Only a committed leave gives up the caller's return.
CREATE FUNCTION clockgrove.give_up_return(t text, w text, tl text, departing boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN false; END IF;
  PERFORM FROM clockgrove_birth.kept_worlds k
    WHERE k.tenant_id=t AND k.world_id=w AND NOT k.surrendered FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
      AND l.kind='live' AND l.state='active' AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
      AND person NOT LIKE 'system:%'
    FOR UPDATE OF m;
  IF NOT FOUND THEN RETURN false; END IF;
  IF departing THEN
    UPDATE clockgrove.world_memberships m SET revoked_at=clock_timestamp(),
           roles=array_append(m.roles,'player-left')
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
        AND clockgrove.membership_in_force(m);
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.give_up_return(text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.give_up_return(text,text,text,boolean) TO clockgrove_runtime;
