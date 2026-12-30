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
