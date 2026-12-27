-- Who may enter a private world (issue 2165). A kept world is entered from the town that started it:
-- whoever enters holds there what they hold in the town, so nobody gains a grant and every command,
-- read and refusal is the town's own.

-- The town a private world was started from, and who may enter it: anyone who names it, those invited,
-- or its keeper alone. No town: nobody enters it this way.
ALTER TABLE clockgrove_birth.kept_worlds ADD COLUMN town_world_id text;
ALTER TABLE clockgrove_birth.kept_worlds ADD COLUMN entry text NOT NULL DEFAULT 'invited'
  CONSTRAINT kept_worlds_entry_check CHECK (entry IN ('anyone', 'invited', 'one'));

-- The world's current invitation to play and its current one to watch, by the digest of their words. A
-- new one takes the last one's row, so the last stops working. They go with the world.
CREATE TABLE clockgrove_birth.world_invitations (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  kind text NOT NULL CONSTRAINT world_invitations_kind_check CHECK (kind IN ('play', 'watch')),
  digest text NOT NULL CONSTRAINT world_invitations_digest_check CHECK (digest ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, world_id, kind),
  UNIQUE (tenant_id, digest),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove_birth.kept_worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove_birth.world_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove_birth.world_invitations FORCE ROW LEVEL SECURITY;

-- Where a guest who only watches began to perceive: they never join, so nothing else says from when an
-- event they cite was theirs to see.
ALTER TABLE clockgrove.member_feed_cursors ADD COLUMN guest_watched_from bigint
  CONSTRAINT member_feed_cursors_watched_from_check CHECK (guest_watched_from >= 0);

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
CREATE FUNCTION clockgrove.copy_town_membership(t text, w text, person text, hold text) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id, principal_id,
      membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
    SELECT k.tenant_id, k.world_id, p.timeline_id, p.space_id, m.principal_id,
        'membership-' || left(encode(sha256(convert_to(k.world_id || E'\n' || m.principal_id, 'UTF8')), 'hex'), 16)
          || '-' || left(encode(sha256(convert_to(p.space_id, 'UTF8')), 'hex'), 8),
        m.persona_id,
        CASE WHEN hold = 'play' THEN m.roles WHEN hold = 'oversee' THEN array_append(m.roles, 'world-overseer')
          WHEN 'world-guest' = ANY (m.roles)
          THEN ARRAY['world-guest', 'world-watcher'] ELSE ARRAY['world-watcher'] END,
        CASE hold WHEN 'watch' THEN ARRAY['runtime:world-observe'] WHEN 'oversee' THEN ARRAY(
            SELECT held FROM unnest(m.grants) AS held
             WHERE held <> ALL ('{runtime:world-command,runtime:world-move-object,runtime:world-repair,runtime:world-purchase}'))
          ELSE m.grants END,
        CASE hold WHEN 'watch' THEN '{"version":1,"allowedCategories":["public_scene"]}'::jsonb ELSE m.privacy_ceiling END,
        now()
      FROM clockgrove_birth.kept_worlds k
      JOIN clockgrove.timeline_partitions p ON p.tenant_id = k.tenant_id AND p.world_id = k.world_id
      JOIN clockgrove.world_memberships m ON m.tenant_id = k.tenant_id AND m.world_id = k.town_world_id AND m.space_id = p.space_id
      JOIN clockgrove.timelines l ON l.tenant_id = m.tenant_id AND l.world_id = m.world_id AND l.timeline_id = m.timeline_id
     WHERE k.tenant_id = t AND k.world_id = w AND m.principal_id = person AND clockgrove.membership_in_force(m)
       AND l.kind = 'live' AND l.state = 'active' AND 'runtime:world-observe' = ANY (m.grants)
       AND NOT ('actor' = ANY (m.roles))
    ON CONFLICT DO NOTHING
$$;
REVOKE ALL ON FUNCTION clockgrove.copy_town_membership(text,text,text,text) FROM PUBLIC;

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
        AND 'runtime:world-command' = ANY (m.grants) AND clockgrove.membership_in_force(m)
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
-- is not said. An invitation to play makes a watcher or an overseer a player; one to watch lets an overseer
-- watch and takes nothing from a player. `oversee`: an owner of the town whom nobody has let in.
CREATE FUNCTION clockgrove.enter_world(t text, asked text, words text)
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
REVOKE ALL ON FUNCTION clockgrove.enter_world(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.enter_world(text,text,text) TO clockgrove_runtime;

-- Replaces the world's invitation of one kind; only its keeper, while they are in it, may. 'one': the
-- world is its keeper's alone.
CREATE FUNCTION clockgrove.invite_to_world(t text, w text, invitation_kind text, words text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text;
BEGIN
  SELECT k.entry INTO who FROM clockgrove_birth.kept_worlds k
   WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t AND k.world_id = w
     AND k.person_id = clockgrove.runtime_principal_id() AND NOT k.surrendered
     AND EXISTS (SELECT FROM clockgrove.world_memberships m WHERE m.tenant_id = t AND m.world_id = w
       AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m))
   FOR UPDATE;
  IF NOT FOUND THEN RETURN 'refused'; END IF;
  IF who = 'one' THEN RETURN 'one'; END IF;
  INSERT INTO clockgrove_birth.world_invitations (tenant_id, world_id, kind, digest)
    VALUES (t, w, invitation_kind, words)
    ON CONFLICT ON CONSTRAINT world_invitations_pkey DO UPDATE SET digest = excluded.digest;
  RETURN 'invited';
END $$;
REVOKE ALL ON FUNCTION clockgrove.invite_to_world(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.invite_to_world(text,text,text,text) TO clockgrove_runtime;

-- Whether a private world's clock may rest until someone comes: no person has entered it or acted in
-- it for an hour. NULL for a town, which never rests. Its time still runs, and whoever comes catches
-- it up.
CREATE FUNCTION clockgrove.world_unattended(t text, w text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT k.played_at <= statement_timestamp() - make_interval(hours => 1)
      AND NOT EXISTS (SELECT FROM clockgrove.authority_decisions d
        WHERE d.tenant_id = t AND d.world_id = w AND d.outcome = 'allow'
          AND d.decided_at > statement_timestamp() - make_interval(hours => 1)
          AND d.inputs ->> 'principalId' NOT LIKE 'system:%' AND NOT (d.inputs -> 'roles' ? 'actor'))
    FROM clockgrove_birth.kept_worlds k
   WHERE clockgrove.has_runtime_context(t) AND k.tenant_id = t AND k.world_id = w
$$;
REVOKE ALL ON FUNCTION clockgrove.world_unattended(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.world_unattended(text,text) TO clockgrove_runtime;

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
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR action IS NULL OR action NOT IN ('restart','give-up')
    OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
      JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
      WHERE (m.tenant_id,m.world_id,m.principal_id) = (t,town,who)
        AND l.kind = 'live' AND l.state = 'active' AND clockgrove.membership_in_force(m)
        AND 'runtime:world-command' = ANY(m.grants) AND NOT ('actor' = ANY(m.roles)))
  THEN RETURN NULL; END IF;
  SELECT l.timeline_id INTO tl FROM clockgrove.timelines l
    WHERE (l.tenant_id,l.world_id) = (t,w) AND l.kind = 'live' AND l.state = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('kept-worlds/' || t || '/' || who, 2164));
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
  SELECT jsonb_build_array(players, count(*)) INTO progress FROM clockgrove.authority_decisions d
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
    UPDATE clockgrove_birth.kept_worlds SET proposal = jsonb_set(ballot, ARRAY['yes',who], 'true')
      #- ARRAY['tickets',who] WHERE (tenant_id,world_id) = (t,w);
    RETURN '{"status":"agreed"}';
  END IF;
  IF action = 'restart' AND NOT (ballot -> 'yes' ?& array_remove(players,who)) THEN
    RETURN '{"status":"waiting"}';
  END IF;
  SELECT jsonb_build_object('status',action,'entry',kept.entry,'clock',b.clock_policy,'hash',b.content_hash)
    INTO STRICT result FROM clockgrove_birth.world_birth_states b
    WHERE (b.tenant_id,b.world_id,b.timeline_id) = (t,w,tl);
  -- Expiry retains moderation evidence and owns all physical deletion.
  UPDATE clockgrove_birth.kept_worlds SET surrendered = true, proposal = NULL WHERE (tenant_id,world_id) = (t,w);
  UPDATE clockgrove.worlds SET lifecycle_status = 'archived' WHERE (tenant_id,world_id) = (t,w);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION clockgrove.change_kept_world(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.change_kept_world(text,text,text,text,text) TO clockgrove_runtime;
