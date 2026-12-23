-- A digest of everything the world reader's answer rests on for the caller's own scope, so a world
-- act can confirm a remembered authority is still current (issue 1970). NULL for anyone else.
CREATE FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.membership_id) FROM clockgrove.world_memberships m
        WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
          AND m.principal_id = p AND clockgrove.membership_in_force(m, true)),
      (SELECT jsonb_build_array(x.kind, x.retired_at IS NOT NULL) FROM clockgrove.timelines x
        WHERE x.tenant_id = t AND x.world_id = w AND x.timeline_id = tl),
      clockgrove.world_is_ready(t, w))::text, 'UTF8')), 'hex')
  WHERE t = clockgrove.runtime_tenant_id() AND p = clockgrove.runtime_principal_id()
$$;
REVOKE ALL ON FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text) TO clockgrove_runtime;
