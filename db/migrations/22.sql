-- A place owner's batch (issue 1968, part 3) takes clock controls, rule controls and ecology
-- interventions as their lone commands write them: the clock policy is fenced by value and written
-- after its act's append, and a batch holding a rule control or intervention takes the world row
-- FOR NO KEY UPDATE.
CREATE OR REPLACE FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_tenant text := p_place->>'tenantId';
  v_world text := p_place->>'worldId';
  v_timeline text := p_place->>'timelineId';
  v_partition text := p_place->>'partitionId';
  v_state clockgrove.partition_states%ROWTYPE;
  v_head bigint;
  v_epoch integer;
  v_content text;
  v_act jsonb;
  v_begun jsonb;
  v_results jsonb := '[]'::jsonb;
BEGIN
  IF v_tenant IS NULL OR v_world IS NULL OR v_timeline IS NULL OR v_partition IS NULL
     OR jsonb_typeof(p_acts) IS DISTINCT FROM 'array' OR jsonb_array_length(p_acts) = 0
     OR p_place->>'generation' IS NULL OR p_place->>'revision' IS NULL
     OR p_place->>'headSequence' IS NULL THEN
    RAISE EXCEPTION 'malformed place batch' USING ERRCODE = '22023';
  END IF;
  IF p_failure_stage IS NOT NULL AND p_failure_stage <> 'before-commit' THEN
    RAISE EXCEPTION 'unknown place batch failure stage' USING ERRCODE = '22023';
  END IF;
  -- The place is read and locked under the first act's authorization, as its lone command would.
  PERFORM set_config('app.tenant_id', v_tenant, true),
          set_config('lock_timeout', coalesce(p_place->>'lockTimeoutMs', '3000') || 'ms', true),
          set_config('app.principal_id', p_acts#>>'{0,authority,principalId}', true),
          set_config('app.privacy_ceiling', p_acts#>>'{0,authority,privacyCeiling}', true),
          set_config('app.caller_kind', coalesce(p_acts#>>'{0,authority,callerKind}', ''), true),
          set_config('app.authentication_method',
            coalesce(p_acts#>>'{0,authority,authenticationMethod}', ''), true);
  SELECT head.head_sequence, head.routing_epoch INTO v_head, v_epoch
    FROM clockgrove.timeline_partitions AS head
   WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline AND head.partition_id = v_partition
   FOR UPDATE;
  SELECT * INTO v_state FROM clockgrove.partition_states AS state
   WHERE state.tenant_id = v_tenant AND state.world_id = v_world AND state.timeline_id = v_timeline
     AND state.partition_id = v_partition
   FOR UPDATE;
  IF NOT FOUND OR v_head IS NULL THEN
    RAISE EXCEPTION 'journal route not found' USING ERRCODE = 'CG005';
  END IF;
  -- Heads and state first, then world and timeline, in the order a lone command takes them.
  -- A rule control or ecology intervention orders its event with physical commands in every
  -- partition of the world, so a batch holding one takes the world row as its lone command would.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_acts) AS acts(act)
              WHERE act->>'commandType' IN ('DisableRule', 'EnableRule', 'EcologyIntervention')) THEN
    PERFORM 1 FROM clockgrove.worlds AS world
      JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
     WHERE world.tenant_id = v_tenant AND world.world_id = v_world AND timeline.timeline_id = v_timeline
       AND world.lifecycle_status = 'ready' AND timeline.state = 'active' AND timeline.kind = 'live'
     FOR NO KEY UPDATE OF world FOR SHARE OF timeline;
  ELSE
    PERFORM 1 FROM clockgrove.worlds AS world
      JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
     WHERE world.tenant_id = v_tenant AND world.world_id = v_world AND timeline.timeline_id = v_timeline
       AND world.lifecycle_status = 'ready' AND timeline.state = 'active' AND timeline.kind = 'live'
     FOR SHARE OF world, timeline;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'journal route not found' USING ERRCODE = 'CG005';
  END IF;
  SELECT installation.content_hash INTO v_content
    FROM clockgrove_birth.pack_installations AS installation
   WHERE installation.tenant_id = v_tenant AND installation.world_id = v_world;
  IF v_state.clock_owner_generation::text IS DISTINCT FROM p_place->>'generation'
     OR v_state.revision::text IS DISTINCT FROM p_place->>'revision'
     OR v_head::text IS DISTINCT FROM p_place->>'headSequence'
     OR v_content IS DISTINCT FROM p_place->>'packContentHash'
     -- What can change without a new revision or head: an eventless chunk's continuation, the policy.
     OR v_state.continuation_hash IS DISTINCT FROM p_place->>'continuationHash'
     OR v_state.continuation_command_id IS DISTINCT FROM p_place->>'continuationCommandId'
     -- By value: the owner names a policy it wrote itself as its own canonical JSON.
     OR v_state.clock_policy IS DISTINCT FROM (p_place->>'clockPolicy')::jsonb
     OR (p_place ? 'routingEpoch' AND v_epoch::text IS DISTINCT FROM p_place->>'routingEpoch') THEN
    RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
      DETAIL = jsonb_build_object('generation', v_state.clock_owner_generation::text,
        'revision', v_state.revision::text, 'headSequence', v_head::text)::text;
  END IF;
  FOR v_act IN SELECT act FROM jsonb_array_elements(p_acts) AS acts(act) LOOP
    -- The fence above holds for this place only: every act must target it.
    IF v_act#>>'{begin,target,tenantId}' IS DISTINCT FROM v_tenant
       OR v_act#>>'{begin,target,worldId}' IS DISTINCT FROM v_world
       OR v_act#>>'{begin,target,timelineId}' IS DISTINCT FROM v_timeline
       OR v_act#>>'{begin,route,partitionId}' IS DISTINCT FROM v_partition THEN
      RAISE EXCEPTION 'place act outside its place' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.principal_id', v_act#>>'{authority,principalId}', true),
            set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true),
            set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true),
            set_config('app.caller_kind', coalesce(v_act#>>'{authority,callerKind}', ''), true),
            set_config('app.authentication_method',
              coalesce(v_act#>>'{authority,authenticationMethod}', ''), true);
    IF v_act#>>'{authority,correlationId}' IS NOT NULL THEN
      PERFORM set_config('application_name', v_act#>>'{authority,correlationId}', true);
    END IF;
    PERFORM set_config('app.trace_id', coalesce(v_act#>>'{authority,traceId}', ''), true);
    v_begun := clockgrove.begin_command(decode(v_act->>'commandBytes', 'hex'), v_act->'begin');
    IF v_begun->>'status' IS DISTINCT FROM 'begun' THEN
      RAISE EXCEPTION 'place act already decided' USING ERRCODE = 'CG041',
        DETAIL = v_act#>>'{begin,commandId}';
    END IF;
    IF v_begun#>>'{aggregate,revision}' IS DISTINCT FROM v_act->>'basisRevision' THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_begun#>>'{aggregate,revision}')::text;
    END IF;
    -- What the act's routine decisions read, under the world owner's ceiling, before its append.
    IF v_act ? 'cognition' THEN
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,ownerCeiling}', true),
              set_config('app.world_step', v_world, true),
              set_config('app.world_step_timeline', v_timeline, true);
      INSERT INTO clockgrove.decision_utility_inputs
        (tenant_id, timeline_id, partition_id, command_id, draft_index, principal_id,
         authority_decision_id, document, input_hash)
      SELECT v_tenant, v_timeline, v_partition, v_act#>>'{begin,commandId}', (capture.ordinal - 1)::integer,
             v_act#>>'{authority,principalId}', v_act#>>'{begin,authorityDecision,authorityDecisionId}',
             (capture.item->>'document')::json, capture.item->>'hash'
        FROM jsonb_array_elements(v_act#>'{cognition,captures}') WITH ORDINALITY AS capture(item, ordinal);
      INSERT INTO clockgrove.decision_cognition_reads
        (tenant_id, timeline_id, partition_id, command_id, draft_index, object_id, simulation_time,
         privacy_class, document_version, document, reads_hash, principal_id, authority_decision_id)
      SELECT v_tenant, v_timeline, v_partition, v_act#>>'{begin,commandId}', item.draft_index,
             item.object_id, item.simulation_time::bigint, 'private_cognition', item.document_version,
             item.document, item.reads_hash, v_act#>>'{authority,principalId}',
             v_act#>>'{begin,authorityDecision,authorityDecisionId}'
        FROM jsonb_to_recordset(v_act#>'{cognition,records}') AS item(draft_index integer,
             object_id text, simulation_time text, document_version integer, document jsonb,
             reads_hash text);
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true),
              set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true);
    END IF;
    v_results := v_results || jsonb_build_array(clockgrove.append_command(v_act->'append'));
    -- A clock control's policy, in the transaction that appends its change, as a lone command writes it.
    IF v_act ? 'clockPolicy' THEN
      UPDATE clockgrove.partition_states SET clock_policy = v_act->'clockPolicy'
       WHERE tenant_id = v_tenant AND timeline_id = v_timeline AND partition_id = v_partition;
    END IF;
    -- The graph its committed events project, as the world's system principal (issue 543).
    IF v_act ? 'graph' THEN
      PERFORM set_config('app.principal_id', 'system:world:' || v_world, true),
              set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["public_scene"]}', true);
      PERFORM clockgrove.project_world_graph(v_tenant, v_world, v_timeline, v_act->'graph');
    END IF;
  END LOOP;
  IF p_failure_stage = 'before-commit' THEN
    RAISE EXCEPTION 'injected failure before place batch commit';
  END IF;
  RETURN v_results;
END;
$$;
