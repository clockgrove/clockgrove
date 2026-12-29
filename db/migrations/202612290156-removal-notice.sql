-- A return by world id has no destination token. Only the caller can see their own removal.
CREATE FUNCTION clockgrove.removal_notice(t text, town text, w text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.has_runtime_context(t) AND EXISTS (
    SELECT FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.world_memberships m USING (tenant_id, world_id)
    JOIN clockgrove.timelines l USING (tenant_id, world_id, timeline_id)
    WHERE k.tenant_id=t AND k.town_world_id=town AND k.world_id=w AND NOT k.surrendered
      AND l.kind='live' AND l.state='active'
      AND m.principal_id=clockgrove.runtime_principal_id()
      AND clockgrove.membership_in_force(m,true) AND m.banned_at IS NOT NULL
      AND 'player-removed'=ANY(m.roles))
$$;
REVOKE ALL ON FUNCTION clockgrove.removal_notice(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.removal_notice(text,text,text) TO clockgrove_runtime;
