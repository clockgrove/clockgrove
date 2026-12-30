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
    -- on live by anyone but the world itself, birth, inspection and media deletion aside.
    PERFORM 1 FROM clockgrove.timeline_partitions p WHERE (p.tenant_id, p.world_id) = (due.t, due.w)
      ORDER BY p.timeline_id, p.partition_id FOR UPDATE;
    IF NOT due.surrendered THEN
      SELECT max(d.decided_at) INTO played FROM clockgrove.authority_decisions d
       WHERE d.tenant_id = due.t AND d.world_id = due.w AND d.outcome = 'allow'
         AND EXISTS (SELECT FROM clockgrove.timelines l
           WHERE (l.tenant_id, l.timeline_id) = (d.tenant_id, d.timeline_id) AND l.kind = 'live')
         AND NOT EXISTS (SELECT FROM clockgrove.fork_manifests f
           WHERE (f.tenant_id, f.command_id) = (d.tenant_id, d.command_id))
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
-- Check all places at publication. A past join still belongs to that player, even
-- after they left. A withdrawn object is erased from every cut.
CREATE FUNCTION clockgrove.guard_private_fork() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  keeper text;
BEGIN
  SELECT person_id INTO keeper FROM clockgrove_birth.kept_worlds
    WHERE (tenant_id, world_id) = (NEW.tenant_id, NEW.world_id);
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF EXISTS (SELECT FROM clockgrove.journal_events e
      WHERE (e.tenant_id, e.timeline_id) = (NEW.tenant_id, NEW.parent_timeline_id)
        AND e.event_type = 'VisitorTransition' AND e.payload->>'kind' = 'joined'
        AND e.principal_id <> keeper) THEN
    RAISE EXCEPTION 'another player joined' USING ERRCODE = 'CG056';
  END IF;
  IF EXISTS (SELECT FROM clockgrove.events b
      WHERE (b.tenant_id, b.timeline_id) = (NEW.tenant_id, NEW.parent_timeline_id)
        AND b.event_type = 'visitor.brought'
        AND NOT EXISTS (SELECT FROM clockgrove.events withdrawn
          WHERE (withdrawn.tenant_id, withdrawn.timeline_id) = (b.tenant_id, b.timeline_id)
            AND withdrawn.event_type = 'visitor.withdrawn'
            AND withdrawn.payload->>'objectId' = b.payload->>'objectId')) THEN
    RAISE EXCEPTION 'player brought an object' USING ERRCODE = 'CG057';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.guard_private_fork() FROM PUBLIC;
CREATE TRIGGER guard_private_fork BEFORE INSERT ON clockgrove.fork_manifests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_private_fork();

CREATE OR REPLACE FUNCTION clockgrove.keep_undone_places() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  -- Earlier places belong to the live world only.
  IF EXISTS (SELECT FROM clockgrove.undo_lines u WHERE (u.tenant_id,u.timeline_id) =
      (NEW.tenant_id,NEW.timeline_id) AND NOT u.branch) THEN
    PERFORM clockgrove.keep_places(NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.partition_id);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION clockgrove.earlier_map(t text,w text,tl text,p text,s text,m text,v text)
