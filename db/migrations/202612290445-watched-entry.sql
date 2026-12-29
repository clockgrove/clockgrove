-- Only a command member may ask. Match the scene anchor for observers without a
-- body here. The owner checks standing visitors separately under the action lock.
CREATE FUNCTION clockgrove.watched_entry(t text, w text, tl text, s text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH home AS (
    SELECT coalesce(clockgrove.home_of_space(t, w, s), s) AS space_id
  ), members AS (
    SELECT m.space_id, m.principal_id, m.membership_id, m.persona_id, m.roles, m.grants, m.privacy_ceiling
    FROM clockgrove.world_memberships m
    WHERE (m.tenant_id, m.world_id, m.timeline_id) = (t, w, tl)
      AND clockgrove.membership_reaches(t, w, m.space_id, (SELECT space_id FROM home))
      AND clockgrove.membership_in_force(m)
  ), bodies AS (
    SELECT CASE WHEN b.collection='visitor' THEN b.row_key::jsonb END AS identity,
           field#>>'{1,1}' AS room
    FROM clockgrove.timeline_partitions p
    JOIN clockgrove.partition_state_rows b USING (tenant_id, timeline_id, partition_id)
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN b.collection='visitor' THEN b.value->1 END) field
    WHERE (p.tenant_id, p.world_id, p.timeline_id, p.space_id) = (t, w, tl, (SELECT space_id FROM home))
      AND b.collection = 'visitor' AND field->>0='spaceId' AND field->1->>0='string'
  ), speaker AS (
    SELECT b.room FROM members m
    LEFT JOIN bodies b ON b.identity = jsonb_build_array(m.principal_id, m.membership_id, m.persona_id)
    WHERE m.space_id = s AND m.principal_id = clockgrove.runtime_principal_id()
      AND 'runtime:world-command' = ANY (m.grants)
  )
  SELECT clockgrove.has_runtime_context(t) AND EXISTS (
    SELECT FROM speaker, members m
    WHERE m.principal_id <> clockgrove.runtime_principal_id()
      AND 'runtime:world-observe' = ANY (m.grants)
      AND m.privacy_ceiling->'allowedCategories' ? 'public_scene'
      AND NOT EXISTS (SELECT FROM bodies b
        WHERE b.identity = jsonb_build_array(m.principal_id, m.membership_id, m.persona_id))
      AND (speaker.room IS NULL OR speaker.room = CASE WHEN 'world-watcher' = ANY (m.roles) THEN (
        SELECT convert_from(r.content,'UTF8')::jsonb->>'entrySpaceId'
        FROM clockgrove_birth.pack_installations i
        JOIN clockgrove_birth.pack_artifact_resources r USING (tenant_id, pack_id, pack_version)
        WHERE i.tenant_id=t AND i.world_id=w AND r.resource_kind='policies'
          AND convert_from(r.content,'UTF8')::jsonb->>'type'='clockgrove.visitor-policy'
      ) ELSE m.space_id END)
  )
