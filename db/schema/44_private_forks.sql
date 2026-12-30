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
