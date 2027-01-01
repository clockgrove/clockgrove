-- A cold look has to decide whether it may claim a feed before the pack
-- reaches the owner. Keep the same row security as a direct resource read.
CREATE FUNCTION clockgrove.look_entry(t text,w text)
RETURNS jsonb LANGUAGE sql STABLE
SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object('opening', policy->>'opening',
    'denied', ARRAY(SELECT room->>'id' FROM jsonb_array_elements(policy->'spaces') room
      -- Match KeptLooks for the occupant of a built or cleared commons lot.
      WHERE room ? 'denyEntry' AND NOT (coalesce(policy#>'{commons,lots}','[]'::jsonb) ? (room->>'id'))))
  FROM clockgrove_birth.pack_installations i
  JOIN clockgrove_birth.pack_artifact_resources r USING (tenant_id,pack_id,pack_version)
  CROSS JOIN LATERAL (SELECT convert_from(r.content,'UTF8')::jsonb AS policy) decoded
  WHERE i.tenant_id=t AND i.world_id=w AND r.resource_kind='policies'
    AND policy->>'type'='clockgrove.visitor-policy'
$$;
REVOKE ALL ON FUNCTION clockgrove.look_entry(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.look_entry(text,text) TO clockgrove_runtime;