$$;
REVOKE ALL ON FUNCTION clockgrove.watched_entry(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.watched_entry(text,text,text,text) TO clockgrove_runtime;

DROP FUNCTION clockgrove.prepare_world_act(text, text, text, text, text, text, text, bytea, text, text, text, text[]);
CREATE FUNCTION clockgrove.prepare_world_act(
    p_tenant_id text, p_world_id text, p_timeline_id text, p_space_id text, p_principal_id text,
    p_external_identity_id text, p_command_id text, p_command_bytes bytea, p_needed_command_id text,
    p_correlation_id text, p_judge_call text, p_resource_kinds text[])
RETURNS TABLE(tenant_member boolean, standing text, status text, result jsonb, attribution jsonb,
    command_bytes bytea, needed_status text, needed_command_bytes bytea, ready boolean, mode text,
    reason text, partition_id text, space_id text, stream_id text, routing_epoch text, revision text,
    timeline_kind text, branch_member jsonb, admission jsonb, resource_kinds text[],
    resource_paths text[], resource_contents bytea[], invited_players boolean, player_mentions jsonb,
    watched_entry boolean)
    LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path TO pg_catalog AS $$
#variable_conflict use_column
DECLARE
  v_standing text;
  v_receipt clockgrove.command_receipts%ROWTYPE;
  v_answered clockgrove.command_receipts%ROWTYPE;
  v_needed clockgrove.command_receipts%ROWTYPE;
  v_act record;
  v_admission jsonb;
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
    RETURN QUERY SELECT false, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::bytea,
      NULL::text, NULL::bytea, false, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text[], NULL::text[],
      NULL::bytea[], NULL::boolean, NULL::jsonb, NULL::boolean;
    RETURN;
  END IF;
  IF p_external_identity_id IS NOT NULL THEN
    v_standing := clockgrove.caller_membership_stamp(
      p_tenant_id, p_world_id, p_timeline_id, p_space_id, p_principal_id, p_external_identity_id);
  END IF;
  FOR v_receipt IN
    SELECT receipt.* FROM clockgrove.command_receipts receipt
     WHERE receipt.tenant_id = p_tenant_id AND receipt.command_id IN (p_command_id, p_needed_command_id)
       AND NOT EXISTS (
         SELECT 1 FROM clockgrove.timelines branch
          WHERE branch.retired_at IS NOT NULL
            AND (branch.tenant_id, branch.world_id, branch.timeline_id) =
                (receipt.tenant_id, receipt.target_address->>'worldId',
                 receipt.target_address->>'timelineId'))
  LOOP
    IF v_receipt.command_id IS DISTINCT FROM p_command_id THEN
      v_needed := v_receipt;
    ELSIF p_command_bytes IS NULL OR (v_receipt.command_bytes = p_command_bytes
          AND v_receipt.status IN ('committed', 'rejected')) THEN
      v_answered := v_receipt;
    END IF;
  END LOOP;
  IF v_answered.status IN ('committed', 'rejected') THEN
    RETURN QUERY SELECT true, v_standing, v_answered.status, v_answered.result,
      v_answered.attribution, v_answered.command_bytes, v_needed.status, v_needed.command_bytes,
      NULL::boolean, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::text[], NULL::text[], NULL::bytea[], NULL::boolean, NULL::jsonb, NULL::boolean;
    RETURN;
  END IF;
  SELECT EXISTS (SELECT 1 FROM clockgrove.worlds world
                  WHERE world.tenant_id = p_tenant_id AND world.world_id = p_world_id
                    AND world.lifecycle_status = 'ready') AS ready,
         held.mode, held.reason, line.kind, placed.*
    INTO v_act
    FROM (SELECT 1) AS act
    LEFT JOIN LATERAL clockgrove.world_mode(
      p_tenant_id, p_world_id, p_timeline_id, p_space_id) AS held ON true
    LEFT JOIN clockgrove.timelines AS line ON line.tenant_id = p_tenant_id
      AND line.world_id = p_world_id AND line.timeline_id = p_timeline_id
    LEFT JOIN LATERAL (
      SELECT head.partition_id, head.space_id, stream.stream_id,
             head.routing_epoch::text AS routing_epoch, state.revision::text AS revision,
             count(*) OVER () AS places
        FROM clockgrove.timeline_partitions AS head
        JOIN clockgrove.streams AS stream USING (tenant_id, world_id, timeline_id, partition_id, space_id)
        JOIN clockgrove.partition_states AS state
          USING (tenant_id, world_id, timeline_id, partition_id, space_id)
        JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id, timeline_id)
        JOIN clockgrove_birth.pack_installations AS installation USING (tenant_id, world_id)
       WHERE head.tenant_id = p_tenant_id AND head.world_id = p_world_id
         AND head.timeline_id = p_timeline_id AND head.space_id = p_space_id
         AND timeline.state = 'active') AS placed ON placed.places = 1;
  IF p_judge_call IS NOT NULL AND v_answered.status IS NULL AND v_act.ready
     AND v_act.partition_id IS NOT NULL
     AND coalesce(v_act.mode, 'active') NOT IN ('read_only', 'paused') THEN
    BEGIN
      SELECT to_jsonb(asked) INTO v_admission FROM clockgrove.admit_space_usage(
        p_tenant_id, p_world_id, p_timeline_id, p_space_id, 'personal_details', p_judge_call) AS asked;
    EXCEPTION WHEN OTHERS THEN
      v_admission := NULL;
    END;
  END IF;
  RETURN QUERY
  SELECT true, v_standing, v_answered.status, v_answered.result, v_answered.attribution,
         v_answered.command_bytes, v_needed.status, v_needed.command_bytes,
         v_act.ready, v_act.mode, v_act.reason, v_act.partition_id, v_act.space_id,
         v_act.stream_id, v_act.routing_epoch, v_act.revision, v_act.kind,
         clockgrove.physical_branch_member(
           p_tenant_id, p_world_id, p_timeline_id, p_space_id, p_principal_id),
         v_admission, installed.kinds, installed.paths, installed.contents,
         CASE WHEN p_judge_call IS NOT NULL THEN clockgrove.invited_players(
           p_tenant_id, p_world_id, p_timeline_id, p_space_id) END,
         CASE WHEN p_judge_call IS NOT NULL AND v_answered.status IS NULL AND v_act.ready THEN (
           SELECT jsonb_agg(DISTINCT (
             SELECT jsonb_object_agg(field->>0, field#>>'{1,1}')
               FROM jsonb_array_elements(body.value->1) AS field
              WHERE field->>0 IN ('principalId','personaId','worldMembershipId','playerName')
           ))
             FROM clockgrove.partition_state_rows body
             JOIN clockgrove.timeline_partitions home USING (tenant_id,timeline_id,partition_id)
            WHERE body.tenant_id = p_tenant_id AND home.world_id = p_world_id
              AND body.timeline_id = p_timeline_id AND body.collection = 'visitor'
         ) END,
         CASE WHEN p_judge_call IS NOT NULL AND v_answered.status IS NULL AND v_act.ready THEN
           clockgrove.watched_entry(p_tenant_id, p_world_id, p_timeline_id, p_space_id) END
    FROM (SELECT array_agg(resource.resource_kind ORDER BY resource.path) AS kinds,
                 array_agg(resource.path ORDER BY resource.path) AS paths,
                 array_agg(resource.content ORDER BY resource.path) AS contents
            FROM clockgrove_birth.pack_installations AS installation
            JOIN clockgrove_birth.pack_artifact_resources AS resource
              USING (tenant_id, pack_id, pack_version)
           WHERE installation.tenant_id = p_tenant_id AND installation.world_id = p_world_id
             AND p_resource_kinds IS NOT NULL
             AND (p_resource_kinds = '{}' OR resource.resource_kind = ANY(p_resource_kinds))) AS installed;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.prepare_world_act(text, text, text, text, text, text, text, bytea, text, text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.prepare_world_act(text, text, text, text, text, text, text, bytea, text, text, text, text[]) TO clockgrove_runtime;