RETURNS TABLE(observation jsonb,taken jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT e.observation,e.taken FROM clockgrove.earlier_places e
  WHERE (e.tenant_id,e.world_id,e.space_id,e.principal_id,e.persona_id)=
    (t,w,s,clockgrove.runtime_principal_id(),v)
    AND (e.membership_id IS NULL OR e.membership_id=m)
    AND EXISTS (SELECT FROM clockgrove.undo_lines u WHERE (u.tenant_id,u.world_id,u.timeline_id)=(t,w,tl) AND NOT u.branch)
    AND clockgrove.runtime_can_access(t,'public_scene')
    AND clockgrove.visitor_authorized(t,w,tl,p,s,m,v)
  ORDER BY e.position
$$;

UPDATE clockgrove.undo_lines child SET parent_line = parent.line
  FROM clockgrove.fork_manifests f JOIN clockgrove.undo_lines parent
    ON (parent.tenant_id,parent.timeline_id) = (f.tenant_id,f.parent_timeline_id)
 WHERE (child.tenant_id,child.timeline_id) = (f.tenant_id,f.branch_timeline_id);

INSERT INTO clockgrove.taken_back
  SELECT g.tenant_id, g.world_id, f.branch_timeline_id, g.partition_id,
         g.after_sequence, g.through_sequence
    FROM clockgrove.fork_manifests f
    JOIN clockgrove.undo_lines child ON (child.tenant_id,child.timeline_id) = (f.tenant_id,f.branch_timeline_id)
    JOIN clockgrove.taken_back g ON (g.tenant_id,g.timeline_id) = (f.tenant_id,f.parent_timeline_id)
    JOIN jsonb_array_elements(f.manifest->'partitionHeads') h
      ON h->>'partitionId' = g.partition_id AND g.through_sequence <= (h->>'headSequence')::bigint;

-- Freeze the gaps that preceded the cut. The parent's ranges may later be
-- extended or coalesced by undo, independently of this timeline.
CREATE FUNCTION clockgrove.pin_fork_gaps() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  UPDATE clockgrove.undo_lines child SET parent_line = parent.line
    FROM clockgrove.undo_lines parent
   WHERE (child.tenant_id,child.timeline_id) = (NEW.tenant_id,NEW.branch_timeline_id)
     AND (parent.tenant_id,parent.timeline_id) = (NEW.tenant_id,NEW.parent_timeline_id);
  INSERT INTO clockgrove.taken_back
    SELECT g.tenant_id, g.world_id, NEW.branch_timeline_id, g.partition_id,
           g.after_sequence, g.through_sequence
      FROM clockgrove.taken_back g
      JOIN jsonb_array_elements(NEW.manifest->'partitionHeads') h
        ON h->>'partitionId' = g.partition_id AND g.through_sequence <= (h->>'headSequence')::bigint
     WHERE (g.tenant_id, g.timeline_id) = (NEW.tenant_id, NEW.parent_timeline_id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.pin_fork_gaps() FROM PUBLIC;
CREATE TRIGGER pin_fork_gaps AFTER INSERT ON clockgrove.fork_manifests
  FOR EACH ROW EXECUTE FUNCTION clockgrove.pin_fork_gaps();

-- An actor sequence may be used again after undo. Its first removal on or
-- after the captured line holds the original row. Apply both cognitive
-- reader policies here since taken_back_rows itself is owner-only.
CREATE FUNCTION clockgrove.fork_archived_cognition(t text, w text, tl text)
RETURNS SETOF clockgrove.cognitive_events
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  WITH original AS (
    SELECT DISTINCT ON (r.held->>'actor_id', r.held->>'actor_sequence') r.held
      FROM clockgrove.fork_manifests f
      JOIN clockgrove.undo_lines l ON (l.tenant_id,l.timeline_id) = (t,tl)
      JOIN clockgrove.taken_back_rows r ON (r.tenant_id,r.timeline_id,r.store) =
        (t,f.parent_timeline_id,'cognitive_events') AND r.line >= l.parent_line
      JOIN jsonb_array_elements(f.manifest->'cognitiveHeads') h
        ON h->>'actorId' = r.held->>'actor_id'
       AND (r.held->>'actor_sequence')::bigint <= (h->>'actorSequence')::bigint
     WHERE (f.tenant_id,f.world_id,f.branch_timeline_id) = (t,w,tl)
       AND clockgrove.runtime_can_access(t,'private_cognition')
     ORDER BY r.held->>'actor_id', r.held->>'actor_sequence', r.line
  )
  SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events,o.held)).* FROM original o
   WHERE (clockgrove.runtime_principal_id()='system:world:'||w
       OR (w,o.held->>'timeline_id') IN (SELECT p.world_id,p.timeline_id FROM clockgrove.runtime_private_timelines() p)
       OR (w,o.held->>'timeline_id',o.held->>'actor_id') IN (SELECT p.world_id,p.timeline_id,p.actor_id FROM clockgrove.runtime_private_actors() p))
     AND (o.held->>'event_type' <> 'RelationshipRevised' OR clockgrove.runtime_world_cognition_reader(t,w))
$$;
REVOKE ALL ON FUNCTION clockgrove.fork_archived_cognition(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.fork_archived_cognition(text,text,text) TO clockgrove_runtime;
