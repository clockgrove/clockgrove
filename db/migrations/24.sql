-- A place owner's batch (issue 1968, part 6) takes visitor acts, acts whose decisions read learned
-- cognition, and policy proposals. It checks again what each read beside the place.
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
  -- An actor's learned cognition changes only with one of these events, whose sequence only grows.
  -- Read as the world's owner reads it; each act below installs its own caller again.
  IF p_place ? 'learned' THEN
    PERFORM set_config('app.privacy_ceiling', p_acts#>>'{0,authority,ownerCeiling}', true),
            set_config('app.world_step', v_world, true),
            set_config('app.world_step_timeline', v_timeline, true);
    IF EXISTS (
      SELECT 1 FROM jsonb_to_recordset(p_place->'learned') AS held(actor_id text, version text)
       WHERE held.version IS DISTINCT FROM (
         SELECT coalesce(max(learned.actor_sequence), 0)::text FROM clockgrove.cognitive_events AS learned
          WHERE learned.tenant_id = v_tenant AND learned.world_id = v_world
            AND learned.timeline_id = v_timeline AND learned.actor_id = held.actor_id
            AND learned.event_type = ANY (ARRAY['BeliefRevised'::text, 'ConsolidationRecorded'::text,
              'EpisodeAccessibilityChanged'::text, 'EpisodeRecorded'::text]))
    ) THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_state.revision::text)::text;
    END IF;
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
    -- The memberships read here stay locked until the batch commits, as a lone visitor command's do.
    IF v_act ? 'visitor' AND NOT clockgrove.visitor_authorized(v_tenant, v_world, v_timeline, v_partition,
         v_act#>>'{begin,route,spaceId}', v_act#>>'{visitor,membershipId}', v_act#>>'{visitor,personaId}',
         ARRAY(SELECT jsonb_array_elements_text(v_act#>'{visitor,roles}'))) THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act#>>'{begin,commandId}';
    END IF;
    IF v_act ? 'reached' AND EXISTS (
         SELECT 1 FROM jsonb_to_recordset(v_act->'reached') AS other(event_id text, authorized boolean)
          WHERE other.authorized IS DISTINCT FROM clockgrove.visitor_authorized(v_tenant, v_world,
            v_timeline, v_partition, v_act#>>'{begin,route,spaceId}', v_act#>>'{visitor,membershipId}',
            v_act#>>'{visitor,personaId}', NULL, other.event_id)) THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_begun#>>'{aggregate,revision}')::text;
    END IF;
    IF v_act ? 'bringing' AND NOT EXISTS (
         SELECT 1 FROM clockgrove.media_desk_items AS desk
          WHERE desk.tenant_id = v_tenant AND desk.world_id = v_world
            AND desk.item_id = v_act#>>'{bringing,item}' AND desk.kind = v_act#>>'{bringing,kind}'
            AND desk.state IN ('kept', 'words') AND desk.principal_id = clockgrove.runtime_principal_id()
            AND encode(sha256(convert_to(desk.words, 'UTF8')), 'hex') = v_act#>>'{bringing,wordsSha256}') THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act#>>'{begin,commandId}';
    END IF;
    IF v_act ? 'proposal' THEN
      PERFORM 1 FROM clockgrove.run_steps AS step
        JOIN clockgrove.agent_runs AS run USING (tenant_id, run_id, session_id)
        JOIN clockgrove.conversation_sessions AS session USING (tenant_id, session_id)
       WHERE step.tenant_id = v_tenant AND step.evaluation_id = v_act#>>'{proposal,evaluationId}'
         AND step.kind = 'policy_evaluation' AND step.outcome_code = 'evaluated'
         AND step.status = 'succeeded' AND step.policy_proposal_hash = v_act#>>'{proposal,hash}'
         AND run.world_id = v_world AND run.timeline_id = v_timeline AND run.partition_id = v_partition
         AND run.actor_id = v_act#>>'{proposal,actorId}'
         AND run.principal_id = clockgrove.runtime_principal_id()
         AND session.actor_id = run.actor_id AND session.world_id = run.world_id
         AND session.timeline_id = run.timeline_id AND session.state IN ('active', 'archived')
         AND clockgrove.runtime_actor_memory_reader(session.tenant_id, session.world_id,
           session.timeline_id, session.actor_id)
         FOR NO KEY UPDATE OF session;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
          DETAIL = v_act#>>'{begin,commandId}';
      END IF;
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
    -- What a visitor sensed or heard is private evidence, appended under that ceiling alone.
    IF v_act->'evidence' = 'true'::jsonb THEN
      PERFORM set_config('app.privacy_ceiling',
        '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}', true);
    END IF;
    v_results := v_results || jsonb_build_array(clockgrove.append_command(v_act->'append'));
    IF v_act->'evidence' = 'true'::jsonb THEN
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true);
    END IF;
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

-- The world's owner reads which of a place's listeners are still visitors before a command is open.
CREATE OR REPLACE FUNCTION clockgrove.visitor_authorized(t text,w text,tl text,p text,s text,membership text,persona text, expected_roles text[] DEFAULT NULL, recipient_event text DEFAULT NULL)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH route AS MATERIALIZED (
    SELECT coalesce(l.parent_timeline_id,tl) AS live_id, f.physical_members->s AS members,
      (head->>'headSequence')::bigint AS cut
    FROM clockgrove.timeline_partitions h
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=t AND f.world_id=w
      AND f.branch_timeline_id=tl AND f.parent_timeline_id=l.parent_timeline_id
    LEFT JOIN LATERAL jsonb_array_elements(f.manifest->'partitionHeads') head
      ON head->>'partitionId'=p AND head->>'spaceId'=s
    WHERE t=clockgrove.runtime_tenant_id() AND h.tenant_id=t AND h.world_id=w AND h.timeline_id=tl
      AND h.partition_id=p AND h.space_id=s AND l.state='active' AND clockgrove.world_is_ready(t,w)
      AND (l.kind='live' OR (l.kind='branch' AND l.retired_at IS NULL AND head IS NOT NULL))
  ), participants AS MATERIALIZED (
    SELECT clockgrove.runtime_principal_id() AS principal_id, membership AS membership_id,
      persona AS persona_id,true AS is_sender
    UNION ALL
    SELECT e.principal_id,e.attribution->>'worldMembershipId',e.attribution->>'personaId',false
      FROM route JOIN clockgrove.events e ON e.tenant_id=t AND e.world_id=w
       AND (e.timeline_id=tl OR (e.timeline_id=route.live_id AND e.partition_sequence<=route.cut))
       AND e.partition_id=p AND e.space_id=s AND e.event_id=recipient_event
       AND e.event_type='VisitorTransition' AND e.privacy_class='public_scene'
  ), candidates AS MATERIALIZED (
    SELECT a.is_sender,m.privacy_ceiling
    FROM route CROSS JOIN participants a JOIN clockgrove.world_memberships m
      USING (principal_id,membership_id,persona_id)
    CROSS JOIN LATERAL (SELECT route.members->m.principal_id AS facts, to_jsonb(expected_roles) AS roles_json,
      clockgrove.branch_membership_revoked(t,w,tl,s,m.principal_id) AS revoked) pinned
    WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=route.live_id AND m.space_id=s
      AND m.principal_id NOT LIKE 'system:%' AND clockgrove.membership_in_force(m)
      AND NOT ('actor'=ANY(m.roles)) AND 'runtime:world-command'=ANY(m.grants)
      AND (NOT a.is_sender OR expected_roles IS NULL OR (m.roles @> expected_roles AND m.roles <@ expected_roles))
      AND (tl=route.live_id OR (
        facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
        AND facts->'grants' ? 'runtime:world-command' AND facts->'categories' ? 'public_scene'
        AND (NOT a.is_sender OR expected_roles IS NULL OR
          (facts->'roles' @> roles_json AND facts->'roles' <@ roles_json))
        AND NOT pinned.revoked))
    FOR SHARE OF m
  ), valid AS (
    SELECT is_sender FROM candidates
    WHERE privacy_ceiling = jsonb_build_object(
        'version', 1, 'allowedCategories', privacy_ceiling->'allowedCategories')
      AND CASE WHEN jsonb_typeof(privacy_ceiling->'allowedCategories') = 'array' THEN (
        SELECT count(*) = count(DISTINCT value) FILTER (WHERE value IN (
          'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'))
        FROM jsonb_array_elements_text(privacy_ceiling->'allowedCategories')
      ) ELSE false END
      AND privacy_ceiling->'allowedCategories' ? 'public_scene'
  )
  SELECT (EXISTS (SELECT 1 FROM valid WHERE is_sender)
    OR (membership IS NULL AND persona IS NULL AND recipient_event IS NOT NULL
      AND current_setting('app.world_step', true)=w
      AND current_setting('app.world_step_timeline', true)=tl)
    OR (membership IS NULL AND persona IS NULL AND recipient_event IS NOT NULL AND EXISTS (
      SELECT 1 FROM (SELECT nullif(current_setting('app.journal_command', true), '')::jsonb AS cmd) opened
      JOIN clockgrove.authority_decisions d ON d.tenant_id=t AND d.world_id=w AND d.timeline_id=tl
        AND d.command_id=cmd->>'commandId' AND d.authority_decision_id=cmd->>'authorityDecisionId'
      WHERE d.outcome='allow' AND cmd#>>'{route,partitionId}'=p AND cmd#>>'{route,spaceId}'=s
        AND d.inputs->>'principalId'=clockgrove.runtime_principal_id()
        AND cmd->>'basisRevision' IS NOT NULL
    )))
    AND (recipient_event IS NULL OR EXISTS (SELECT 1 FROM valid WHERE NOT is_sender))
$$;

-- The version of an actor's learned cognition: its newest event that changes what a decision reads.
CREATE INDEX cognitive_events_learned_version ON clockgrove.cognitive_events USING btree (tenant_id, world_id, timeline_id, actor_id, actor_sequence DESC) WHERE (event_type = ANY (ARRAY['BeliefRevised'::text, 'ConsolidationRecorded'::text, 'EpisodeAccessibilityChanged'::text, 'EpisodeRecorded'::text]));
