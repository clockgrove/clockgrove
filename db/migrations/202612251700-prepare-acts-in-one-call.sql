-- What a world act asks before it reaches its place (issue 2051), in one statement on one connection:
-- whether the caller still stands (and the stamp a remembered caller is checked against), whether the
-- command already has a receipt, whether the world is ready, the space's mode and where the act goes.
--
-- SECURITY INVOKER: it reads only what the calling role reads under row security. It installs the
-- caller for its own transaction, as `installAuthorization` does, always with an empty privacy
-- ceiling. Not a member of the tenant: `tenant_member` false and nothing else.
--
-- `p_command_bytes` given, the receipt is returned only when it decided exactly those bytes; NULL,
-- whatever its status, for a retry the server rebuilds from the bytes first accepted. As for every
-- operational retry, a retired branch's receipt reads as absent. The place is NULL when the space has no
-- active placement in an installed world; one row is returned for each placement it has.
CREATE FUNCTION clockgrove.prepare_world_act(
    p_tenant_id text, p_world_id text, p_timeline_id text, p_space_id text, p_principal_id text,
    p_external_identity_id text, p_command_id text, p_command_bytes bytea, p_correlation_id text)
RETURNS TABLE(tenant_member boolean, standing text, status text, result jsonb, attribution jsonb,
    command_bytes bytea, ready boolean, mode text, reason text, partition_id text, space_id text,
    stream_id text, routing_epoch text, revision text)
    LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path TO pg_catalog AS $$
#variable_conflict use_column
BEGIN
  PERFORM set_config('app.tenant_id', p_tenant_id, true),
          set_config('app.principal_id', p_principal_id, true),
          set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":[]}', true),
          set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true),
          set_config('app.caller_kind', '', true), set_config('app.authentication_method', '', true),
          set_config('application_name',
            coalesce(p_correlation_id, current_setting('application_name')), true);
  IF NOT EXISTS (SELECT 1 FROM clockgrove.tenant_principals member
                  WHERE member.tenant_id = p_tenant_id AND member.principal_id = p_principal_id) THEN
    RETURN QUERY SELECT false, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::bytea, false,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  RETURN QUERY
  SELECT true,
         CASE WHEN p_external_identity_id IS NOT NULL THEN clockgrove.caller_membership_stamp(
           p_tenant_id, p_world_id, p_timeline_id, p_space_id, p_principal_id,
           p_external_identity_id) END,
         answered.status, answered.result, answered.attribution, answered.command_bytes,
         EXISTS (SELECT 1 FROM clockgrove.worlds world
                  WHERE world.tenant_id = p_tenant_id AND world.world_id = p_world_id
                    AND world.lifecycle_status = 'ready'),
         held.mode, held.reason,
         placed.partition_id, placed.space_id, placed.stream_id, placed.routing_epoch, placed.revision
    FROM (SELECT 1) AS act
    LEFT JOIN LATERAL (
      SELECT receipt.status, receipt.result, receipt.attribution, receipt.command_bytes
        FROM clockgrove.command_receipts receipt
       WHERE receipt.tenant_id = p_tenant_id AND receipt.command_id = p_command_id
         AND (p_command_bytes IS NULL OR (receipt.command_bytes = p_command_bytes
              AND receipt.status IN ('committed', 'rejected')))
         AND NOT EXISTS (
           SELECT 1 FROM clockgrove.timelines branch
            WHERE branch.retired_at IS NOT NULL
              AND (branch.tenant_id, branch.world_id, branch.timeline_id) =
                  (receipt.tenant_id, receipt.target_address->>'worldId',
                   receipt.target_address->>'timelineId'))) AS answered ON true
    LEFT JOIN LATERAL clockgrove.world_mode(
      p_tenant_id, p_world_id, p_timeline_id, p_space_id) AS held ON true
    LEFT JOIN LATERAL (
      SELECT head.partition_id, head.space_id, stream.stream_id,
             head.routing_epoch::text AS routing_epoch, state.revision::text AS revision
        FROM clockgrove.timeline_partitions AS head
        JOIN clockgrove.streams AS stream USING (tenant_id, world_id, timeline_id, partition_id, space_id)
        JOIN clockgrove.partition_states AS state
          USING (tenant_id, world_id, timeline_id, partition_id, space_id)
        JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id, timeline_id)
        JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
       WHERE head.tenant_id = p_tenant_id AND head.world_id = p_world_id
         AND head.timeline_id = p_timeline_id AND head.space_id = p_space_id
         AND timeline.state = 'active') AS placed ON true;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.prepare_world_act(text, text, text, text, text, text, text, bytea, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.prepare_world_act(text, text, text, text, text, text, text, bytea, text) TO clockgrove_runtime;
