-- What a world act's remembered caller rests on (issue 1970), for the caller's own tenant and
-- principal only: the scope's own membership row (on a branch, the live row its fork manifest
-- inherits), the timeline, readiness, the identity link and principal, and the workspace membership.
-- Each row enters with its xmin, so an update between a stamp and a later read never brings the
-- stamp back. NULL, nothing is remembered: for anyone else, for a revoked link or principal, or
-- with no row the world reader could admit.
CREATE FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text, e text) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(facts.own, facts.inherited, facts.timeline,
      clockgrove.branch_membership_revoked(t, w, tl, s, p), clockgrove.world_is_ready(t, w),
      facts.links, facts.principal, facts.workspace)::text, 'UTF8')), 'hex')
  FROM (SELECT
      (SELECT jsonb_agg(jsonb_build_array(m.xmin::text, to_jsonb(m))) FROM clockgrove.world_memberships m
        WHERE m.tenant_id = t AND m.world_id = w AND m.timeline_id = tl AND m.space_id = s
          AND m.principal_id = p AND clockgrove.membership_in_force(m, true)) AS own,
      (SELECT jsonb_agg(jsonb_build_array(live.xmin::text, to_jsonb(live), cut.fork_request_id,
                cut.physical_members #> ARRAY[s, p]))
         FROM clockgrove.fork_manifests cut
         JOIN clockgrove.world_memberships live ON live.tenant_id = t AND live.world_id = w
          AND live.timeline_id = cut.parent_timeline_id AND live.space_id = s AND live.principal_id = p
          AND clockgrove.membership_in_force(live)
        WHERE cut.tenant_id = t AND cut.world_id = w AND cut.branch_timeline_id = tl) AS inherited,
      (SELECT jsonb_build_array(x.kind, x.retired_at IS NOT NULL) FROM clockgrove.timelines x
        WHERE x.tenant_id = t AND x.world_id = w AND x.timeline_id = tl) AS timeline,
      (SELECT jsonb_agg(jsonb_build_array(k.xmin::text, to_jsonb(k)) ORDER BY k.issuer, k.subject)
         FROM clockgrove_management.identity_links k
        WHERE k.principal_id = p OR k.external_identity_id = e) AS links,
      (SELECT jsonb_agg(jsonb_build_array(x.xmin::text, to_jsonb(x)))
         FROM clockgrove_management.principals x WHERE x.principal_id = p) AS principal,
      (SELECT jsonb_agg(jsonb_build_array(x.xmin::text, to_jsonb(x)) ORDER BY x.membership_id)
         FROM clockgrove_management.workspace_memberships x
        WHERE x.tenant_id = t AND x.principal_id = p) AS workspace) facts
  WHERE t = clockgrove.runtime_tenant_id() AND p = clockgrove.runtime_principal_id()
    AND EXISTS (SELECT 1 FROM clockgrove_management.identity_links k
                  JOIN clockgrove_management.principals x ON x.principal_id = k.principal_id
                 WHERE k.external_identity_id = e AND k.principal_id = p
                   AND k.revoked_at IS NULL AND x.revoked_at IS NULL)
    AND CASE facts.timeline ->> 0 WHEN 'live' THEN facts.own IS NOT NULL
          WHEN 'branch' THEN facts.inherited IS NOT NULL ELSE false END
$$;
REVOKE ALL ON FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text, e text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.caller_membership_stamp(t text, w text, tl text, s text, p text, e text) TO clockgrove_runtime;
