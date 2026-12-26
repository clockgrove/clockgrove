-- A world whose game waits on an open sealed round is kept, as one with an ordered turn is.
CREATE OR REPLACE FUNCTION clockgrove.expire_idle_worlds(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  due record;
  played timestamptz;
  gone integer := 0;
BEGIN
  FOR due IN
    SELECT k.tenant_id AS t, k.world_id AS w, k.played_at, idle.since
      FROM clockgrove_birth.kept_worlds k JOIN clockgrove_birth.world_start_rules r USING (tenant_id)
     CROSS JOIN LATERAL (SELECT statement_timestamp()
       - make_interval(days => CASE WHEN k.guest THEN r.guest_idle_days ELSE r.person_idle_days END) AS since) idle
     WHERE NOT k.waiting AND k.played_at <= idle.since
       AND NOT EXISTS (SELECT FROM clockgrove.moderation_cases m WHERE (m.tenant_id, m.world_id) = (k.tenant_id, k.world_id))
       AND NOT EXISTS (SELECT FROM clockgrove.principal_sanction_journal s WHERE (s.tenant_id, s.world_id) = (k.tenant_id, k.world_id))
     ORDER BY k.played_at LIMIT greatest(p_limit, 0) FOR UPDATE OF k SKIP LOCKED
  LOOP
    -- An act in flight holds its partition: wait for it, then look for play since the last known: an act
    -- by anyone but the world itself, its birth aside.
    PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id, p.world_id) = (due.t, due.w)
      ORDER BY p.timeline_id, p.partition_id FOR UPDATE;
    SELECT max(d.decided_at) INTO played FROM clockgrove.authority_decisions d
     WHERE d.tenant_id = due.t AND d.world_id = due.w AND d.outcome = 'allow'
       AND d.inputs ->> 'principalId' IS DISTINCT FROM 'system:world:' || due.w
       AND NOT EXISTS (SELECT FROM clockgrove.events e WHERE (e.tenant_id, e.command_id) = (d.tenant_id, d.command_id)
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
    INSERT INTO clockgrove_birth.expired_objects (tenant_id, storage_key)
      SELECT DISTINCT a.tenant_id, a.storage_key FROM clockgrove.artifact_references a
       WHERE a.tenant_id = due.t AND a.world_id = due.w AND a.storage_key IS NOT NULL;
    UPDATE clockgrove_birth.kept_worlds k SET expiring = true WHERE (k.tenant_id, k.world_id) = (due.t, due.w);
    gone := gone + 1;
  END LOOP;
  PERFORM clockgrove.delete_kept_worlds(k.tenant_id, array_agg(k.world_id))
     FROM clockgrove_birth.kept_worlds k WHERE k.expiring GROUP BY k.tenant_id;
  RETURN gone;
END $$;
