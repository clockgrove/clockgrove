ALTER TABLE clockgrove.world_memberships ADD COLUMN pending_entry jsonb;
ALTER TABLE clockgrove_birth.world_invitations
  DROP CONSTRAINT world_invitations_pkey,
  ADD COLUMN single_use boolean NOT NULL DEFAULT false,
  ADD COLUMN recipient text,
  ADD COLUMN reserved_by text,
  ADD COLUMN from_start boolean NOT NULL DEFAULT false,
  ADD PRIMARY KEY (tenant_id, world_id, digest);
DROP FUNCTION clockgrove.invite_to_world(text,text,text,text);

CREATE OR REPLACE FUNCTION clockgrove.enter_world(t text, asked text, words text)
RETURNS TABLE(entered_world_id text, entered_timeline_id text, entered_space_id text, entered_as text, world_entry text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  recorded text;
  prior jsonb;
  provisional boolean;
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
  -- Re-read after waiting for any concurrent use, replacement or removal.
  IF words IS NOT NULL THEN
    SELECT * INTO invited FROM clockgrove_birth.world_invitations i
      WHERE i.tenant_id=t AND i.world_id=kept.world_id AND i.digest=words
        AND i.reserved_by IS NULL AND i.issued_at + interval '24 hours' > clock_timestamp()
      FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  IF invited.kind = 'play' OR (words IS NULL AND kept.entry = 'anyone') THEN
    -- Keep prior watcher, overseer or departure rights for a rejected join.
    SELECT jsonb_object_agg(m.space_id,to_jsonb(m) - 'pending_entry')
             FILTER (WHERE m.banned_at IS NOT NULL OR NOT ('runtime:world-command'=ANY(m.grants))),
           NOT coalesce(bool_or(clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)),false)
      INTO prior, provisional
      FROM clockgrove.world_memberships m JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
      WHERE m.tenant_id=t AND m.world_id=kept.world_id AND m.principal_id=person
        AND clockgrove.membership_in_force(m,true) AND l.kind='live' AND l.state='active';
  END IF;
  IF invited.kind = 'play' THEN
    -- Replace rights, but keep the persona that keys the player's recorded body.
    SELECT m.persona_id INTO recorded FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
     WHERE m.tenant_id = t AND m.world_id = kept.world_id AND m.principal_id = person
       AND clockgrove.membership_in_force(m, true) AND l.kind = 'live' AND l.state = 'active'
     ORDER BY m.space_id COLLATE "C" LIMIT 1;
    IF invited.recipient IS NOT NULL AND invited.recipient IS DISTINCT FROM recorded THEN RETURN; END IF;
    DELETE FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
      AND m.principal_id = person AND clockgrove.membership_in_force(m, true)
      AND m.banned_at IS NOT NULL AND (('player-removed' = ANY (m.roles)
        AND invited.recipient = m.persona_id AND m.revoked_at < invited.issued_at)
        OR ('player-left' = ANY (m.roles) AND m.revoked_at < invited.issued_at));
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
    PERFORM clockgrove.copy_town_membership(t, kept.world_id, person, coalesce(invited.kind, 'play'), recorded);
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
  IF NOT FOUND THEN
    -- A return by id may have no destination token. Only the caller's own
    -- removal on the active timeline explains a denied return.
    IF words IS NULL AND EXISTS (
      SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
      WHERE m.tenant_id=t AND m.world_id=kept.world_id AND m.principal_id=person
        AND l.kind='live' AND l.state='active'
        AND clockgrove.membership_in_force(m, true) AND m.banned_at IS NOT NULL
        AND 'player-removed'=ANY(m.roles)
    ) THEN
      RETURN QUERY SELECT NULL::text, NULL::text, NULL::text, 'removed'::text, NULL::text;
    END IF;
    RETURN;
  END IF;
  IF provisional THEN
    UPDATE clockgrove.world_memberships m
      SET pending_entry=jsonb_build_object('previous',prior->m.space_id,'digest',words)
      WHERE m.tenant_id=t AND m.world_id=kept.world_id AND m.principal_id=person
        AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants);
  END IF;
  IF invited.single_use THEN
    IF provisional THEN
      UPDATE clockgrove_birth.world_invitations SET reserved_by=person WHERE tenant_id=t AND digest=words;
    ELSE
      DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id=t AND digest=words;
    END IF;
  END IF;
  -- An owner looking in keeps nobody's world from its expiry.
  UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
   WHERE k.tenant_id = t AND k.world_id = kept.world_id AND EXISTS (
     SELECT FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
        AND m.principal_id = person AND clockgrove.membership_in_force(m)
        AND ('world-watcher' = ANY (m.roles) OR 'runtime:world-command' = ANY (m.grants)));
