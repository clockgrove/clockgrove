ALTER TABLE clockgrove_birth.world_invitations ADD COLUMN ended text
  CONSTRAINT world_invitations_ended_check CHECK (ended IN ('withdrawn', 'used', 'cancelled'));

CREATE OR REPLACE FUNCTION clockgrove.enter_world(t text, asked text, words text)
RETURNS TABLE(entered_world_id text, entered_timeline_id text, entered_space_id text, entered_as text, world_entry text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  recorded text;
  prior jsonb;
  provisional boolean;
  invited clockgrove_birth.world_invitations;
  refused text;
  kept clockgrove_birth.kept_worlds;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN
    RAISE EXCEPTION 'world entry refused' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO invited FROM clockgrove_birth.world_invitations i WHERE i.tenant_id = t AND i.digest = words;
  IF words IS NOT NULL AND NOT FOUND THEN
    RETURN QUERY SELECT NULL::text, NULL::text, NULL::text, 'unknown'::text, NULL::text;
    RETURN;
  END IF;
  -- The row lock holds the world against its expiry until the caller is in.
  SELECT * INTO kept FROM clockgrove_birth.kept_worlds k
   WHERE k.tenant_id = t AND k.world_id = coalesce(invited.world_id, asked) AND NOT k.surrendered FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  -- Re-read after waiting for any concurrent use, replacement or removal.
  IF words IS NOT NULL THEN
    SELECT * INTO invited FROM clockgrove_birth.world_invitations i
      WHERE i.tenant_id=t AND i.world_id=kept.world_id AND i.digest=words
      FOR UPDATE;
    -- Whoever reserved it may finish an interrupted join.
    refused := CASE WHEN NOT FOUND THEN 'unknown' WHEN invited.ended IS NOT NULL THEN invited.ended
      WHEN invited.issued_at + interval '24 hours' <= clock_timestamp() THEN 'lapsed'
      WHEN invited.reserved_by <> person THEN 'used' END;
    IF refused IS NOT NULL THEN
      RETURN QUERY SELECT NULL::text, NULL::text, NULL::text, refused, NULL::text;
      RETURN;
    END IF;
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
    IF invited.recipient IS NOT NULL AND invited.recipient IS DISTINCT FROM recorded THEN
      RETURN QUERY SELECT NULL::text, NULL::text, NULL::text, 'addressed'::text, NULL::text;
      RETURN;
    END IF;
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
    -- A return may have no destination token. Only the caller's own removal
    -- or departure on the active timeline explains a denied one.
    RETURN QUERY SELECT DISTINCT NULL::text, NULL::text, NULL::text,
        CASE WHEN 'player-removed'=ANY(m.roles) THEN 'removed' ELSE 'left' END, NULL::text
      FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
      WHERE m.tenant_id=t AND m.world_id=kept.world_id AND m.principal_id=person
        AND l.kind='live' AND l.state='active'
        AND clockgrove.membership_in_force(m, true) AND m.banned_at IS NOT NULL
        AND ('player-removed'=ANY(m.roles) OR (words IS NOT NULL AND 'player-left'=ANY(m.roles)))
      ORDER BY 4 DESC LIMIT 1;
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
    ELSIF invited.reserved_by IS NULL THEN
      UPDATE clockgrove_birth.world_invitations SET ended='used' WHERE tenant_id=t AND digest=words;
    END IF;
  END IF;
  -- An owner looking in keeps nobody's world from its expiry.
  UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
   WHERE k.tenant_id = t AND k.world_id = kept.world_id AND EXISTS (
     SELECT FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = kept.world_id
        AND m.principal_id = person AND clockgrove.membership_in_force(m)
        AND ('world-watcher' = ANY (m.roles) OR 'runtime:world-command' = ANY (m.grants)));
END $$;

CREATE OR REPLACE FUNCTION clockgrove.settle_entry(t text,w text,tl text,accepted boolean) RETURNS void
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
    UPDATE clockgrove_birth.world_invitations i SET ended='used'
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

CREATE OR REPLACE FUNCTION clockgrove.invite_to_world(t text, w text, invitation_kind text, words text,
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
    UPDATE clockgrove_birth.world_invitations i SET ended='withdrawn'
      WHERE i.tenant_id=t AND i.world_id=w AND i.kind=invitation_kind AND i.ended IS NULL
        AND i.issued_at + interval '24 hours' > clock_timestamp();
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
    AND i.issued_at + interval '48 hours' <= issued;
  UPDATE clockgrove_birth.world_invitations i SET ended='withdrawn'
    WHERE starting AND i.tenant_id=t AND i.world_id=w AND i.from_start AND i.ended IS NULL
      AND i.issued_at + interval '24 hours' > issued;
  INSERT INTO clockgrove_birth.world_invitations
    (tenant_id,world_id,kind,digest,issued_at,single_use,recipient,from_start)
    VALUES (t,w,invitation_kind,words,issued,once_only OR target IS NOT NULL,target,starting);
  UPDATE clockgrove_birth.kept_worlds k SET played_at=clock_timestamp() WHERE k.tenant_id=t AND k.world_id=w;
  RETURN to_char((issued + interval '24 hours') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
END $$;

CREATE OR REPLACE FUNCTION clockgrove.remove_player(t text, w text, tl text, s text, persona text, departing text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  is_private boolean;
  player text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN NULL; END IF;
  PERFORM FROM clockgrove_birth.kept_worlds k
    WHERE k.tenant_id = t AND k.world_id = w FOR UPDATE;
  is_private := FOUND;
  IF is_private AND NOT EXISTS (
    SELECT FROM clockgrove.world_leader(t,w,tl) leader WHERE leader.self
  ) THEN RETURN NULL; END IF;
  PERFORM FROM clockgrove.world_memberships m
    JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id) = (t,w,tl,s,caller)
      AND l.kind = 'live' AND l.state = 'active' AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command' = ANY (m.grants) AND NOT ('actor' = ANY (m.roles))
      AND caller NOT LIKE 'system:%'
      AND (is_private OR 'owner' = ANY (m.roles))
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
  UPDATE clockgrove_birth.world_invitations i SET ended='cancelled'
    WHERE i.tenant_id=t AND i.world_id=w AND i.ended IS NULL
      AND i.issued_at + interval '24 hours' > clock_timestamp();
  RETURN player;
END $$;

DROP FUNCTION clockgrove.world_roster(text,text,text);
CREATE FUNCTION clockgrove.world_roster(t text, w text, tl text)
RETURNS TABLE(id text, name text, leader boolean, watching boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH players AS MATERIALIZED (
    SELECT *, starter IS NOT NULL AND row_number() OVER (ORDER BY starter DESC, latest, principal_id COLLATE "C")=1 AS leads
    FROM clockgrove.world_players(t,w,tl,NULL) WHERE latest IS NOT NULL
  ), listed AS (
    SELECT persona_id, player_name, leads, false AS watches, latest, principal_id FROM players
    WHERE EXISTS (SELECT FROM players WHERE principal_id=clockgrove.runtime_principal_id())
    UNION ALL
    SELECT DISTINCT m.persona_id, NULL::text, false, true, NULL::bigint, m.principal_id
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id)=(t,w,tl) AND clockgrove.membership_in_force(m)
      AND 'world-watcher'=ANY(m.roles)
      AND EXISTS (SELECT FROM players WHERE leads AND principal_id=clockgrove.runtime_principal_id())
  )
  SELECT persona_id, player_name, leads, watches FROM listed
  ORDER BY watches, latest, principal_id COLLATE "C"
$$;
REVOKE ALL ON FUNCTION clockgrove.world_roster(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_roster(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.end_watch(t text, w text, tl text, persona text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  overseer boolean;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN RETURN false; END IF;
  PERFORM FROM clockgrove_birth.kept_worlds k JOIN clockgrove.timelines l USING (tenant_id,world_id)
    WHERE (k.tenant_id,k.world_id,l.timeline_id)=(t,w,tl) AND NOT k.surrendered
      AND l.kind='live' AND l.state='active' FOR UPDATE OF k;
  IF NOT FOUND THEN RETURN false; END IF;
  IF persona IS NOT NULL AND NOT EXISTS (
    SELECT FROM clockgrove.world_leader(t,w,tl) leader WHERE leader.self
  ) THEN RETURN false; END IF;
  UPDATE clockgrove.world_memberships m SET roles=array_remove(m.roles,'world-watcher')
    WHERE (m.tenant_id,m.world_id,m.timeline_id)=(t,w,tl) AND clockgrove.membership_in_force(m)
      AND CASE WHEN persona IS NULL THEN m.principal_id=caller ELSE m.persona_id=persona END
      AND m.roles @> ARRAY['world-watcher','world-overseer'];
  overseer := FOUND;
  IF persona IS NULL THEN
    DELETE FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,caller)
        AND clockgrove.membership_in_force(m) AND 'world-watcher'=ANY(m.roles);
    RETURN overseer OR FOUND;
  END IF;
  UPDATE clockgrove.world_memberships m SET revoked_at=statement_timestamp(), banned_at=statement_timestamp(),
         roles=array_append(m.roles,'player-removed')
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.persona_id)=(t,w,tl,persona)
      AND clockgrove.membership_in_force(m) AND 'world-watcher'=ANY(m.roles);
  IF NOT (overseer OR FOUND) THEN RETURN false; END IF;
  UPDATE clockgrove_birth.world_invitations i SET ended='cancelled'
    WHERE i.tenant_id=t AND i.world_id=w AND i.ended IS NULL
      AND i.issued_at + interval '24 hours' > clock_timestamp();
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.end_watch(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.end_watch(text,text,text,text) TO clockgrove_runtime;

DROP FUNCTION clockgrove.player_worlds(text,text);
CREATE FUNCTION clockgrove.player_worlds(t text, town text)
RETURNS TABLE(world_id text, timeline_id text, space_id text, keeper boolean, last_visit timestamptz, watching boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH mine AS MATERIALIZED (
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,
           m.membership_id,m.persona_id,m.committed_at
    FROM clockgrove.world_memberships m
    WHERE m.tenant_id=t AND m.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.membership_in_force(m) AND 'runtime:world-command'=ANY(m.grants)
      AND NOT ('actor'=ANY(m.roles))
  ), placed AS (
    -- A crossing leaves a body in each visited partition. Only the latest
    -- placement counts, even if it is a final departure from the world.
    SELECT DISTINCT ON (m.world_id) m.*, b.value, e.payload->>'crossing' AS crossing,
           coalesce(k.person_id=m.principal_id,false) AS keeper
    FROM mine m
    LEFT JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove.timeline_partitions p USING (tenant_id,world_id,timeline_id,space_id)
    JOIN clockgrove.partition_state_rows b USING (tenant_id,timeline_id,partition_id)
    CROSS JOIN LATERAL jsonb_array_elements(b.value->1) field
    JOIN clockgrove.events e ON e.tenant_id=t AND e.event_id=field#>>'{1,1}'
    WHERE clockgrove.has_runtime_context(t)
      AND ((m.world_id=town AND k.world_id IS NULL) OR (k.town_world_id=town AND NOT k.surrendered))
      AND l.kind='live' AND l.state='active' AND clockgrove.world_is_ready(t,m.world_id)
      AND b.collection='visitor' AND field->>0='placedBy'
      AND CASE WHEN b.collection='visitor' THEN b.row_key::jsonb END
            =jsonb_build_array(m.principal_id,m.membership_id,m.persona_id)
    ORDER BY m.world_id, e.journal_position DESC
  ), watched AS (
    SELECT DISTINCT ON (m.world_id) m.*, k.person_id=m.principal_id AS keeper
    FROM clockgrove.world_memberships m
    JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    WHERE m.tenant_id=t AND m.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.membership_in_force(m) AND 'world-watcher'=ANY(m.roles)
      AND k.town_world_id=town AND NOT k.surrendered AND l.kind='live' AND l.state='active'
    ORDER BY m.world_id, m.space_id COLLATE "C"
  ), listed AS (
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.committed_at,m.keeper,false AS watching
    FROM placed m
    WHERE m.crossing='departs' OR EXISTS (SELECT FROM jsonb_array_elements(m.value->1) field
        WHERE (field->>0='spaceId' AND field->1->>0='string') OR field->>0='steppedOut')
    UNION ALL
    SELECT m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.committed_at,m.keeper,true
    FROM watched m WHERE clockgrove.has_runtime_context(t) AND clockgrove.world_is_ready(t,m.world_id)
  )
  SELECT m.world_id, m.timeline_id, m.space_id, m.keeper,
    greatest(m.committed_at, c.guest_seen_at, (
      SELECT max(d.decided_at) FROM clockgrove.authority_decisions d
       WHERE d.tenant_id=t AND d.world_id=m.world_id AND d.timeline_id=m.timeline_id
         AND d.outcome='allow' AND d.inputs->>'principalId'=m.principal_id)), m.watching
  FROM listed m
  LEFT JOIN clockgrove.member_feed_cursors c USING (tenant_id,world_id,timeline_id,principal_id)
  ORDER BY 5 DESC, m.world_id COLLATE "C"
$$;
REVOKE ALL ON FUNCTION clockgrove.player_worlds(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_worlds(text,text) TO clockgrove_runtime;
