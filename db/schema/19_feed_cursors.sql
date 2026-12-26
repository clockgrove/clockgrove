-- Read progress is member metadata, never an edit to journal history.
CREATE TABLE clockgrove.member_feed_cursors (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  principal_id text NOT NULL,
  journal_position bigint NOT NULL CHECK (journal_position >= 0),
  transaction_id xid8 NOT NULL DEFAULT '0' CHECK (transaction_id <= pg_current_xact_id()),
  simulation_time bigint NOT NULL DEFAULT 0 CHECK (simulation_time >= 0),
  guest_partition_id text,
  guest_partition_sequence bigint CHECK (guest_partition_sequence >= 0),
  CHECK ((guest_partition_id IS NULL) = (guest_partition_sequence IS NULL)),
  PRIMARY KEY (tenant_id, world_id, timeline_id, principal_id),
  FOREIGN KEY (tenant_id, world_id, timeline_id)
    REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.member_feed_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.member_feed_cursors FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.feed_cursor_owner(t text, w text, tl text, p text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
 SELECT clockgrove.has_runtime_context(t) AND p = clockgrove.runtime_principal_id()
   AND clockgrove.world_is_ready(t,w) AND ((NOT EXISTS (
     SELECT 1 FROM clockgrove.fork_manifests f
     WHERE f.tenant_id=t AND f.world_id=w AND f.branch_timeline_id=tl
       AND f.manifest ? 'physicalMembershipHash') AND EXISTS (
     SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.principal_id=p
       AND clockgrove.membership_in_force(m)
       AND 'runtime:world-observe'=ANY(m.grants)
       AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'))
     OR EXISTS (
       SELECT 1 FROM clockgrove.fork_manifests f
       CROSS JOIN LATERAL jsonb_object_keys(f.physical_members) AS spaces(space_id)
       CROSS JOIN LATERAL (SELECT clockgrove.physical_branch_member(t,w,tl,spaces.space_id,p) AS facts) member
       WHERE f.tenant_id=t AND f.world_id=w AND f.branch_timeline_id=tl
         AND member.facts->'categories' ? 'public_scene'
         AND member.facts->'grants' ? 'runtime:world-observe'))
$$;
REVOKE ALL ON FUNCTION clockgrove.feed_cursor_owner(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.feed_cursor_owner(text,text,text,text) TO clockgrove_runtime;
CREATE POLICY feed_cursor_owner ON clockgrove.member_feed_cursors
USING (clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,principal_id))
WITH CHECK (clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,principal_id));
GRANT SELECT, INSERT, UPDATE ON clockgrove.member_feed_cursors TO clockgrove_runtime;

-- Runtime cannot read membership rows directly; check the event's exact space at the owner.
CREATE FUNCTION clockgrove.summary_event_observable(t text, w text, tl text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
 SELECT clockgrove.runtime_can_access(t,'public_scene') AND clockgrove.world_is_ready(t,w)
   AND ((NOT EXISTS (
     SELECT 1 FROM clockgrove.fork_manifests f
     WHERE f.tenant_id=t AND f.world_id=w AND f.branch_timeline_id=tl
       AND f.manifest ? 'physicalMembershipHash') AND EXISTS (
     SELECT 1 FROM clockgrove.world_memberships m
     WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl AND m.space_id=s
       AND m.principal_id=clockgrove.runtime_principal_id()
       AND clockgrove.membership_in_force(m)
       AND 'runtime:world-observe'=ANY(m.grants)
       AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'))
     OR EXISTS (
       SELECT 1 FROM (SELECT clockgrove.physical_branch_member(t,w,tl,s,clockgrove.runtime_principal_id()) AS facts) member
       WHERE member.facts->'categories' ? 'public_scene'
         AND member.facts->'grants' ? 'runtime:world-observe'))
$$;
REVOKE ALL ON FUNCTION clockgrove.summary_event_observable(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.summary_event_observable(text,text,text,text) TO clockgrove_runtime;

-- Enumerate authority before touching journal ranges; hidden history is never a search domain.
CREATE FUNCTION clockgrove.summary_observable_spaces(t text, w text, tl text) RETURNS TABLE(space_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
 SELECT candidate.space_id FROM (
   SELECT m.space_id FROM clockgrove.world_memberships m
   WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=tl
     AND m.principal_id=clockgrove.runtime_principal_id()
     AND NOT EXISTS (SELECT 1 FROM clockgrove.fork_manifests f
       WHERE f.tenant_id=t AND f.world_id=w AND f.branch_timeline_id=tl
         AND f.manifest ? 'physicalMembershipHash')
   UNION
   SELECT spaces.space_id FROM clockgrove.fork_manifests f
   CROSS JOIN LATERAL jsonb_object_keys(f.physical_members) AS spaces(space_id)
   WHERE f.tenant_id=t AND f.world_id=w AND f.branch_timeline_id=tl
     AND f.manifest ? 'physicalMembershipHash'
 ) candidate
 WHERE clockgrove.feed_cursor_owner(t,w,tl,clockgrove.runtime_principal_id())
   AND clockgrove.summary_event_observable(t,w,tl,candidate.space_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.summary_observable_spaces(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.summary_observable_spaces(text,text,text) TO clockgrove_runtime;

CREATE INDEX events_summary_space_commit_idx ON clockgrove.journal_events
  (tenant_id,world_id,timeline_id,space_id,transaction_id,journal_position)
  WHERE privacy_class='public_scene';

-- The empty checkpoint starts at the timeline's birth, including an unmaterialized fork.
CREATE FUNCTION clockgrove.feed_cursor_baseline(t text, w text, tl text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog', 'clockgrove' AS $$
 SELECT CASE WHEN clockgrove.feed_cursor_owner(t,w,tl,clockgrove.runtime_principal_id())
 THEN coalesce(
   (SELECT (f.manifest->>'forkSimulationTime')::bigint FROM clockgrove.fork_manifests f
    WHERE f.tenant_id=t AND f.world_id=w AND f.branch_timeline_id=tl),
   (SELECT b.simulation_epoch FROM clockgrove_birth.world_birth_states b
    WHERE b.tenant_id=t AND b.world_id=w AND b.timeline_id=tl
    ORDER BY b.birth_version LIMIT 1),
   0) ELSE 0 END
$$;
REVOKE ALL ON FUNCTION clockgrove.feed_cursor_baseline(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.feed_cursor_baseline(text,text,text) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.guard_feed_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.principal_id)
   IS DISTINCT FROM (OLD.tenant_id,OLD.world_id,OLD.timeline_id,OLD.principal_id) THEN
   RAISE EXCEPTION 'cursor identity is immutable' USING ERRCODE='42501';
 END IF;
 IF TG_OP='UPDATE' AND (NEW.transaction_id,NEW.journal_position) < (OLD.transaction_id,OLD.journal_position) THEN
   NEW.transaction_id := OLD.transaction_id;
   NEW.journal_position := OLD.journal_position;
   NEW.simulation_time := OLD.simulation_time;
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER guard_feed_cursor BEFORE UPDATE ON clockgrove.member_feed_cursors
FOR EACH ROW EXECUTE FUNCTION clockgrove.guard_feed_cursor();
