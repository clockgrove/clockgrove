CREATE OR REPLACE FUNCTION clockgrove.mark_world_played(t text, w text, is_waiting boolean) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH marked AS (
    UPDATE clockgrove_birth.kept_worlds k
       SET played_at = greatest(k.played_at, statement_timestamp()), waiting = coalesce(is_waiting, k.waiting)
     WHERE clockgrove.has_runtime_context(t) AND (k.tenant_id, k.world_id) = (t, w)
       -- A read or pass leaves the game's wait alone. An overseer has no player seat.
       AND (is_waiting IS NOT NULL OR EXISTS (
         SELECT FROM clockgrove.world_memberships m JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
          WHERE (m.tenant_id,m.world_id,m.principal_id) = (t,w,clockgrove.runtime_principal_id())
            AND l.kind='live' AND l.state='active' AND clockgrove.membership_in_force(m)
            AND NOT ('actor'=ANY(m.roles)) AND m.principal_id NOT LIKE 'system:%'
            AND ('world-watcher'=ANY(m.roles) OR 'runtime:world-command'=ANY(m.grants))))
     RETURNING 1)
  SELECT EXISTS (SELECT FROM marked)
$$;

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
  UPDATE clockgrove_birth.kept_worlds k SET played_at=clock_timestamp() WHERE k.tenant_id=t AND k.world_id=w;
  RETURN to_char((issued + interval '24 hours') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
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
    -- by anyone but the world itself, birth and media deletion aside.
    PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id, p.world_id) = (due.t, due.w)
      ORDER BY p.timeline_id, p.partition_id FOR UPDATE;
    IF NOT due.surrendered THEN
      SELECT max(d.decided_at) INTO played FROM clockgrove.authority_decisions d
       WHERE d.tenant_id = due.t AND d.world_id = due.w AND d.outcome = 'allow'
         AND d.inputs ->> 'principalId' IS DISTINCT FROM 'system:world:' || due.w
         AND NOT EXISTS (SELECT FROM clockgrove.journal_events e WHERE (e.tenant_id, e.command_id) = (d.tenant_id, d.command_id)
           AND e.event_type IN ('WorldGenesisCreated', 'visitor.withdrawn'));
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

CREATE OR REPLACE FUNCTION clockgrove.world_unattended(t text, w text) RETURNS boolean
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
