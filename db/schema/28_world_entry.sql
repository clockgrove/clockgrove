-- Who may enter a private world (issue 2165). A kept world is entered from the town that started it:
-- a private-only guest exchanges entry authority for visitor rights only inside. Other players copy town rights. Every command,
-- read and refusal is the town's own.

-- The town a private world was started from, and who may enter it: anyone who names it, those invited,
-- or its keeper alone. No town: nobody enters it this way.
ALTER TABLE clockgrove_birth.kept_worlds ADD COLUMN town_world_id text;
ALTER TABLE clockgrove_birth.kept_worlds ADD COLUMN entry text NOT NULL DEFAULT 'invited'
  CONSTRAINT kept_worlds_entry_check CHECK (entry IN ('anyone', 'invited', 'one'));

-- Only digests are stored. A single-use play invitation stays reserved until visitor.join settles.
-- An ended one stays for a day past its 24 hours to say why: `cancelled` is by someone's removal.
ALTER TABLE clockgrove.world_memberships ADD COLUMN pending_entry jsonb;
CREATE TABLE clockgrove_birth.world_invitations (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  kind text NOT NULL CONSTRAINT world_invitations_kind_check CHECK (kind IN ('play', 'watch')),
  digest text NOT NULL CONSTRAINT world_invitations_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT '-infinity',
  single_use boolean NOT NULL DEFAULT false,
  recipient text,
  reserved_by text,
  from_start boolean NOT NULL DEFAULT false,
  ended text CONSTRAINT world_invitations_ended_check CHECK (ended IN ('withdrawn', 'used', 'cancelled')),
  PRIMARY KEY (tenant_id, world_id, digest),
  UNIQUE (tenant_id, digest),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove_birth.kept_worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove_birth.world_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.world_invitations FORCE ROW LEVEL SECURITY;

-- Where a guest who only watches began to perceive: they never join, so nothing else says from when an
-- event they cite was theirs to see.
ALTER TABLE clockgrove.member_feed_cursors ADD COLUMN guest_watched_from bigint
  CONSTRAINT member_feed_cursors_watched_from_check CHECK (guest_watched_from >= 0);

-- A player's first premise survives leaving, moving and the recap window.
ALTER TABLE clockgrove.member_feed_cursors ADD COLUMN guest_opening text;

-- Whose operator limits hold in a world (issue 2165): a private world spends within its town's budgets
-- and obeys its mode, so starting worlds is no way round either. Any other world, or a branch, is its own.
CREATE FUNCTION clockgrove.governing_scope(t text, w text, tl text) RETURNS TABLE(world_id text, timeline_id text)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 1 SET search_path TO pg_catalog AS $$
  SELECT coalesce(town.world_id, w), coalesce(town.timeline_id, tl) FROM (SELECT 1) AS one
    LEFT JOIN (
      SELECT l.world_id, l.timeline_id FROM clockgrove_birth.kept_worlds k
        JOIN clockgrove.timelines own ON (own.tenant_id, own.world_id, own.timeline_id, own.kind) = (t, w, tl, 'live')
        JOIN clockgrove.timelines l ON (l.tenant_id, l.world_id, l.kind, l.state) = (t, k.town_world_id, 'live', 'active')
       WHERE k.tenant_id = t AND k.world_id = w
    ) town ON true
$$;
CREATE FUNCTION clockgrove.governing_world(t text, w text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT coalesce((SELECT k.town_world_id FROM clockgrove_birth.kept_worlds k WHERE k.tenant_id = t AND k.world_id = w), w)
$$;
REVOKE ALL ON FUNCTION clockgrove.governing_scope(text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION clockgrove.governing_world(text,text) FROM PUBLIC;

-- Copies a person's memberships of the town to every space of the private world, to `play`, to `watch`
-- or to `oversee`. A watcher keeps only the right to observe what is public. An overseer, an owner of the
-- town whom nobody invited, keeps an owner's views and controls and no right to act as a player, and is
-- marked `world-overseer`, as talking needs only the right to observe. A membership they already have
-- there, a ban included, stays.
CREATE FUNCTION clockgrove.copy_town_membership(t text, w text, person text, hold text, recorded text DEFAULT NULL) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    SELECT k.tenant_id, k.world_id, p.timeline_id, p.space_id, m.principal_id,
        -- A stay after one that ended for good is another membership, which knows nothing of the first.
        'membership-' || left(encode(sha256(convert_to(k.world_id || E'\n' || m.principal_id || coalesce(E'\n' || (
            SELECT e.event_id FROM clockgrove.journal_events e
             WHERE (e.tenant_id, e.timeline_id, e.principal_id) = (t, p.timeline_id, m.principal_id)
               AND e.event_type IN ('VisitorTransition', 'visitor.ended') AND e.payload ? 'forGood'
             ORDER BY e.journal_position DESC LIMIT 1), ''), 'UTF8')), 'hex'), 16)
          || '-' || left(encode(sha256(convert_to(p.space_id, 'UTF8')), 'hex'), 8),
        coalesce(recorded, clockgrove.world_player_persona(t, w, person, 'world-guest' = ANY (m.roles))),
        CASE WHEN hold = 'play' THEN m.roles WHEN hold = 'oversee' THEN array_append(m.roles, 'world-overseer')
          WHEN 'world-guest' = ANY (m.roles)
          THEN ARRAY['world-guest', 'world-watcher'] ELSE ARRAY['world-watcher'] END,
        CASE hold WHEN 'watch' THEN ARRAY['runtime:world-observe'] WHEN 'oversee' THEN ARRAY(
            SELECT held FROM unnest(m.grants) AS held
             WHERE held <> ALL ('{runtime:world-command,runtime:world-move-object,runtime:world-repair,runtime:world-purchase}'))
          ELSE CASE WHEN 'runtime:private-world-entry' = ANY (m.grants)
            THEN ARRAY['runtime:world-observe', 'runtime:world-command'] ELSE m.grants END END,
        CASE hold WHEN 'watch' THEN '{"version":1,"allowedCategories":["public_scene"]}'::jsonb ELSE m.privacy_ceiling END,
        now()
      FROM clockgrove_birth.kept_worlds k
      JOIN clockgrove.timeline_partitions p ON p.tenant_id = k.tenant_id AND p.world_id = k.world_id
      JOIN clockgrove.world_memberships m ON m.tenant_id = k.tenant_id AND m.world_id = k.town_world_id AND m.space_id = p.space_id
      JOIN clockgrove.timelines l ON l.tenant_id = m.tenant_id AND l.world_id = m.world_id AND l.timeline_id = m.timeline_id
     WHERE k.tenant_id = t AND k.world_id = w AND m.principal_id = person AND clockgrove.membership_in_force(m)
       AND l.kind = 'live' AND l.state = 'active' AND m.grants && ARRAY['runtime:world-observe', 'runtime:private-world-entry']
       AND NOT ('actor' = ANY (m.roles))
    ON CONFLICT DO NOTHING
$$;
REVOKE ALL ON FUNCTION clockgrove.copy_town_membership(text,text,text,text,text) FROM PUBLIC;

-- Opens a world its caller has just started, in the birth's own transaction: its keeper enters, and
-- the town's owners oversee it, or enter too where anyone may. False when the caller may not act in the
-- town, which undoes the birth.
CREATE FUNCTION clockgrove.open_world(t text, w text, town text, who text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := clockgrove.runtime_principal_id();
  owner_id text;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR NOT clockgrove.world_is_ready(t, town)
    OR EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id, k.world_id) = (t, town))
    OR NOT EXISTS (
      SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
      WHERE m.tenant_id = t AND m.world_id = town AND l.kind = 'live' AND l.state = 'active'
        AND m.principal_id = person AND NOT ('actor' = ANY (m.roles))
        AND m.grants && ARRAY['runtime:world-command', 'runtime:private-world-entry'] AND clockgrove.membership_in_force(m)
    ) THEN
    RETURN false;
  END IF;
  UPDATE clockgrove_birth.kept_worlds k SET town_world_id = town, entry = who
   WHERE k.tenant_id = t AND k.world_id = w AND k.person_id = person AND k.town_world_id IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO clockgrove.visitor_moderation_settings (tenant_id, world_id, terms)
    SELECT t, w, s.terms FROM clockgrove.visitor_moderation_settings s WHERE s.tenant_id = t AND s.world_id = town;
  PERFORM clockgrove.copy_town_membership(t, w, person, 'play');
  FOR owner_id IN
    SELECT DISTINCT m.principal_id FROM clockgrove.world_memberships m
     WHERE m.tenant_id = t AND m.world_id = town AND 'owner' = ANY (m.roles)
       AND m.principal_id NOT LIKE 'system:%' AND clockgrove.membership_in_force(m)
  LOOP
    PERFORM clockgrove.copy_town_membership(t, w, owner_id, CASE who WHEN 'anyone' THEN 'play' ELSE 'oversee' END);
  END LOOP;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.open_world(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.open_world(text,text,text,text) TO clockgrove_runtime;

-- Lets the caller into the world their invitation is to (`words`, its digest), or the one they name
-- (`asked`) when it is open to anyone or they are in it already. No row: they may not enter, and why
-- is not said. A row without a world says why in `entered_as`: an invitation is `withdrawn`, `used`,
-- `cancelled`, `lapsed`, `addressed` to someone else or `unknown`, or the caller was `removed` or `left`
-- for good. An invitation to play makes a watcher or an overseer a player; one to watch lets an overseer
-- watch and takes nothing from a player. `oversee`: an owner of the town whom nobody has let in.
CREATE FUNCTION clockgrove.enter_world(t text, asked text, words text)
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
REVOKE ALL ON FUNCTION clockgrove.settle_entry(text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_entry(text,text,text,boolean) TO clockgrove_runtime;

-- The current stay starts at the last actual join, across all places. Moving,
-- stepping out and resuming do not start a stay. As in player_worlds, permission
-- to return alone does not count. The keeper can issue the first invitation
-- before visitor.join, but never gets this precedence back after leaving.
CREATE INDEX events_player_join_idx ON clockgrove.journal_events
  (tenant_id,timeline_id,principal_id,journal_position)
  WHERE event_type='VisitorTransition' AND payload->>'kind'='joined';

-- The last time a player left for good: what came before is no part of any later stay.
CREATE INDEX events_for_good_idx ON clockgrove.journal_events
  (tenant_id,timeline_id,principal_id,journal_position DESC)
  WHERE event_type IN ('VisitorTransition','visitor.ended') AND payload ? 'forGood';

CREATE FUNCTION clockgrove.world_players(t text, w text, tl text, person text)
RETURNS TABLE(principal_id text, persona_id text, player_name text, starter boolean, latest bigint)
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  WITH members AS (
    SELECT m.tenant_id, m.world_id, m.timeline_id, m.space_id,
           m.principal_id, m.membership_id, m.persona_id
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id)=(t,w,tl)
      AND (person IS NULL OR m.principal_id=person) AND clockgrove.membership_in_force(m)
      AND 'runtime:world-command'=ANY(m.grants) AND NOT ('actor'=ANY(m.roles))
      AND m.principal_id NOT LIKE 'system:%'
  ), placements AS (
    -- Each place keeps its own body. Only the latest placement can be an
    -- unfinished crossing, even when the player later leaves in another place.
    SELECT DISTINCT ON (body.identity->>0) body.identity, body.partition_id, body.value,
           e.payload->>'crossing'='departs' AS crossing
    FROM (
      SELECT partition_id, value, CASE WHEN collection='visitor' THEN row_key::jsonb END AS identity
      FROM clockgrove.partition_state_rows
      WHERE tenant_id=t AND timeline_id=tl AND collection='visitor'
        AND (person IS NULL OR CASE WHEN collection='visitor' THEN row_key::jsonb->>0 END=person)
    ) body
    -- OFFSET 0 keeps this one lookup by id: joined freely, it reads every event of the tenant.
    CROSS JOIN LATERAL (
      SELECT placed.payload, placed.journal_position FROM clockgrove.events placed
      WHERE placed.tenant_id=t AND placed.timeline_id=tl
        AND placed.event_id=(SELECT field->1->>1 FROM jsonb_array_elements(body.value->1) field WHERE field->>0='placedBy')
      OFFSET 0
    ) e
    ORDER BY body.identity->>0, e.journal_position DESC
  )
    SELECT m.principal_id, m.persona_id,
      (SELECT field->1->>1 FROM jsonb_array_elements(b.value->1) field WHERE field->>0='playerName') AS player_name,
      CASE WHEN k.world_id IS NOT NULL THEN m.principal_id=k.person_id AND arrival.first IS NOT DISTINCT FROM arrival.latest END AS starter,
      arrival.latest
    FROM clockgrove.timelines l
    LEFT JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
    JOIN members m USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove.timeline_partitions p USING (tenant_id,world_id,timeline_id,space_id)
    LEFT JOIN placements b ON b.partition_id=p.partition_id
      AND b.identity=jsonb_build_array(m.principal_id,m.membership_id,m.persona_id)
    CROSS JOIN LATERAL (
      SELECT min(e.journal_position) AS first, max(e.journal_position) AS latest FROM clockgrove.events e
      WHERE (e.tenant_id,e.timeline_id,e.principal_id)=(t,tl,m.principal_id)
        AND e.event_type='VisitorTransition' AND e.payload->>'kind'='joined'
    ) arrival
    WHERE clockgrove.has_runtime_context(t) AND l.tenant_id=t AND l.world_id=w AND l.timeline_id=tl AND NOT coalesce(k.surrendered,false)
      AND l.kind='live' AND l.state='active'
      AND ((m.principal_id=k.person_id AND arrival.latest IS NULL) OR b.crossing
        OR EXISTS (SELECT FROM jsonb_array_elements(b.value->1) field
          WHERE (field->>0='spaceId' AND field->1->>0='string') OR field->>0='steppedOut'))
$$;
REVOKE ALL ON FUNCTION clockgrove.world_players(text,text,text,text) FROM PUBLIC;

CREATE FUNCTION clockgrove.world_leader_candidates(t text, w text, tl text)
RETURNS TABLE(principal_id text, persona_id text, player_name text, starter boolean, latest bigint)
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  -- Ordinary town looks ask for leadership too. Skip the player scan there.
  SELECT * FROM clockgrove.world_players(t,w,tl,NULL)
  WHERE EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id,k.world_id)=(t,w))
$$;
REVOKE ALL ON FUNCTION clockgrove.world_leader_candidates(text,text,text) FROM PUBLIC;

-- Players in join order. Only the leader is also told who watches.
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

CREATE FUNCTION clockgrove.player_stay(t text, w text, tl text, place text)
RETURNS TABLE(id text, stay text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH member AS (
    SELECT m.* FROM clockgrove.world_memberships m
    WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id)=(t,w,tl,place)
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
  )
  SELECT p.persona_id, p.latest::text
  FROM clockgrove.world_players(t,w,tl,clockgrove.runtime_principal_id()) p
  JOIN member m USING (principal_id,persona_id)
  WHERE p.latest IS NOT NULL AND 'runtime:world-command'=ANY(m.grants)
  UNION ALL
  -- An invited watcher can resume observation only for the same watch membership.
  SELECT m.persona_id, 'watch:' || extract(epoch FROM m.committed_at)::text
  FROM member m
  JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
  JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
  WHERE clockgrove.has_runtime_context(t) AND NOT k.surrendered AND l.kind='live' AND l.state='active'
    AND 'world-watcher'=ANY(m.roles) AND 'runtime:world-observe'=ANY(m.grants)
    AND NOT ('runtime:world-command'=ANY(m.grants))
$$;
REVOKE ALL ON FUNCTION clockgrove.player_stay(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_stay(text,text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.world_leader(t text, w text, tl text)
RETURNS TABLE(id text, name text, self boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH players AS MATERIALIZED (
    SELECT * FROM clockgrove.world_leader_candidates(t,w,tl)
  )
  -- Only players learn the leader's public identity.
  SELECT persona_id, coalesce(player_name,persona_id), principal_id=clockgrove.runtime_principal_id()
    FROM players
    WHERE EXISTS (SELECT FROM players WHERE principal_id=clockgrove.runtime_principal_id())
    ORDER BY starter DESC, latest, principal_id COLLATE "C" LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.world_leader(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_leader(text,text,text) TO clockgrove_runtime;

-- The leader issues invitations under the same lock as entry and removal.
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
REVOKE ALL ON FUNCTION clockgrove.invite_to_world(text,text,text,text,boolean,text,boolean,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.invite_to_world(text,text,text,text,boolean,text,boolean,integer) TO clockgrove_runtime;

-- The starter and play invitees are the only possible players unless anyone can enter.
-- A caller outside the world learns nothing about its entry or even whether it exists.
CREATE FUNCTION clockgrove.invited_players(t text, w text, tl text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.has_runtime_context(t) AND EXISTS (
    SELECT FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.world_memberships m USING (tenant_id, world_id)
    WHERE (k.tenant_id, k.world_id) = (t, w)
      AND k.entry IN ('invited', 'one') AND NOT k.surrendered
      AND (m.timeline_id, m.space_id, m.principal_id) = (tl, s, clockgrove.runtime_principal_id())
      AND clockgrove.membership_in_force(m))
$$;
REVOKE ALL ON FUNCTION clockgrove.invited_players(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.invited_players(text,text,text,text) TO clockgrove_runtime;

-- Only a command member may ask. Match the scene anchor for observers without a
-- body here. The owner checks standing visitors separately under the action lock.
CREATE FUNCTION clockgrove.watched_entry(t text, w text, tl text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH home AS (
    SELECT coalesce(clockgrove.home_of_space(t, w, s), s) AS space_id
  ), members AS (
    SELECT m.space_id, m.principal_id, m.membership_id, m.persona_id, m.roles, m.grants, m.privacy_ceiling
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id, m.world_id, m.timeline_id) = (t, w, tl)
      AND clockgrove.membership_reaches(t, w, m.space_id, (SELECT space_id FROM home))
      AND clockgrove.membership_in_force(m)
  ), bodies AS (
    SELECT CASE WHEN b.collection='visitor' THEN b.row_key::jsonb END AS identity,
           field#>>'{1,1}' AS room
    FROM clockgrove.timeline_partitions p
    JOIN clockgrove.partition_state_rows b USING (tenant_id, timeline_id, partition_id)
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN b.collection='visitor' THEN b.value->1 END) field
    WHERE (p.tenant_id, p.world_id, p.timeline_id, p.space_id) = (t, w, tl, (SELECT space_id FROM home))
      AND b.collection = 'visitor' AND field->>0='spaceId' AND field->1->>0='string'
  ), speaker AS (
    SELECT b.room FROM members m
    LEFT JOIN bodies b ON b.identity = jsonb_build_array(m.principal_id, m.membership_id, m.persona_id)
    WHERE m.space_id = s AND m.principal_id = clockgrove.runtime_principal_id()
      AND 'runtime:world-command' = ANY (m.grants)
  )
  SELECT clockgrove.has_runtime_context(t) AND EXISTS (
    SELECT FROM speaker, members m
    WHERE m.principal_id <> clockgrove.runtime_principal_id()
      AND 'runtime:world-observe' = ANY (m.grants)
      AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
      AND NOT EXISTS (SELECT FROM bodies b
        WHERE b.identity = jsonb_build_array(m.principal_id, m.membership_id, m.persona_id))
      AND (speaker.room IS NULL OR speaker.room = CASE WHEN 'world-watcher' = ANY (m.roles) THEN (
        SELECT convert_from(r.content,'UTF8')::jsonb->>'entrySpaceId'
        FROM clockgrove_birth.pack_installations i
        JOIN clockgrove_birth.pack_artifact_resources r USING (tenant_id, pack_id, pack_version)
        WHERE i.tenant_id=t AND i.world_id=w AND r.resource_kind='policies'
          AND convert_from(r.content,'UTF8')::jsonb->>'type'='clockgrove.visitor-policy'
      ) ELSE m.space_id END)
  )
$$;
REVOKE ALL ON FUNCTION clockgrove.watched_entry(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.watched_entry(text,text,text,text) TO clockgrove_runtime;

-- Whether a private world's clock may rest until someone comes: no person has entered it or acted in
-- it for an hour. NULL for a town, which never rests. Its time still runs, and whoever comes catches
-- it up.
CREATE FUNCTION clockgrove.world_unattended(t text, w text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT k.played_at <= statement_timestamp() - make_interval(hours => 1)
      AND NOT EXISTS (SELECT FROM clockgrove.authority_decisions d
        WHERE d.tenant_id = t AND d.world_id = w AND d.outcome = 'allow'
          AND d.decided_at > statement_timestamp() - make_interval(hours => 1)
          AND d.inputs ->> 'principalId' NOT LIKE 'system:%' AND NOT (d.inputs -> 'roles' ? 'actor')
          AND NOT EXISTS (SELECT FROM clockgrove.journal_events e
            WHERE (e.tenant_id, e.command_id) = (d.tenant_id, d.command_id) AND e.event_type = 'visitor.withdrawn'))
    FROM clockgrove_birth.kept_worlds k
   WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t AND k.world_id = w
$$;
REVOKE ALL ON FUNCTION clockgrove.world_unattended(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_unattended(text,text) TO clockgrove_runtime;

-- Ends a watch: the caller's own without `persona`, or that watcher's for the leader. Nobody saw them,
-- so no act records it. Whoever stops may watch again by an open invitation; a removed watcher needs
-- one a removed player would. An owner of the town goes back to overseeing it.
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

-- What a player settled for one stay ends with it, in the transaction of the departure for good.
CREATE FUNCTION clockgrove.end_stay(t text, w text, tl text, person text) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  DELETE FROM clockgrove.media_consents c WHERE (c.tenant_id, c.world_id, c.principal_id) = (t, w, person);
  UPDATE clockgrove.member_feed_cursors c SET guest_assists = true
    WHERE (c.tenant_id, c.world_id, c.timeline_id, c.principal_id) = (t, w, tl, person) AND NOT c.guest_assists;
  DELETE FROM clockgrove.undo_requests r
    WHERE (r.tenant_id, r.timeline_id) = (t, tl) AND r.point_id IN (SELECT p.point_id FROM clockgrove.undo_points p
      WHERE (p.tenant_id, p.timeline_id, p.principal_id) = (t, tl, person) AND p.saved);
  DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id, p.principal_id) = (t, tl, person) AND p.saved;
$$;
REVOKE ALL ON FUNCTION clockgrove.end_stay(text,text,text,text) FROM PUBLIC;

-- Resolve a look's persona only for the current leader (in a town, the owner). The
-- leave journal repeats this check with the departing principal before committing.
CREATE FUNCTION clockgrove.remove_player(t text, w text, tl text, s text, persona text, departing text)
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
  -- Read the claim after acquiring the player's rows, so a claim that
  -- committed while removal waited cannot leave town entry open.
  UPDATE clockgrove.world_memberships m
     SET revoked_at = statement_timestamp(), banned_at = statement_timestamp(),
         roles = array_append(m.roles, 'player-removed')
    FROM clockgrove_management.guest_claims c
   WHERE (c.tenant_id,c.world_id,c.guest_id) = (t,w,player)
     AND (m.tenant_id,m.world_id,m.principal_id) = (t,w,c.account_id)
     AND clockgrove.membership_in_force(m);
  UPDATE clockgrove_birth.world_invitations i SET ended='cancelled'
    WHERE i.tenant_id=t AND i.world_id=w AND i.ended IS NULL
      AND i.issued_at + interval '24 hours' > clock_timestamp();
  PERFORM clockgrove.end_stay(t, w, tl, player);
  RETURN player;
END $$;
REVOKE ALL ON FUNCTION clockgrove.remove_player(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.remove_player(text,text,text,text,text,text) TO clockgrove_runtime;

-- The rooms a person may act in as a player, each by the name its membership gives them: whoever goes
-- from one place of a world to another is known there by theirs (issue 1969). As `visitor_authorized`,
-- it wants a ceiling that lets them see the public scene, and locks the memberships it answers with.
-- Told only to that person, to the world's owner and in a world's step.
CREATE FUNCTION clockgrove.player_memberships(t text, w text, tl text, person text)
RETURNS TABLE(space_id text, membership_id text, persona_id text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH theirs AS MATERIALIZED (
    SELECT m.space_id, m.membership_id, m.persona_id, m.privacy_ceiling
      FROM clockgrove.world_memberships AS m
      JOIN clockgrove.timelines AS l USING (tenant_id, world_id, timeline_id)
     WHERE t = clockgrove.runtime_tenant_id()
       AND (clockgrove.runtime_principal_id() IN (person, 'system:world:' || w)
         OR (current_setting('app.world_step', true) = w
           AND current_setting('app.world_step_timeline', true) = tl))
       AND (m.tenant_id, m.world_id, m.timeline_id, m.principal_id) = (t, w, tl, person)
       AND l.state = 'active' AND clockgrove.membership_in_force(m)
       AND 'runtime:world-command' = ANY (m.grants) AND NOT ('actor' = ANY (m.roles))
       AND m.principal_id NOT LIKE 'system:%' AND m.membership_id IS NOT NULL AND m.persona_id IS NOT NULL
     FOR SHARE OF m)
  SELECT theirs.space_id, theirs.membership_id, theirs.persona_id
    FROM theirs
   WHERE theirs.privacy_ceiling = jsonb_build_object(
       'version', 1, 'allowedCategories', theirs.privacy_ceiling->'allowedCategories')
     AND CASE WHEN jsonb_typeof(theirs.privacy_ceiling->'allowedCategories') = 'array' THEN (
       SELECT count(*) = count(DISTINCT value) FILTER (WHERE value IN (
         'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'))
       FROM jsonb_array_elements_text(theirs.privacy_ceiling->'allowedCategories')
     ) ELSE false END
     AND theirs.privacy_ceiling->'allowedCategories' ? 'public_scene'
   ORDER BY theirs.space_id COLLATE "C"
$$;
REVOKE ALL ON FUNCTION clockgrove.player_memberships(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.player_memberships(text,text,text,text) TO clockgrove_runtime;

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
  -- A watcher or a player who can return but has left cannot invite anyone back.
  IF NOT EXISTS (
    SELECT FROM clockgrove.world_leader_candidates(t,w,tl) candidate
    WHERE candidate.principal_id <> person
  ) THEN RETURN false; END IF;
  IF departing THEN
    UPDATE clockgrove.world_memberships m SET revoked_at=clock_timestamp(), banned_at=statement_timestamp(),
           roles=array_append(m.roles,'player-left')
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.principal_id)=(t,w,tl,person)
        AND clockgrove.membership_in_force(m);
    PERFORM clockgrove.end_stay(t, w, tl, person);
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.give_up_return(text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.give_up_return(text,text,text,boolean) TO clockgrove_runtime;

-- Resolve a destination before guest admission. Only enter_world decides whether it may be used.
CREATE FUNCTION clockgrove.entry_home(tenants text[], asked text, words text)
RETURNS TABLE(tenant_id text, town text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT k.tenant_id, k.town_world_id
  FROM clockgrove_birth.world_invitations i
  JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
  WHERE i.tenant_id = ANY(tenants) AND i.digest = words AND asked IS NULL
  UNION ALL
  SELECT k.tenant_id, k.town_world_id
  FROM clockgrove_birth.kept_worlds k
  WHERE k.tenant_id = ANY(tenants) AND k.world_id = asked AND words IS NULL
    AND k.entry = 'anyone' AND NOT k.surrendered
$$;
REVOKE ALL ON FUNCTION clockgrove.entry_home(text[],text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.entry_home(text[],text,text) TO clockgrove_runtime;
