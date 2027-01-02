-- Observe the generation before locking. A concurrent winner or a lost reply followed by
-- another claim must fence this incarnation. A retry may only recover its own claim.
CREATE FUNCTION clockgrove.claim_alarm(t text, w text, tl text, s text, incarnation text,
  route text, held text, retry boolean, load boolean)
RETURNS TABLE(principal text, claimed_generation text, seat text, accepted boolean, empty_line boolean, snapshot jsonb, document jsonb, kind text)
LANGUAGE plpgsql AS $$
DECLARE
  observed bigint;
  locked bigint;
  holder text;
BEGIN
  principal := clockgrove.resolve_ready_clock_principal(t,w,tl,s);
  IF principal IS NULL THEN RETURN; END IF;
  PERFORM set_config('app.tenant_id', t, true), set_config('app.principal_id', principal, true),
    set_config('app.privacy_ceiling', CASE WHEN load
      THEN '{"version":1,"allowedCategories":["public_scene","private_cognition"]}'
      ELSE '{"version":1,"allowedCategories":["public_scene"]}' END, true),
    set_config('app.world_step',CASE WHEN load THEN w ELSE '' END,true),
    set_config('app.world_step_timeline',CASE WHEN load THEN tl ELSE '' END,true),
    set_config('app.caller_kind','',true), set_config('app.authentication_method','',true);
  SELECT p.clock_owner_generation INTO observed FROM clockgrove.partition_states p
    WHERE (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=(t,w,tl,s);
  SELECT p.clock_owner_generation,p.clock_owner_id INTO locked,holder FROM clockgrove.partition_states p
    WHERE (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=(t,w,tl,s) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF route IS NOT NULL THEN
    SELECT p.seat::text INTO seat FROM clockgrove.owner_placements p
      WHERE p.tenant_id=t AND p.route_name=route;
  END IF;
  accepted := false;
  IF seat IS NOT DISTINCT FROM held THEN
    IF holder = incarnation THEN
      accepted := true;
    ELSIF NOT retry AND locked = observed THEN
      locked := locked + 1;
      UPDATE clockgrove.partition_states p SET clock_owner_generation=locked,clock_owner_id=incarnation
        WHERE (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=(t,w,tl,s);
      accepted := FOUND;
    END IF;
  END IF;
  claimed_generation := locked::text;
  empty_line := NOT EXISTS (SELECT FROM clockgrove.waiting_acts a
    WHERE (a.tenant_id,a.world_id,a.timeline_id,a.space_id)=(t,w,tl,s)
      AND (a.settled_at IS NULL OR a.refusal IS NOT NULL));
  -- A volatile function gets a fresh snapshot here, after any in-flight batch
  -- released the partition lock. The calling statement still sees the older cut.
  IF accepted THEN
    SELECT to_jsonb(plan), state.document, timeline.kind INTO snapshot, document, kind
    FROM clockgrove.timeline_partitions AS head
    JOIN clockgrove.streams AS stream USING (tenant_id, world_id, timeline_id, partition_id, space_id)
    JOIN clockgrove.partition_states AS state USING (tenant_id, world_id, timeline_id, partition_id, space_id)
    JOIN (SELECT tenant_id,world_id,timeline_id,tl.kind FROM clockgrove.timelines tl WHERE tl.state='active') AS timeline USING (tenant_id,world_id,timeline_id)
    LEFT JOIN clockgrove_birth.pack_installations installation USING(tenant_id,world_id)
    LEFT JOIN clockgrove_birth.pack_artifacts artifact USING(tenant_id,pack_id,pack_version,content_hash)
    LEFT JOIN clockgrove_birth.world_birth_states AS birth USING (tenant_id, world_id, timeline_id)
    CROSS JOIN LATERAL (
      SELECT CASE WHEN load THEN (SELECT to_jsonb(place) FROM (SELECT
          state.document_version AS "documentVersion", state.document,
          clockgrove.read_partition_rows(state.tenant_id,state.timeline_id,state.partition_id) AS rows,
          state.document_hash AS "documentHash", state.state_hash AS "stateHash",
          state.simulation_time::text AS "simulationTime",
          (SELECT coalesce(jsonb_agg(pending),'[]') FROM (
            SELECT schedule_id, idempotency_key, owner_partition_id, due_at::text AS due_at,
              priority::text AS priority, tie_break_key, schedule.kind, payload_version, catch_up_class, supersedes, item,
              item_hash FROM clockgrove.partition_schedules schedule
            WHERE tenant_id=head.tenant_id AND timeline_id=head.timeline_id AND partition_id=head.partition_id
              AND status='pending' ORDER BY schedule.due_at, schedule.priority, schedule.tie_break_key
          ) pending) AS schedules,
          (SELECT jsonb_build_object('document_version',document_version,'document',partition_cognition.document,'cognition_hash',cognition_hash)
            FROM clockgrove.partition_cognition
            WHERE tenant_id=head.tenant_id AND timeline_id=head.timeline_id AND partition_id=head.partition_id) AS cognition,
          (SELECT coalesce(jsonb_agg(jsonb_build_object('objectId',payload->>'objectId',
              'mediaId',payload->>'mediaId','mediaKind',payload->>'mediaKind','personaId',payload->>'personaId')
              ORDER BY partition_sequence),'[]')
             FROM clockgrove.journal_events events
             WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=head.partition_id
               AND space_id=$4 AND event_type='visitor.brought' AND partition_sequence<=state.covered_head_sequence
               AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone
                 WHERE gone.tenant_id=$1 AND gone.timeline_id=$3 AND gone.partition_id=head.partition_id
                 AND gone.after_sequence<events.partition_sequence AND gone.through_sequence>=events.partition_sequence)
               AND NOT EXISTS (SELECT FROM clockgrove.events gone WHERE gone.tenant_id=$1 AND gone.world_id=$2
                 AND gone.timeline_id=$3 AND gone.event_type='visitor.withdrawn'
                 AND gone.payload->>'objectId'=events.payload->>'objectId')) AS brought,
          state.covered_head_sequence::text AS "coveredHeadSequence",
          installation.content_hash AS "packContentHash",installation.pack_id,installation.pack_version,
          installation.shop_quote_salt, artifact.authoring_declarations->'facts' AS facts,
          (SELECT jsonb_agg(jsonb_build_object('resource_kind',resource_kind,'resource_id',resource_id,
            'resource_version',resource_version,'path',path,'sha256',sha256,'content',encode(content,'base64')) ORDER BY path)
            FROM clockgrove_birth.pack_artifact_resources r WHERE r.tenant_id=$1
            AND r.pack_id=installation.pack_id AND r.pack_version=installation.pack_version) AS resources,
          state.continuation AS open_continuation,state.continuation_hash,state.continuation_command_id,
          state.clock_policy::text AS clock_policy_text,
          head.head_sequence::text AS head_sequence,stream.current_sequence::text AS stream_sequence,
          EXISTS (SELECT FROM clockgrove.undo_lines WHERE tenant_id=$1 AND timeline_id=$3) AS takes_back
        ) place) END AS physical,
        head.partition_id, head.space_id, stream.stream_id,
        head.routing_epoch::text AS routing_epoch,
        state.simulation_time::text AS simulation_time,
        state.revision::text AS revision,
        greatest(state.clock_admitted_horizon, state.simulation_time)::text AS horizon,
        state.catch_up_run_id IS NOT NULL AS catch_up,
        state.clock_owner_generation::text AS generation,
        state.continuation_command_id IS NOT NULL AS continuation,
        state.clock_policy, state.fork_clock_policy, birth.clock_policy AS genesis_clock_policy,
        (SELECT event.payload FROM clockgrove.events AS event
          WHERE event.tenant_id = state.tenant_id AND event.timeline_id = state.timeline_id
            AND event.partition_id = state.partition_id AND event.event_type = 'ClockPolicyChanged'
          ORDER BY event.partition_sequence DESC LIMIT 1) AS journal_clock_event,
        least(state.next_process_due_at, (SELECT min((due->1->>1)::bigint)
          FROM clockgrove.partition_state_rows AS body
          CROSS JOIN LATERAL jsonb_array_elements(body.value->1) AS field
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN field->>0='standing' THEN field->1->1 END) AS due
          WHERE body.tenant_id = state.tenant_id AND body.timeline_id = state.timeline_id
          AND body.partition_id = state.partition_id AND body.collection = 'visitor' AND due->>0='due'), (SELECT schedule.due_at FROM clockgrove.partition_schedules AS schedule
          WHERE schedule.tenant_id = state.tenant_id
            AND schedule.timeline_id = state.timeline_id
            AND schedule.partition_id = state.partition_id
            AND schedule.status = 'pending'
          ORDER BY schedule.due_at, schedule.priority, schedule.tie_break_key LIMIT 1))::text AS next_due_at
    ) plan
    WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3 AND head.space_id = $4;
  END IF;
  RETURN QUERY SELECT principal,claimed_generation,seat,accepted,empty_line,snapshot,document,kind;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.claim_alarm(text,text,text,text,text,text,text,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.claim_alarm(text,text,text,text,text,text,text,boolean,boolean) TO clockgrove_runtime;
