-- Resolve a destination before guest admission. Only enter_world decides whether it may be used.
CREATE FUNCTION clockgrove.entry_home(tenants text[], asked text, words text)
RETURNS TABLE(tenant_id text, town text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT k.tenant_id, k.town_world_id
  FROM clockgrove_birth.world_invitations i
  JOIN clockgrove_birth.kept_worlds k USING (tenant_id,world_id)
  WHERE i.tenant_id = ANY(tenants) AND i.digest = words AND asked IS NULL
  UNION ALL
  SELECT k.tenant_id, k.town_world_id
  FROM clockgrove_birth.kept_worlds k
  WHERE k.tenant_id = ANY(tenants) AND k.world_id = asked AND words IS NULL
    AND k.entry = 'anyone' AND NOT k.surrendered
$$;
REVOKE ALL ON FUNCTION clockgrove.entry_home(text[],text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.entry_home(text[],text,text) TO clockgrove_runtime;
