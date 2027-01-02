-- Retention follows the world even before a player arrives or after they step out.
CREATE FUNCTION clockgrove.media_expires_with_world(t text,w text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.has_runtime_context(t) AND EXISTS (
    SELECT FROM clockgrove_birth.kept_worlds k
    JOIN clockgrove.world_memberships m USING (tenant_id,world_id)
    WHERE k.tenant_id=t AND k.world_id=w
      AND m.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
  )
$$;
REVOKE ALL ON FUNCTION clockgrove.media_expires_with_world(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_expires_with_world(text,text) TO clockgrove_runtime;
