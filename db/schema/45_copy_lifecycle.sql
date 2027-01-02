-- Only owner copies have an idle deadline. Paired experiments and authoring
-- workflows keep their own lifecycle. Writers already lock the event counter.
ALTER TABLE clockgrove.timelines ADD COLUMN copy_active_at timestamptz;
GRANT INSERT (copy_active_at) ON clockgrove.timelines TO clockgrove_runtime;
CREATE INDEX timelines_idle_copies ON clockgrove.timelines (copy_active_at)
  WHERE kind='branch' AND state='active' AND copy_active_at IS NOT NULL;

CREATE FUNCTION clockgrove.touch_copy() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  NEW.copy_active_at := greatest(OLD.copy_active_at,statement_timestamp());
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION clockgrove.touch_copy() FROM PUBLIC;
CREATE TRIGGER touch_copy BEFORE UPDATE OF own_event_count ON clockgrove.timelines
  FOR EACH ROW WHEN (OLD.copy_active_at IS NOT NULL AND NEW.own_event_count > OLD.own_event_count)
  EXECUTE FUNCTION clockgrove.touch_copy();

CREATE FUNCTION clockgrove.close_copy(t text,w text,tl text,s text,member text,child text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.timelines SET state='archived'
   WHERE (tenant_id,world_id,parent_timeline_id,timeline_id)=(t,w,tl,child)
     AND kind='branch' AND copy_active_at IS NOT NULL AND retired_at IS NULL
     AND clockgrove.fork_point_owner(t,w,tl,s,member)
   RETURNING true
$$;
REVOKE ALL ON FUNCTION clockgrove.close_copy(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.close_copy(text,text,text,text,text,text) TO clockgrove_runtime;

-- Coalesce polling for a minute per copy across all readers. A concurrent
-- update rechecks the predicate under the row lock. Events still touch immediately.
CREATE FUNCTION clockgrove.mark_copy_read(t text,w text,tl text,s text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.timelines SET copy_active_at=statement_timestamp()
   WHERE (tenant_id,world_id,timeline_id)=(t,w,tl)
     AND kind='branch' AND state='active' AND retired_at IS NULL
     AND copy_active_at <= statement_timestamp()-interval '1 minute'
     AND clockgrove.physical_branch_member(t,w,tl,s,clockgrove.runtime_principal_id())->'grants'
       ?| ARRAY['runtime:world-command','runtime:world-observe','runtime:world-inspect']
$$;
REVOKE ALL ON FUNCTION clockgrove.mark_copy_read(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.mark_copy_read(text,text,text,text) TO clockgrove_runtime;

-- One world's capacity per tick, or that world's own slots before admission.
CREATE FUNCTION clockgrove.close_idle_copies(t text,w text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH due AS (
    SELECT tenant_id, timeline_id FROM clockgrove.timelines
     WHERE kind='branch' AND state='active' AND copy_active_at <= statement_timestamp()-interval '14 days'
       AND ((t IS NULL AND w IS NULL) OR (tenant_id,world_id)=(t,w))
     ORDER BY copy_active_at LIMIT 8 FOR UPDATE SKIP LOCKED
  )
  UPDATE clockgrove.timelines b SET state='archived' FROM due
   WHERE (b.tenant_id,b.timeline_id)=(due.tenant_id,due.timeline_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.close_idle_copies(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.close_idle_copies(text,text) TO clockgrove_runtime;
