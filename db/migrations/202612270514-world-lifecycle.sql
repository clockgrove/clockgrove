ALTER TABLE clockgrove_birth.kept_worlds
  ADD COLUMN surrendered boolean NOT NULL DEFAULT false,
  ADD COLUMN proposal jsonb;

CREATE OR REPLACE FUNCTION clockgrove.admit_world(t text, w text, tl text, case_ text, request text, person text, is_guest boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  stored text;
  allowed integer;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE THEN
    RAISE EXCEPTION 'world start refused' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('kept-worlds/' || t || '/' || person, 2164));
  SELECT c.request_hash INTO stored FROM clockgrove_birth.provisioning_cases c
   WHERE (c.tenant_id, c.case_id) = (t, case_);
  IF FOUND THEN
    IF EXISTS (SELECT FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id,k.world_id) = (t,w) AND k.surrendered)
      THEN RETURN 'conflict'; END IF;
    RETURN CASE WHEN stored = request THEN 'started' ELSE 'conflict' END;
  END IF;
  SELECT r.worlds_per_person INTO allowed FROM clockgrove_birth.world_start_rules r WHERE r.tenant_id = t;
  IF NOT FOUND THEN RETURN 'no-rule'; END IF;
  IF (SELECT count(*) FROM clockgrove_birth.kept_worlds k WHERE (k.tenant_id, k.person_id) = (t, person) AND NOT k.surrendered) >= allowed THEN
    RETURN 'limit';
  END IF;
  INSERT INTO clockgrove.worlds (tenant_id, world_id, lifecycle_status) VALUES (t, w, 'ready');
  INSERT INTO clockgrove.timelines (tenant_id, world_id, timeline_id) VALUES (t, w, tl);
  INSERT INTO clockgrove_birth.kept_worlds (tenant_id, world_id, person_id, guest) VALUES (t, w, person, is_guest);
  RETURN 'admitted';
END $$;

CREATE OR REPLACE FUNCTION clockgrove.expire_idle_worlds(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  due record;
  played timestamptz;
  gone integer := 0;
BEGIN
  FOR due IN
    SELECT k.tenant_id AS t, k.world_id AS w, k.surrendered, k.played_at, idle.since
      FROM clockgrove_birth.kept_worlds k JOIN clockgrove_birth.world_start_rules r USING (tenant_id)
     CROSS JOIN LATERAL (SELECT statement_timestamp()
       - make_interval(days => CASE WHEN k.guest THEN r.guest_idle_days ELSE r.person_idle_days END) AS since) idle
     WHERE (k.surrendered OR (NOT k.waiting AND k.played_at <= idle.since))
       AND NOT EXISTS (SELECT FROM clockgrove.moderation_cases m WHERE (m.tenant_id, m.world_id) = (k.tenant_id, k.world_id))
       AND NOT EXISTS (SELECT FROM clockgrove.principal_sanction_journal s WHERE (s.tenant_id, s.world_id) = (k.tenant_id, k.world_id))
     ORDER BY k.played_at LIMIT greatest(p_limit, 0) FOR UPDATE OF k SKIP LOCKED
  LOOP
    -- An act in flight holds its partition: wait for it, then look for play since the last known: an act
    -- by anyone but the world itself, its birth aside.
    PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id, p.world_id) = (due.t, due.w)
      ORDER BY p.timeline_id, p.partition_id FOR UPDATE;
    IF NOT due.surrendered THEN
      SELECT max(d.decided_at) INTO played FROM clockgrove.authority_decisions d
       WHERE d.tenant_id = due.t AND d.world_id = due.w AND d.outcome = 'allow'
         AND d.inputs ->> 'principalId' IS DISTINCT FROM 'system:world:' || due.w
         AND NOT EXISTS (SELECT FROM clockgrove.journal_events e WHERE (e.tenant_id, e.command_id) = (d.tenant_id, d.command_id)
           AND e.event_type = 'WorldGenesisCreated');
      IF played > due.played_at THEN
        UPDATE clockgrove_birth.kept_worlds k SET played_at = played WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
      END IF;
      CONTINUE WHEN played > due.since;
      -- An ordered turn or a sealed round waits for its players, however long that is.
      -- Recheck the committed game after taking the partition locks. Renew only due
      -- candidates so long waits cannot occupy every slot of the next sweep.
      IF EXISTS (
        SELECT FROM clockgrove.partition_states s
          JOIN clockgrove.timelines t USING (tenant_id, world_id, timeline_id)
         WHERE (s.tenant_id, s.world_id) = (due.t, due.w) AND t.state = 'active' AND t.kind <> 'branch'
           AND jsonb_path_exists(s.document,
            'strict $[1][*] ? (@[0] == "header")[1][1][*]
              ? (@[0] == "state")[1][1][*]
              ? (@[0] == "games")[1][1][*]
              ? (@[0] == "open")[1][1][*][1][*] ? (@[0] == "turn")[1][1][*]
              ? (@[0] == "holder" || @[0] == "waits")')
      ) THEN
        UPDATE clockgrove_birth.kept_worlds k SET played_at = statement_timestamp()
          WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
        CONTINUE;
      END IF;
    END IF;
    INSERT INTO clockgrove_birth.expired_objects (tenant_id, storage_key)
      SELECT DISTINCT a.tenant_id, a.storage_key FROM clockgrove.artifact_references a
       WHERE a.tenant_id = due.t AND a.world_id = due.w AND a.storage_key IS NOT NULL;
    UPDATE clockgrove_birth.kept_worlds k SET expiring = true WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
    gone := gone + 1;
  END LOOP;
  PERFORM clockgrove.delete_kept_worlds(k.tenant_id, array_agg(k.world_id))
     FROM clockgrove_birth.kept_worlds k WHERE k.expiring GROUP BY k.tenant_id;
  -- Where nobody has acted, nothing can be taken back. The lock waits for an act that is just marking its point.
  FOR due IN SELECT l.tenant_id AS t, l.timeline_id AS w FROM clockgrove.undo_lines l
      WHERE pg_try_advisory_xact_lock(hashtextextended('undo/' || l.tenant_id || '/' || l.timeline_id, 2172)) LOOP
    -- With the lock held no act is on its way in, so an entry with no act before it holds nothing back.
    DELETE FROM clockgrove.undo_points p WHERE (p.tenant_id, p.timeline_id) = (due.t, due.w) AND p.entry
      AND NOT EXISTS (SELECT FROM clockgrove.undo_points act WHERE (act.tenant_id, act.timeline_id) = (due.t, due.w)
        AND NOT act.entry AND act.point_id < p.point_id);
    PERFORM clockgrove.trim_undo(due.t, due.w, 100);
  END LOOP;
  RETURN gone;
END $$;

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
        AND 'runtime:world-command' = ANY(m.grants) AND NOT ('actor' = ANY(m.roles)))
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
