-- A watcher has no visitor body. Only the screening decision needs to know the entry
-- has an audience. A caller without command authority learns nothing, even of other worlds.
CREATE FUNCTION clockgrove.watched_entry(t text, w text, tl text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.has_runtime_context(t) AND EXISTS (
    SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.principal_id)
        = (t, w, tl, s, clockgrove.runtime_principal_id())
      AND 'runtime:world-command' = ANY (m.grants) AND clockgrove.membership_in_force(m)
  ) AND EXISTS (
    SELECT FROM clockgrove.world_memberships m
    WHERE (m.tenant_id, m.world_id, m.timeline_id) = (t, w, tl)
      AND 'world-watcher' = ANY (m.roles) AND 'runtime:world-observe' = ANY (m.grants)
      AND clockgrove.membership_in_force(m)
  )
$$;
REVOKE ALL ON FUNCTION clockgrove.watched_entry(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.watched_entry(text,text,text,text) TO clockgrove_runtime;