END $$;
REVOKE ALL ON FUNCTION clockgrove.enter_world(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.enter_world(text,text,text) TO clockgrove_runtime;

-- Called in the same transaction as the visitor.join receipt. Never undo an established stay.
CREATE FUNCTION clockgrove.settle_entry(t text,w text,tl text,accepted boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  pending jsonb;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN; END IF;
  SELECT m.pending_entry INTO pending FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
      AND clockgrove.membership_in_force(m) AND m.pending_entry IS NOT NULL LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF accepted THEN
    DELETE FROM clockgrove_birth.world_invitations i
      WHERE i.tenant_id=t AND i.world_id=w AND i.digest=pending->>'digest' AND i.reserved_by=person;
    UPDATE clockgrove.world_memberships m SET pending_entry=NULL
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
        AND clockgrove.membership_in_force(m) AND m.pending_entry IS NOT NULL;
  ELSE
    UPDATE clockgrove_birth.world_invitations i SET reserved_by=NULL
      WHERE i.tenant_id=t AND i.world_id=w AND i.digest=pending->>'digest' AND i.reserved_by=person;
    DELETE FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
        AND clockgrove.membership_in_force(m) AND m.pending_entry->'previous'='null'::jsonb;
    UPDATE clockgrove.world_memberships m SET pending_entry=NULL,
      membership_id=m.pending_entry#>>'{previous,membership_id}',
      persona_id=m.pending_entry#>>'{previous,persona_id}',
      roles=ARRAY(SELECT jsonb_array_elements_text(m.pending_entry#>'{previous,roles}')),
      grants=ARRAY(SELECT jsonb_array_elements_text(m.pending_entry#>'{previous,grants}')),
      privacy_ceiling=m.pending_entry#>'{previous,privacy_ceiling}',
      committed_at=(m.pending_entry#>>'{previous,committed_at}')::timestamptz,
      revoked_at=(m.pending_entry#>>'{previous,revoked_at}')::timestamptz,
      banned_at=(m.pending_entry#>>'{previous,banned_at}')::timestamptz
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
        AND clockgrove.membership_in_force(m) AND m.pending_entry IS NOT NULL;
  END IF;
END $$;
REVOKE ALL ON FUNCTION clockgrove.settle_entry(text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_entry(text,text,text,boolean) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.invite_to_world(t text, w text, invitation_kind text, words text,
  once_only boolean, target text, starting boolean, capacity integer) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text;
  tl text;
  issued timestamptz;
BEGIN
  SELECT k.entry INTO who FROM clockgrove_birth.kept_worlds k
   WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t AND k.world_id = w
     AND NOT k.surrendered
   FOR UPDATE;
  IF NOT FOUND THEN RETURN 'refused'; END IF;
  SELECT l.timeline_id INTO tl FROM clockgrove.timelines l
    CROSS JOIN LATERAL clockgrove.world_leader(t,w,l.timeline_id) leader
    WHERE l.tenant_id=t AND l.world_id=w AND l.kind='live' AND leader.self;
  IF NOT FOUND THEN RETURN 'refused'; END IF;
  IF who = 'one' THEN RETURN 'one'; END IF;
  IF words IS NULL THEN
    DELETE FROM clockgrove_birth.world_invitations i
      WHERE i.tenant_id=t AND i.world_id=w AND i.kind=invitation_kind;
    RETURN 'withdrawn';
  END IF;
  IF EXISTS (
    SELECT FROM clockgrove.partition_states p WHERE (p.tenant_id,p.world_id,p.timeline_id)=(t,w,tl)
      AND jsonb_path_exists(p.document,'strict $[1][*] ? (@[0] == "header")[1][1][*]
        ? (@[0] == "state")[1][1][*] ? (@[0] == "games")[1][1][*] ? (@[0] == "over" && @[1][0] == "string")')
  ) THEN RETURN 'world-over'; END IF;
  IF invitation_kind='play' AND capacity IS NOT NULL AND
     (SELECT count(DISTINCT principal_id) FROM clockgrove.world_leader_candidates(t,w,tl)) >= capacity
    THEN RETURN 'world-full'; END IF;
  issued := date_trunc('milliseconds',clock_timestamp());
  DELETE FROM clockgrove_birth.world_invitations i WHERE i.tenant_id=t AND i.world_id=w
    AND (i.issued_at + interval '24 hours' <= issued OR (starting AND i.from_start));
  INSERT INTO clockgrove_birth.world_invitations
    (tenant_id,world_id,kind,digest,issued_at,single_use,recipient,from_start)
    VALUES (t,w,invitation_kind,words,issued,once_only OR target IS NOT NULL,target,starting);
  RETURN to_char((issued + interval '24 hours') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
END $$;
REVOKE ALL ON FUNCTION clockgrove.invite_to_world(text,text,text,text,boolean,text,boolean,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.invite_to_world(text,text,text,text,boolean,text,boolean,integer) TO clockgrove_runtime;
