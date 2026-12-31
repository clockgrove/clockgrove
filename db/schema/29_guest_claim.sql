CREATE FUNCTION clockgrove.guest_signed_in(t text, w text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT t=clockgrove.runtime_tenant_id() AND EXISTS (
    SELECT FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id,c.guest_id)=(t,w,clockgrove.runtime_principal_id()))
$$;
REVOKE ALL ON FUNCTION clockgrove.guest_signed_in(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.guest_signed_in(text,text) TO clockgrove_runtime;

-- The account is still authorized on its own row. Resolve only the ids for play,
-- never the identity behind another person's claim. Private entry keeps its caller.
CREATE FUNCTION clockgrove.play_membership(t text,w text,tl text,s text,person text)
RETURNS TABLE(principal_id text,membership_id text,persona_id text,signed_in boolean,banned boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce(c.guest_id,person), m.membership_id, m.persona_id,
    EXISTS (SELECT FROM clockgrove_management.guest_claims g
      WHERE (g.tenant_id,g.world_id,g.guest_id)=(t,w,person)),
    m.banned_at IS NOT NULL
  FROM clockgrove.world_memberships a
  LEFT JOIN clockgrove_management.guest_claims c
    ON (c.tenant_id,c.world_id,c.account_id)=(t,w,person)
  LEFT JOIN clockgrove.world_memberships m
    ON (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=(t,w,tl,s,coalesce(c.guest_id,person))
    AND clockgrove.membership_in_force(m,true)
  WHERE (a.tenant_id,a.world_id,a.timeline_id,a.space_id,a.principal_id)=(t,w,tl,s,person)
    AND clockgrove.membership_in_force(a)
    AND (t,w,tl,s,person)=(current_setting('app.tenant_id',true),current_setting('app.world_id',true),
      current_setting('app.timeline_id',true),current_setting('app.space_id',true),current_setting('app.principal_id',true))
    AND clockgrove.world_is_ready(t,w)
$$;
REVOKE ALL ON FUNCTION clockgrove.play_membership(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.play_membership(text,text,text,text,text) TO clockgrove_world_reader;

CREATE FUNCTION clockgrove.claim_guest(t text,w text,tl text,s text,guest text,stay text,digest text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  previous clockgrove_management.guest_claims;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR digest IS NULL OR digest=''
      OR person LIKE 'system:%' OR person LIKE 'guest:%' THEN RETURN 'refused'; END IF;
  IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id,k.world_id)=(t,w))
    THEN RETURN 'private'; END IF;
  PERFORM FROM clockgrove.worlds h JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE (h.tenant_id,h.world_id,l.timeline_id)=(t,w,tl) AND h.lifecycle_status='ready'
      AND l.kind='live' AND l.state='active' FOR SHARE;
  IF NOT FOUND THEN RETURN 'refused'; END IF;

  -- Share admission's lock so no concurrent guest renewal can reclaim the slot.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'admit_world_guest' || E'\n' || t || E'\n' || w || E'\n' || tl, 0));
  SELECT * INTO previous FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id,c.account_id)=(t,w,person);
  IF FOUND THEN
    IF previous.pass_digest<>digest THEN RETURN 'already-joined'; END IF;
    guest := previous.guest_id;
  ELSIF EXISTS (SELECT FROM clockgrove_management.guest_claims c
      WHERE (c.tenant_id,c.world_id,c.guest_id)=(t,w,guest)) THEN RETURN 'signed-in';
  END IF;
  -- Fence joins and removals across all spaces, then read the journal after
  -- waiting for any player act which had already locked a membership.
  PERFORM clockgrove.lock_visitor_admission(t,w,p)
    FROM unnest(ARRAY[person,guest]) p ORDER BY p COLLATE "C";
  PERFORM FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id)=(t,w,tl)
      AND m.principal_id IN (person,guest) AND clockgrove.membership_in_force(m)
    ORDER BY m.principal_id,m.space_id FOR UPDATE;
  IF EXISTS (SELECT FROM clockgrove.journal_events e
    WHERE (e.tenant_id,e.world_id,e.principal_id)=(t,w,person)
      AND e.event_type='VisitorTransition' AND e.payload->>'kind'='joined')
    THEN RETURN 'already-joined'; END IF;
  IF EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.principal_id)=(t,w,person)
      AND clockgrove.membership_in_force(m) AND 'owner'=ANY(m.roles))
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=(t,w,tl,s,person)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND NOT (m.roles && ARRAY['world-guest','actor']) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=(t,w,tl,s,guest)
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND 'world-guest'=ANY(m.roles))
    THEN RETURN 'refused'; END IF;
  IF previous.guest_id IS NOT NULL THEN RETURN 'claimed'; END IF;
  IF NOT EXISTS (SELECT FROM clockgrove.world_players(t,w,tl,guest) p WHERE p.latest::text=stay)
    THEN RETURN 'refused'; END IF;
  INSERT INTO clockgrove_management.guest_claims(tenant_id,world_id,guest_id,account_id,pass_digest)
    VALUES(t,w,guest,person,digest);
  DELETE FROM clockgrove_management.guest_places p
    WHERE (p.tenant_id,p.world_id,p.principal_id)=(t,w,guest);
  RETURN 'claimed';
END $$;
REVOKE ALL ON FUNCTION clockgrove.claim_guest(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.claim_guest(text,text,text,text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.owner_guest_claims(t text,w text,tl text)
RETURNS TABLE(guest_id text,account_id text,claimed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT c.guest_id,c.account_id,c.claimed_at FROM clockgrove_management.guest_claims c
  WHERE (c.tenant_id,c.world_id)=(t,w) AND t=clockgrove.runtime_tenant_id()
    AND EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,clockgrove.runtime_principal_id())
        AND clockgrove.membership_in_force(m) AND 'owner'=ANY(m.roles) AND NOT ('actor'=ANY(m.roles)))
$$;
REVOKE ALL ON FUNCTION clockgrove.owner_guest_claims(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.owner_guest_claims(text,text,text) TO clockgrove_runtime;

-- A join authorized just before a claim can reach the journal just after
-- it. Both transactions lock the account membership, then check again.
CREATE FUNCTION clockgrove.guard_claimed_join() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id)=
      (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.space_id,NEW.principal_id)
      AND clockgrove.membership_in_force(m) FOR SHARE;
  IF EXISTS (SELECT FROM clockgrove_management.guest_claims c
    WHERE (c.tenant_id,c.world_id,c.account_id)=(NEW.tenant_id,NEW.world_id,NEW.principal_id)) THEN
    RAISE EXCEPTION 'this account already plays as another person' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.guard_claimed_join() FROM PUBLIC;
CREATE TRIGGER guard_claimed_join BEFORE INSERT ON clockgrove.journal_events
  FOR EACH ROW WHEN (NEW.event_type='VisitorTransition' AND NEW.payload->>'kind'='joined')
  EXECUTE FUNCTION clockgrove.guard_claimed_join();
